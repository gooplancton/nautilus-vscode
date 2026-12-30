import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { Effects, Player, Scene, expandCommands } from '../core/player';
import { ReplayFile, buildReplayFile, checkReplay, locate, remaining, runWrites, screenLines, textAt, typing, writesBefore } from '../core/replay';
import { Command, Write, parseWalkthrough } from '../core/schema';
import { Session } from '../core/session';
import { DEFAULT_POLICY, formatEvent } from '../core/notify';
import { McpHost, defineTools, invokeTool } from '../core/tools';
import { GitCheckpoints } from '../task/checkpoints';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

const OLD = `import { send } from './net';

export async function upload(file) {
  try {
    return await send(file);
  } catch (e) {
    await sleep(1000);
    return send(file);
  }
}

function legacy() {
  return 1;
}

export const VERSION = 1;
`;
const NEW = `import { send } from './net';

const MAX = 3;

export async function upload(file) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await send(file);
    } catch (e) {
      if (attempt >= MAX) throw e;
      await sleep(backoff(attempt));
    }
  }
}

export function backoff(attempt) {
  return 250 * 2 ** attempt;
}

export const VERSION = 1;
`;

/** A repository with the change uncommitted: up.ts edited, new.ts added, gone.ts deleted, logo.bin binary. */
function repo(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-replay-'));
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'up.ts'), OLD);
  fs.writeFileSync(path.join(dir, 'gone.ts'), 'a\nb\n');
  fs.writeFileSync(path.join(dir, 'same.ts'), 'x\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  fs.writeFileSync(path.join(dir, 'up.ts'), NEW);
  fs.writeFileSync(path.join(dir, 'new.ts'), 'one\n  two\nthree'); // no newline at the end
  fs.rmSync(path.join(dir, 'gone.ts'));
  fs.writeFileSync(path.join(dir, 'logo.bin'), Buffer.from([0, 1, 2, 0]));
  return dir;
}

async function load(dir: string): Promise<Map<string, ReplayFile>> {
  const cp = new GitCheckpoints(dir);
  const { from } = await cp.resolveRange('worktree');
  const to = await cp.snapshot('replays/t');
  const d = await cp.diff(from, to);
  const files = new Map<string, ReplayFile>();
  for (const f of d.files) {
    files.set(f.path, buildReplayFile(f.path, f.status, await cp.show(from, f.path), await cp.show(to, f.path), d.perFile[f.path]));
  }
  return files;
}

const at = (files: Map<string, ReplayFile>, writes: Write[], p = 'up.ts') => textAt(files.get(p)!, runWrites(files, writes).applied);

test('replay: starts at the old file, ends exactly at the new one, in any order of blocks', async () => {
  const files = await load(repo());
  assert.deepEqual([...files.keys()].sort(), ['gone.ts', 'logo.bin', 'new.ts', 'up.ts']);
  assert.equal(at(files, []), OLD);
  assert.equal(at(files, [{ path: 'up.ts' }]), NEW);
  const steps: Write[] = [
    { path: 'up.ts', match: 'export function backoff', endMatch: '\n}' },
    { path: 'up.ts', match: 'export async function upload', endMatch: '\n}' },
    { path: 'up.ts', match: 'const MAX' },
  ];
  const one = at(files, steps.slice(0, 1));
  assert.match(one, /2 \*\* attempt/);
  assert.match(one, /sleep\(1000\)/, 'the upload function is still the old one');
  assert.doesNotMatch(at(files, steps.slice(0, 2)), /sleep\(1000\)/, 'writing new code removes the code it replaces');
  assert.equal(at(files, [...steps, { path: 'up.ts' }]), NEW);
  assert.equal(at(files, [{ path: 'new.ts' }], 'new.ts'), 'one\n  two\nthree');
  assert.equal(at(files, [], 'gone.ts'), 'a\nb\n');
  assert.equal(at(files, [{ path: 'gone.ts' }], 'gone.ts'), '');
});

