import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Effects, Expanded, HistorySource, Player, Scene, applyScene, emptyScene, expandCommands, lintWalkthrough, sceneAt } from '../core/player';
import { Command, parseWalkthrough } from '../core/schema';
import type { LineRevision } from '../core/linehistory';

const SHA = (c: string) => c.repeat(40);

function fake(opts: { manual?: boolean } = {}) {
  const said: number[] = [];
  const scenes: Scene[] = [];
  let release: (() => void) | undefined;
  const fx: Effects = {
    scene: async (s) => void scenes.push(s),
    say: (_c, i) => {
      said.push(i);
      return opts.manual ? new Promise<void>((r) => (release = r)) : Promise.resolve();
    },
    write: async () => {},
    stopSpeech: () => release?.(),
    wait: async () => {},
    changed: () => {},
  };
  return { fx, said, scenes, release: () => release?.() };
}

const SCRIPT: Command[] = [
  { open: { path: 'a.ts', symbol: 'f' } }, // 0
  { say: 'one' }, // 1
  { say: 'two' }, // 2
  { pause: true }, // 3
  { highlight: { match: 'x', color: 'warning' } }, // 4
  { say: 'three' }, // 5
  { quiz: { question: 'q?', options: [{ text: 'a', correct: true }, { text: 'b' }] } }, // 6
  { say: 'four' }, // 7
];

test('schema: commands validate with precise errors; old blocks are rejected', () => {
  const wt = parseWalkthrough({ title: 'T', reached: { step: 's', command: 2 }, steps: [{ id: 's', title: 'S', do: SCRIPT, discussion: [{ from: 'agent', text: 'hi', do: [{ say: 'x' }] }] }] });
  assert.equal(wt.steps[0].do.length, 8);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 'S', blocks: [] }] }), /old format/);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 'S', do: [{ narrate: 'x' }] }] }), /command 1: unknown command/);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 'S', do: [{ open: { path: 'a' }, say: 'x' }] }] }), /command 1 \(say\)/);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 'S', do: [{ highlight: { color: 'pink' } }] }] }), /command 1 \(highlight\)/);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 'S', do: [{ open: { symbol: 'f' } }] }] }), /needs a `path` or a `diff`/);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 'S', do: [], discussion: [{ from: 'agent', text: 'x', do: [{ pause: true }] }] }] }), /isn't allowed here/);
});

test('lint: long says and highlights before any open', () => {
  const wt = parseWalkthrough({ title: 'T', steps: [{ id: 's', title: 'S', do: [{ highlight: { match: 'x' } }, { say: 'One. Two. Three.' }, { say: 'One. Two.' }] }] });
  const lints = lintWalkthrough(wt);
  assert.equal(lints.length, 2);
  assert.match(lints[0], /command 1: highlight before any open/);
  assert.match(lints[1], /command 2: a say has 3 sentences/);
});

