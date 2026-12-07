import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { mapRange } from '../core/linehistory';
import { historySegments } from '../core/speech';
import { parseWalkthrough } from '../core/schema';
import { GitCheckpoints } from '../task/checkpoints';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

test('schema: history blocks and diff focus', () => {
  const wt = parseWalkthrough({
    title: 'T',
    steps: [
      {
        title: 's',
        blocks: [
          { type: 'diff', range: 'main...HEAD', focus: { path: 'a.ts', lines: [3, 5], side: 'old', note: 'gone' } },
          { type: 'diff', range: 'HEAD', focus: [{ path: 'a.ts', match: 'x' }, { path: 'b.ts' }] },
          { type: 'history', at: { path: 'a.ts', symbol: 'f' }, revisions: [{ commit: 'abcdef1', say: 'first' }, { say: 'today' }] },
          { type: 'narrate', lines: [{ say: 'here', at: { match: 'y', side: 'old' } }] },
        ],
      },
    ],
  });
  assert.equal(wt.steps[0].blocks.length, 4);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 's', blocks: [{ type: 'history', at: { path: 'a' }, revisions: [{ commit: 'HEAD' }] }] }] }), /commit hash/);
  assert.throws(() => parseWalkthrough({ title: 'T', steps: [{ title: 's', blocks: [{ type: 'diff', range: 'HEAD', focus: { path: 'a', side: 'left' } }] }] }));
});

const PATCH = [
  'diff --git a/f b/f',
  '--- a/f',
  '+++ b/f',
  '@@ -3,7 +3,5 @@',
  ' c3',
  ' c4',
  '-old5',
  '-old6',
  '+new5',
  ' c7',
  '-gone8',
  ' c9',
  '@@ -20,0 +19,2 @@',
  '+add18',
  '+add19',
].join('\n');

test('mapRange: unchanged lines shift, changed blocks map to their counterpart', () => {
  // Before the first hunk: identity.
  assert.deepEqual(mapRange(PATCH, 'new', [1, 2]), { range: [1, 2], line: 1 });
  // A context line.
  assert.deepEqual(mapRange(PATCH, 'old', [4, 4]), { range: [4, 4], line: 4 });
  // Rewritten lines: old 5-6 ↔ new 5.
  assert.deepEqual(mapRange(PATCH, 'old', [5, 6]), { range: [5, 5], line: 5 });
  assert.deepEqual(mapRange(PATCH, 'new', [5, 5]), { range: [5, 6], line: 5 });
  // Deleted line: no counterpart, but a place (before new line 7, which was c9).
  assert.deepEqual(mapRange(PATCH, 'old', [8, 8]), { line: 7 });
  // A range spanning the deletion keeps its surroundings.
  assert.deepEqual(mapRange(PATCH, 'old', [7, 9]), { range: [6, 7], line: 6 });
  // Between hunks: two lines fewer after the first hunk.
  assert.deepEqual(mapRange(PATCH, 'old', [15, 15]), { range: [13, 13], line: 13 });
  assert.deepEqual(mapRange(PATCH, 'new', [13, 13]), { range: [15, 15], line: 15 });
  // Added lines have no old counterpart: they sit before old line 21.
  assert.deepEqual(mapRange(PATCH, 'new', [19, 20]), { line: 21 });
  // After the insertion: net 0.
  assert.deepEqual(mapRange(PATCH, 'old', [30, 30]), { range: [30, 30], line: 30 });
  // No patch: identity.
  assert.deepEqual(mapRange(undefined, 'old', [4, 9]), { range: [4, 9], line: 4 });
});

test('lineHistory follows a snippet through its commits, oldest first', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-hist-'));
  git(dir, 'init', '-q', '-b', 'main');
  const lines = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i + 1)).join('\n') + '\n';
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src/a.ts'), lines(5, (i) => `pre${i}`));
  git(dir, 'add', '.');
  git(dir, 'commit', '-q', '-m', 'start');
  // Introduce the snippet at lines 6-8.
  fs.appendFileSync(path.join(dir, 'src/a.ts'), 'function f() {\n  return 1;\n}\n');
  git(dir, 'commit', '-qam', 'add f');
  // Unrelated change above it shifts it down.
  fs.writeFileSync(path.join(dir, 'src/a.ts'), 'header\n' + fs.readFileSync(path.join(dir, 'src/a.ts'), 'utf8'));
  git(dir, 'commit', '-qam', 'header');
  // Change the snippet.
  fs.writeFileSync(path.join(dir, 'src/a.ts'), fs.readFileSync(path.join(dir, 'src/a.ts'), 'utf8').replace('return 1;', 'return 2;'));
  git(dir, 'commit', '-qam', 'return 2');

  const cp = new GitCheckpoints(path.join(dir, 'src'));
  return cp.lineHistory('a.ts', [7, 9]).then(async (revs) => {
    assert.deepEqual(
      revs.map((r) => r.subject),
      ['add f', 'return 2'],
    );
    const [intro, change] = revs;
    assert.equal(intro.path, 'a.ts');
    assert.deepEqual(intro.range, [6, 8]);
    assert.equal(intro.oldRange, undefined, 'introduced: no old range');
    assert.deepEqual(change.range, [7, 9]);
    assert.deepEqual(change.oldRange, [7, 9]);
    assert.equal(change.added, 1);
    assert.equal(change.removed, 1);
    assert.match(change.patch, /-  return 1;\n\+  return 2;/);
    assert.equal(change.parent?.length, 40);
    const msgs = await cp.messages(revs.map((r) => r.sha));
    assert.deepEqual([...msgs.values()], ['add f', 'return 2']);
    // Uncommitted lines above the snippet: working-tree lines are mapped to HEAD's.
    fs.writeFileSync(path.join(dir, 'src/a.ts'), 'new1\nnew2\n' + fs.readFileSync(path.join(dir, 'src/a.ts'), 'utf8'));
    assert.deepEqual((await cp.lineHistory('a.ts', [9, 11])).map((r) => r.subject), ['add f', 'return 2']);
    // Lines that only exist in the working tree have no history.
    await assert.rejects(cp.lineHistory('a.ts', [1, 2]), /not committed yet/);
  });
});

test('historySegments: authored say/show win, else the commit caption', () => {
  const segs = historySegments([
    { caption: '`abc1234` add f', speech: 'add f. t, 2 days ago.' },
    { say: 'Then the A-P-I changed.', show: 'Then the `API` changed.', caption: 'x', speech: 'x' },
    { show: 'Today: `f` returns `2`.', caption: 'Today', speech: 'today' },
  ]);
  assert.deepEqual(segs.map((x) => x.caption), ['`abc1234` add f', 'Then the `API` changed.', 'Today: `f` returns `2`.']);
  assert.equal(segs[0].speech, 'add f. t, 2 days ago.');
  assert.equal(segs[1].speech, 'Then the A-P-I changed.');
  assert.equal(segs[0].paragraph, true);
});