test('replay: old code can be removed on its own; a diff that does not fit replaces the file', async () => {
  const files = await load(repo());
  const text = at(files, [{ path: 'up.ts', side: 'old', match: 'await sleep(1000)' }]);
  assert.doesNotMatch(text, /sleep/);
  assert.match(text, /return send\(file\)/);
  const odd = buildReplayFile('a', 'modified', 'x\ny\n', 'x\nz\n', '@@ -9,1 +9,1 @@\n-q\n+r');
  assert.equal(textAt(odd, new Map()), 'x\ny\n');
  assert.equal(textAt(odd, runWrites(new Map([['a', odd]]), [{ path: 'a' }]).applied), 'x\nz\n');
  const crlf = buildReplayFile('a', 'modified', 'x\r\ny\r\n', 'x\r\nz\r\n', '@@ -1,2 +1,2 @@\n x\r\n-y\r\n+z\r\n');
  assert.equal(crlf.entries.filter((e) => e.kind === 'same').length, 1);
});

test('replay: errors say what is wrong', async () => {
  const files = await load(repo());
  const err = (...w: Write[]) => runWrites(files, w).results.at(-1)!.error ?? '';
  assert.match(err({ path: 'same.ts' }), /isn't part of this change/);
  assert.match(err({ path: 'up.ts', match: 'nope' }), /"nope" not found in the finished file/);
  assert.match(err({ path: 'up.ts', match: 'const MAX', endMatch: 'nope' }), /endMatch "nope" not found/);
  assert.match(err({ path: 'up.ts', match: 'VERSION' }), /nothing left to write/);
  assert.match(err({ path: 'up.ts' }, { path: 'up.ts' }), /already written/);
  assert.match(err({ path: 'up.ts', lines: [90, 95] }), /don't exist/);
  assert.match(err({ path: 'logo.bin' }), /binary/);
  // `symbol` must not be dropped silently (it would write the whole file).
  const replay = { from: 'a'.repeat(40), to: 'b'.repeat(40), reasons: 'author' };
  assert.throws(() => parseWalkthrough({ title: 'T', replay, steps: [{ title: 'S', do: [{ write: { path: 'up.ts', symbol: 'upload' } }] }] }), /symbol/);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 'S', do: [{ write: { path: 'up.ts' } }] }] }), /only works in a replay/);
});

test('replay: anchors find code where it is now, and say when it is not there yet', async () => {
  const files = await load(repo());
  const up = files.get('up.ts')!;
  const none = new Map();
  const line = (text: string, needle: string) => text.split('\n').findIndex((l) => l.includes(needle)) + 1;
  assert.deepEqual(locate(up, none, { match: 'await sleep(1000)' }), [line(OLD, 'sleep(1000)'), line(OLD, 'sleep(1000)')], 'old code without asking for the old side');
  assert.throws(() => locate(up, none, { match: 'const MAX' }), /not written yet/);
  const { applied } = runWrites(files, [{ path: 'up.ts', match: 'export function backoff', endMatch: '\n}' }]);
  const now = textAt(up, applied);
  assert.deepEqual(locate(up, applied, { match: 'return 250' }), [line(now, 'return 250'), line(now, 'return 250')]);
  // Line numbers are the finished file's, wherever the code sits now.
  const n = line(NEW, 'return 250');
  assert.deepEqual(locate(up, applied, { lines: [n, n] }), [line(now, 'return 250'), line(now, 'return 250')]);
  assert.deepEqual(screenLines(up, applied, [line(now, 'return 250'), line(now, 'return 250')]), { lines: [n, n], code: '  return 250 * 2 ** attempt;' });
  const all = runWrites(files, [{ path: 'up.ts' }]).applied;
  assert.throws(() => locate(up, all, { match: 'sleep(1000)' }, 'old'), /already removed/);
});

