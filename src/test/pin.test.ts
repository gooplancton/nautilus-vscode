import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { pinView, walkthroughPaths } from '../core/pin';
import { parseWalkthrough, serializeWalkthrough } from '../core/schema';
import { GitCheckpoints } from '../task/checkpoints';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } }).trim();

const A = 'a'.repeat(40);
const B = 'b'.repeat(40);

test('commit/branch round-trip through the schema; bad hashes are rejected', () => {
  const wt = parseWalkthrough({ title: 'T', commit: A, branch: 'main', steps: [{ title: 's', blocks: [] }] });
  const out = serializeWalkthrough(wt);
  assert.equal(out.commit, A);
  assert.equal(out.branch, 'main');
  assert.throws(() => parseWalkthrough({ title: 'T', commit: 'HEAD', steps: [] }), /commit hash/);
});

test('walkthroughPaths collects every path the blocks point at', () => {
  const wt = parseWalkthrough({
    title: 'T',
    steps: [
      { title: 'a', blocks: [{ type: 'spotlight', at: { path: './src/a.ts', symbol: 'f' } }] },
      {
        title: 'b',
        blocks: [
          { type: 'trace', hops: [{ at: { path: 'src/b.ts', lines: [1, 2] } }, { at: { path: 'src/a.ts', lines: [3, 4] } }] },
          { type: 'narrate', lines: [{ say: 'x', at: { path: 'src/c.ts', lines: [1, 1] } }] },
        ],
      },
    ],
  });
  assert.deepEqual(walkthroughPaths(wt), ['src/a.ts', 'src/b.ts', 'src/c.ts']);
});

test('pinView states and summaries', () => {
  assert.equal(pinView({ commit: A, head: { sha: A, branch: 'main' }, compare: { ahead: 0, behind: 0, changed: [] } }).state, 'match');
  const unchanged = pinView({ commit: A, branch: 'main', head: { sha: B, branch: 'feat' }, compare: { ahead: 12, behind: 0, changed: [] } });
  assert.equal(unchanged.state, 'unchanged');
  assert.equal(unchanged.summary, "Written at aaaaaaa (main), 12 commits before bbbbbbb (feat). The files it uses haven't changed since.");
  const changed = pinView({ commit: A, head: { sha: B }, compare: { ahead: 1, behind: 0, changed: ['a.ts', 'b.ts', 'c.ts', 'd.ts'] } });
  assert.equal(changed.state, 'changed');
  assert.match(changed.summary, /1 commit before bbbbbbb\. 4 files it uses have changed since \(a\.ts, b\.ts, c\.ts and 1 more\)/);
  assert.match(pinView({ commit: A, head: { sha: B }, compare: { ahead: 0, behind: 2, changed: ['x'] } }).summary, /2 commits after bbbbbbb\. One file it uses has/);
  assert.match(pinView({ commit: A, head: { sha: B }, compare: { ahead: 2, behind: 2, changed: ['x'] } }).summary, /different line of history/);
  assert.equal(pinView({ commit: A, head: { sha: B } }).state, 'missing');
});

test('git: compare with a pinned commit, stash, detached checkout and back', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-pin-'));
  git(dir, 'init', '-q', '-b', 'main');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'a1\n');
  fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'b1\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'one');
  const pinned = git(dir, 'rev-parse', 'HEAD');
  fs.writeFileSync(path.join(dir, 'src', 'b.ts'), 'b2\n');
  git(dir, 'commit', '-qam', 'two');
  fs.writeFileSync(path.join(dir, 'other.ts'), 'o\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'three');

  const cp = new GitCheckpoints(dir);
  assert.equal((await cp.head())?.branch, 'main');
  assert.equal(await cp.resolveCommit(pinned.slice(0, 8)), pinned);
  assert.equal(await cp.resolveCommit('f'.repeat(40)), undefined);
  assert.deepEqual(await cp.compareWith(pinned, ['src/a.ts', 'src/b.ts']), { ahead: 2, behind: 0, changed: ['src/b.ts'] });
  assert.deepEqual((await cp.compareWith(pinned, ['src/a.ts'])).changed, []);

  // Uncommitted work is stashed, the commit checked out detached, and it all comes back.
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'my work\n');
  fs.writeFileSync(path.join(dir, 'untracked.ts'), 'u\n');
  assert.equal(await cp.isDirty(), true);
  assert.equal(await cp.stash('nautilus: before x'), true);
  git(dir, 'stash', 'push', '-q', '--include-untracked', '-m', 'someone else'); // pushes ours down the list
  await cp.checkout({ sha: pinned });
  assert.deepEqual(await cp.head(), { sha: pinned, branch: undefined });
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'b.ts'), 'utf8'), 'b1\n');
  await cp.checkout({ branch: 'main' });
  assert.equal(await cp.popStash('nautilus: before x'), true);
  assert.equal(fs.readFileSync(path.join(dir, 'src', 'a.ts'), 'utf8'), 'my work\n');
  assert.equal(await cp.popStash('nautilus: before x'), false);
  assert.equal(git(dir, 'stash', 'list').split('\n').length, 1); // the other stash is untouched
  git(dir, 'checkout', '--', '.');
  assert.equal(await cp.stash('nothing'), false);
});