test('scene fold: open sets the area, unnamed highlights move inside it, named ones stay', () => {
  let s = applyScene(emptyScene(), { open: { path: 'a.ts', symbol: 'f' } });
  assert.equal(s.dim, 0.3);
  assert.equal(s.area?.anchor.symbol, 'f');
  assert.deepEqual(s.highlights, []);
  s = applyScene(s, { highlight: { match: 'x' } });
  assert.deepEqual(s.highlights.map((h) => h.anchor.match), ['x']);
  assert.equal(s.area?.anchor.symbol, 'f', 'the area stays while highlights move');
  assert.equal(s.highlights[0].target.path, 'a.ts');
  s = applyScene(s, { highlight: { match: 'keep', id: 'k', color: 'removed' } });
  s = applyScene(s, { highlight: { match: 'y' } });
  assert.deepEqual(s.highlights.map((h) => h.anchor.match), ['keep', 'y']);
  s = applyScene(s, { open: { diff: 'main...HEAD', path: 'b.ts' } });
  assert.deepEqual(s.highlights.map((h) => h.id), ['k'], 'open keeps only named highlights');
  assert.equal(s.area, undefined, 'no anchor, no area');
  assert.equal(s.dim, undefined, 'no anchor, no dimming');
  assert.equal(s.target?.diff, 'main...HEAD');
  s = applyScene(s, { highlight: { lines: [3, 4], side: 'old' } });
  assert.equal(s.highlights[1].target.diff, 'main...HEAD');
  assert.equal(s.reveal?.side, 'old');
  s = applyScene(s, { clear: 'k' });
  assert.equal(s.highlights.length, 1);
  s = applyScene(s, { spotlight: { lines: [10, 30], side: 'new' } });
  assert.deepEqual(s.area?.anchor.lines, [10, 30]);
  assert.equal(s.dim, 0.3);
  assert.deepEqual(s.highlights, [], 'a new area drops the moving highlight');
  assert.equal(s.target?.diff, 'main...HEAD', 'spotlight keeps the target');
  s = applyScene(s, { highlight: { match: 'z' } });
  s = applyScene(s, { clear: true });
  assert.deepEqual(s.highlights, []);
  assert.equal(s.area, undefined);
  assert.equal(s.dim, undefined);
});

test('player: beats, Next, Back, revealed, end of step', async () => {
  const f = fake();
  const p = new Player(f.fx);
  p.load(await expandCommands(SCRIPT), 0);
  assert.equal(p.beats, 3);
  await p.enter({ autoplay: true });
  assert.deepEqual(f.said, [1, 2]);
  assert.equal(p.position, 4);
  assert.equal(p.revealed, 4);
  assert.equal(p.stoppedAt?.kind, 'pause');
  assert.equal(await p.next(), true);
  assert.deepEqual(f.said, [1, 2, 5]);
  assert.equal(p.stoppedAt?.kind, 'quiz');
  assert.equal(f.scenes.at(-1)?.highlights[0].color, 'warning');
  await p.next();
  assert.equal(p.done, true);
  assert.equal(p.revealed, 8);
  assert.equal(await p.next(), false, 'end of step');
  // Back from the end replays the previous beat; revealed never shrinks.
  assert.equal(await p.back(), true);
  assert.deepEqual(f.said.slice(-1), [5]);
  assert.equal(p.position, 7);
  assert.equal(p.revealed, 8);
  // The scene was rebuilt by replay: open + highlight.
  assert.equal(f.scenes.at(-1)?.highlights[0].anchor.match, 'x');
  await p.back();
  await p.back();
  assert.equal(await p.back(), false, 'first beat');
});

test('player: Back while speaking restarts the beat; Next while speaking skips to its end', async () => {
  const f = fake({ manual: true });
  const p = new Player(f.fx);
  p.load(await expandCommands(SCRIPT), 0);
  void p.enter({ autoplay: true });
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(p.speakingAt, 1);
  f.release();
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(p.speakingAt, 2);
  void p.back(); // restart the beat
  await new Promise((r) => setTimeout(r, 5));
  assert.equal(p.speakingAt, 1);
  await p.next(); // skip the rest of the beat
  assert.equal(p.playing, false);
  assert.equal(p.position, 4);
  assert.equal(p.revealed, 4);
});

test('player: entering a fully seen step lands at its end; a partly seen one resumes', async () => {
  const list = await expandCommands(SCRIPT);
  let f = fake();
  let p = new Player(f.fx);
  p.load(list, 99);
  await p.enter({ autoplay: true });
  assert.equal(p.position, 8);
  assert.deepEqual(f.said, []);
  assert.equal(f.scenes.at(-1)?.highlights[0].anchor.match, 'x');
  // Resume mid-beat: play on from there.
  f = fake();
  p = new Player(f.fx);
  p.load(list, 5);
  await p.enter({ autoplay: true });
  assert.deepEqual(f.said, [5]);
  // At a beat boundary: wait for Next.
  f = fake();
  p = new Player(f.fx);
  p.load(list, 4);
  await p.enter({ autoplay: true });
  assert.deepEqual(f.said, []);
  assert.equal(p.position, 4);
  // Autoplay off: the scene is set, nothing is said.
  f = fake();
  p = new Player(f.fx);
  p.load(list, 0);
  await p.enter({ autoplay: false });
  assert.deepEqual(f.said, []);
  assert.equal(p.position, 1);
  assert.equal(f.scenes.at(-1)?.area?.anchor.symbol, 'f');
});