test('replay: typing goes from the old text to the new, character by character', async () => {
  const files = await load(repo());
  const up = files.get('up.ts')!;
  const w = { path: 'up.ts', match: 'export async function upload', endMatch: '\n}' };
  const { applied, results } = runWrites(files, [w]);
  const t = typing(up, new Map(), results[0]);
  assert.ok(t.removing.length);
  assert.equal(t.frame(t.length).text, textAt(up, applied));
  assert.doesNotMatch(t.frame(0).text, /sleep\(1000\)/);
  let last = -1;
  for (let n = 0; n <= t.length; n++) {
    const f = t.frame(n);
    const l = f.text.split('\n');
    assert.ok(f.caret.line < l.length && f.caret.character <= l[f.caret.line].length, `caret inside the text at ${n}`);
    assert.ok(f.caret.line >= last, 'the cursor only moves down');
    last = f.caret.line;
  }
  const added = typing(files.get('new.ts')!, new Map(), runWrites(files, [{ path: 'new.ts' }]).results[0]);
  assert.deepEqual(added.frame(6).text, 'one\n  tw');
  assert.deepEqual(added.frame(6).caret, { line: 1, character: 4 });
});

const REPLAY = { from: 'a'.repeat(40), to: 'b'.repeat(40), reasons: 'author' as const };
const wtOf = (steps: unknown[]) => parseWalkthrough({ title: 'R', replay: REPLAY, steps });

test('replay: the check finds broken commands and changes nobody shows', async () => {
  const files = await load(repo());
  const wt = wtOf([
    { id: 'a', title: 'A', do: [{ open: { path: 'up.ts' } }, { highlight: { match: 'sleep(1000)' } }, { write: { path: 'up.ts', match: 'const MAX' } }, { highlight: { match: 'backoff(attempt)' } }] },
    { id: 'b', title: 'B', do: [{ write: { path: 'up.ts' } }, { highlight: { match: '250' } }, { say: 'x', at: { match: 'legacy' } }, { open: { path: 'same.ts', symbol: 'x' } }, { highlight: { match: 'zzz' } }] },
  ]);
  const r = checkReplay(wt, files);
  assert.equal(r.problems.length, 2, r.problems.join('\n'));
  assert.match(r.problems[0], /Step "a", command 4 \(highlight\).*not written yet/);
  assert.match(r.problems[1], /Step "b", command 3 \(say\).*removed/);
  assert.deepEqual(r.notShown.map((x) => [x.path, x.added, x.removed]).sort(), [['gone.ts', 0, 2], ['logo.bin', 0, 0], ['new.ts', 3, 0]]);
  assert.deepEqual(remaining(files, runWrites(files, [{ path: 'gone.ts' }, { path: 'new.ts' }, { path: 'up.ts' }]).applied).map((x) => x.path), ['logo.bin']);
  assert.deepEqual(writesBefore(wt, wt.steps[1]), [{ path: 'up.ts', match: 'const MAX' }]);
});

test('player: says are spoken while a block is typed; everything else waits; stopping cancels', async () => {
  const log: string[] = [];
  let typed: (() => void) | undefined;
  let spoken: (() => void) | undefined;
  const fx: Effects = {
    scene: async (s: Scene) => void log.push(`scene ${s.writes?.length ?? 0}`),
    write: (before, after) => {
      log.push(`write ${before.writes?.length}→${after.writes?.length}`);
      return new Promise((r) => (typed = () => (log.push('typed'), r())));
    },
    say: (c) => {
      log.push(`say ${c.say}`);
      return new Promise((r) => (spoken = r));
    },
    stopSpeech: () => {
      log.push('stop');
      typed?.();
      spoken?.();
    },
    wait: async () => {},
    changed: () => {},
  };
  const tick = () => new Promise((r) => setTimeout(r, 5));
  const cmds: Command[] = [{ write: { path: 'a', match: '1' } }, { say: 'one' }, { say: 'two' }, { highlight: { match: 'x' } }, { say: 'three' }, { write: { path: 'a' } }];
  const p = new Player(fx);
  p.load(await expandCommands(cmds), 0, [{ path: 'z' }]);
  void p.seek(0, true);
  await tick();
  assert.deepEqual(log, ['scene 1', 'scene 1', 'write 1→2', 'say one'], 'earlier steps are already written');
  spoken!();
  await tick();
  assert.equal(log.at(-1), 'say two', 'still typing, still talking');
  spoken!();
  await tick();
  assert.equal(log.at(-1), 'say two', 'the highlight waits for the typing');
  typed!();
  await tick();
  assert.deepEqual(log.slice(-3), ['typed', 'scene 2', 'say three']);
  spoken!();
  await tick();
  assert.equal(log.at(-1), 'write 2→3');
  assert.equal(p.playing, true, 'the step is not over while the last block is being typed');
  p.stop();
  await tick();
  assert.equal(p.playing, false);
  assert.equal(p.scene.writes!.length, 3, 'a stopped block counts as written');
  await p.seek(1, false);
  assert.equal(p.scene.writes!.length, 2, 'going back takes the block away again');
});

test('session: comments are collected, sent together, and formatted for the agent', () => {
  const s = new Session();
  s.load(wtOf([{ id: 'a', title: 'Step A', do: [{ write: { path: 'up.ts' } }] }]), { origin: 'agent' });
  s.addComment({ step: 'a', path: 'up.ts', lines: [3, 4], code: 'const MAX = 3;', text: ' Make this configurable ' });
  const dropped = s.addComment({ step: 'a', text: 'never mind' });
  s.removeComment(dropped.id);
  s.addComment({ step: 'a', text: 'Why no jitter?' });
  assert.throws(() => s.addComment({ step: 'a', text: '  ' }), /empty/);
  assert.equal(s.events.pending, 0, 'nothing is sent while watching');
  const sent: any[] = [];
  s.events.setSink((e) => (sent.push(e), true));
  assert.equal(s.sendReview('Nice otherwise'), 2);
  assert.equal(s.draftComments.length, 0);
  assert.throws(() => s.sendReview(), /Nothing to send/);
  const m = formatEvent(sent[0], DEFAULT_POLICY, () => undefined)!;
  assert.equal(m.resume, true);
  assert.match(m.text, /1\. up\.ts:3-4 \(step "Step A"\)\n```\nconst MAX = 3;\n```\n> Make this configurable/);
  assert.match(m.text, /2\. general \(step "Step A"\)\n> Why no jitter\?/);
  assert.match(m.text, /Nice otherwise/);
  assert.match(m.text, new RegExp(`${REPLAY.to}\\.\\.worktree`));
  s.goto('next', 'user');
  assert.match(formatEvent(sent.at(-1), DEFAULT_POLICY, () => undefined)!.text, /not an approval/);
});

test('git: "<ref>..worktree" and "<ref>...worktree" include uncommitted changes', async () => {
  const dir = repo();
  const cp = new GitCheckpoints(dir);
  const base = git(dir, 'rev-parse', 'HEAD').trim();
  git(dir, 'checkout', '-qb', 'feat');
  git(dir, 'add', 'new.ts');
  git(dir, 'commit', '-qm', 'part one');
  for (const r of [`${base}..worktree`, `${base}...worktree`]) {
    const range = await cp.resolveRange(r);
    assert.deepEqual([range.from, range.to], [base, undefined]);
    assert.ok((await cp.diff(range.from)).files.some((f) => f.path === 'new.ts'));
  }
  // The user's diff settings don't change what we read.
  git(dir, 'config', 'diff.noprefix', 'true');
  assert.ok((await cp.diff(base)).perFile['up.ts']);
});

test('tools: a replay that does not fit its change is refused, gaps are reported', async () => {
  const files = await load(repo());
  const session = new Session();
  const host = { session, log: () => undefined, replay: { prepare: async () => ({}) as any, check: async (wt: any) => checkReplay(wt, files) } } as unknown as McpHost;
  const tool = defineTools(host).find((t) => t.name === 'load_walkthrough')!;
  const call = async (commands: unknown[]) => invokeTool(host, tool, { walkthrough: { title: 'R', replay: REPLAY, steps: [{ id: 'a', title: 'A', do: commands }] } }, {});
  const bad = await call([{ write: { path: 'up.ts', match: 'nope' } }]);
  assert.equal(bad.isError, true);
  assert.match(bad.content[0].text, /not loaded.*\n.*command 1 \(write\).*nope/);
  assert.equal(session.walkthrough, undefined);
  const ok = JSON.parse((await call([{ write: { path: 'up.ts' } }])).content[0].text);
  assert.equal(ok.loaded, true);
  assert.deepEqual(ok.notShown.map((x: any) => x.path).sort(), ['gone.ts', 'logo.bin', 'new.ts']);
});