test('expand: trace hops become open/say/pause', async () => {
  const list = await expandCommands([
    { trace: { title: 'T', hops: [{ at: { path: 'a.ts', symbol: 'f' }, say: 'first' }, { at: { path: 'b.ts', symbol: 'g' } }] } },
  ]);
  assert.deepEqual(list.map((e) => e.kind), ['open', 'say', 'pause', 'open', 'say']);
  assert.equal(list[0].meta?.title, 'T');
  assert.deepEqual(list[0].cmd, { open: { path: 'a.ts', symbol: 'f', dim: 0.3, note: '1/2' } });
  assert.deepEqual(list[2].cmd, { pause: 'Next hop ›' });
  assert.deepEqual(list[4].cmd, { say: 'g', show: '`g`' });
  assert.ok(list.every((e) => e.top === 0));
});

test('expand: history revisions become diff + highlight + say', async () => {
  const rev = (c: string, subject: string, range: [number, number]): LineRevision => ({
    sha: SHA(c), parent: SHA('0'), author: 'Ana', date: '', when: '1 year ago', subject, path: 'a.ts', range, added: 1, removed: 0, patch: '',
  });
  const src: HistorySource = {
    lines: async () => [5, 9],
    lineHistory: async () => [rev('a', 'add retry', [4, 8]), rev('b', 'cap retries', [5, 9])],
    resolveCommit: async (r) => ([SHA('a'), SHA('b'), SHA('c')].find((s) => s.startsWith(r))),
    commitInfo: async () => ({ subject: 'unrelated', author: 'Bo', when: 'now' }),
  };
  const auto = await expandCommands([{ say: 'intro' }, { history: { at: { path: 'a.ts', symbol: 'f' } } }], src);
  assert.deepEqual(auto.map((e) => e.kind), ['say', 'open', 'spotlight', 'say', 'pause', 'open', 'spotlight', 'say']);
  assert.deepEqual(auto[1].cmd, { open: { diff: SHA('a'), path: 'a.ts' } });
  assert.deepEqual(auto[2].cmd, { spotlight: { lines: [4, 8], side: 'new', note: '1/2 · aaaaaaa' } });
  assert.deepEqual(auto[3].cmd, { say: 'add retry. Ana, 1 year ago.', show: '`aaaaaaa` add retry' });
  assert.equal(auto[1].top, 1);
  const authored = await expandCommands(
    [{ history: { at: { path: 'a.ts', symbol: 'f' }, revisions: [{ commit: 'aaaaaaa', say: 'It began.' }, { commit: 'ccccccc' }, { commit: 'ddddddd' }, { say: 'Today.' }] } }],
    src,
  );
  const opens = authored.filter((e) => e.kind === 'open');
  assert.equal(opens.length, 4);
  assert.match(opens[1].meta?.warning ?? '', /doesn't list this commit/);
  assert.match(opens[2].meta?.error ?? '', /isn't in your clone/);
  assert.deepEqual(opens[3].cmd, { open: { path: 'a.ts', symbol: 'f', dim: 0.3, note: '4/4 · today' } });
  assert.equal(opens[3].meta?.label, 'Today');
  const noGit = await expandCommands([{ history: { at: { path: 'a.ts' } } }]);
  assert.match(noGit[0].meta?.error ?? '', /git/);
});

test('sceneAt folds only scene commands before k', async () => {
  const list: Expanded[] = await expandCommands(SCRIPT);
  assert.equal(sceneAt(list, 0).highlights.length, 0);
  assert.equal(sceneAt(list, 5).highlights[0].anchor.match, 'x');
});
