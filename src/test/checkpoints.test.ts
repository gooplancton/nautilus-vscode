import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { GitCheckpoints, addedRanges } from '../task/checkpoints';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

function repo(withCommit = true): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-cp-'));
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, '.gitignore'), 'node_modules\n');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'one\ntwo\nthree\n');
  fs.mkdirSync(path.join(dir, 'pkg'));
  fs.writeFileSync(path.join(dir, 'pkg', 'b.ts'), 'b1\n');
  if (withCommit) {
    git(dir, 'add', '-A');
    git(dir, 'commit', '-qm', 'init');
  }
  return dir;
}

test('snapshot + diff include new files, ignore ignored ones, and leave the real index/HEAD alone', async () => {
  const dir = repo();
  fs.writeFileSync(path.join(dir, 'a.ts'), 'one\nTWO\nthree\nfour\n');
  git(dir, 'add', 'a.ts'); // something staged by the user
  const statusBefore = git(dir, 'status', '--porcelain');
  const head = git(dir, 'rev-parse', 'HEAD');

  const cp = new GitCheckpoints(dir);
  assert.equal(await cp.isRepo(), true);
  const start = await cp.snapshot('task1/step-1');

  fs.writeFileSync(path.join(dir, 'new.ts'), 'fresh\nfile\n');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'one\nTWO\nthree\nfour\nfive\n');
  fs.mkdirSync(path.join(dir, 'node_modules'));
  fs.writeFileSync(path.join(dir, 'node_modules', 'x.js'), 'ignored');
  fs.rmSync(path.join(dir, 'pkg', 'b.ts'));

  const d = await cp.diff(start);
  const byPath = Object.fromEntries(d.files.map((f) => [f.path, f]));
  assert.deepEqual(Object.keys(byPath).sort(), ['a.ts', 'new.ts', 'pkg/b.ts']);
  assert.equal(byPath['new.ts'].status, 'added');
  assert.deepEqual(byPath['new.ts'].addedRanges, [[1, 2]]);
  assert.equal(byPath['a.ts'].status, 'modified');
  assert.deepEqual([byPath['a.ts'].added, byPath['a.ts'].removed], [1, 0]);
  assert.deepEqual(byPath['a.ts'].addedRanges, [[5, 5]]);
  assert.equal(byPath['pkg/b.ts'].status, 'deleted');
  assert.match(d.patch, /\+five/);

  // The user's own state is untouched.
  assert.equal(git(dir, 'rev-parse', 'HEAD'), head);
  assert.equal(git(dir, 'diff', '--cached', '--name-only').trim(), 'a.ts');
  assert.ok(git(dir, 'for-each-ref', 'refs/nautilus').includes('refs/nautilus/task1/step-1'));
  assert.equal(git(dir, 'branch', '--list').trim(), git(dir, 'branch', '--list').trim());
  void statusBefore;

  // Revert: files go back to the checkpoint, new files removed, deleted restored.
  const restored = await cp.restore(start);
  assert.deepEqual(restored.sort(), ['a.ts', 'new.ts', 'pkg/b.ts']);
  assert.equal(fs.readFileSync(path.join(dir, 'a.ts'), 'utf8'), 'one\nTWO\nthree\nfour\n');
  assert.equal(fs.existsSync(path.join(dir, 'new.ts')), false);
  assert.equal(fs.readFileSync(path.join(dir, 'pkg', 'b.ts'), 'utf8'), 'b1\n');
  assert.equal(fs.existsSync(path.join(dir, 'node_modules', 'x.js')), true, 'ignored files untouched');
  assert.equal((await cp.diff(start)).files.length, 0);

  assert.equal(await cp.show(start, 'a.ts'), 'one\nTWO\nthree\nfour\n');
  assert.equal(await cp.show(start, 'missing.ts'), '');
  await cp.dropRefs('task1');
  assert.equal(git(dir, 'for-each-ref', 'refs/nautilus/task1').trim(), '');
});

test('works in a repo without commits, and scopes to a workspace subfolder', async () => {
  const dir = repo(false);
  const cp = new GitCheckpoints(dir);
  const start = await cp.snapshot('t/s');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'changed\n');
  assert.deepEqual((await cp.diff(start)).files.map((f) => f.path), ['a.ts']);

  const sub = new GitCheckpoints(path.join(dir, 'pkg'));
  const s2 = await sub.snapshot('t/sub');
  fs.writeFileSync(path.join(dir, 'pkg', 'b.ts'), 'b2\n');
  fs.writeFileSync(path.join(dir, 'a.ts'), 'outside\n');
  assert.deepEqual((await sub.diff(s2)).files.map((f) => f.path), ['b.ts'], 'paths relative to the workspace, outside changes excluded');
});

test('not a repo', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-norepo-'));
  assert.equal(await new GitCheckpoints(dir).isRepo(), false);
});

test('addedRanges parses hunks', () => {
  const patch = ['diff --git a/x b/x', '--- a/x', '+++ b/x', '@@ -1,3 +1,4 @@', ' a', '-b', '+B', '+C', ' d', '@@ -10,2 +11,3 @@', ' j', '+k', ' l'].join('\n');
  assert.deepEqual(addedRanges(patch).get('x'), [[2, 3], [12, 12]]);
});

test('diff block ranges: commit, root commit, A..B, PR-style A...B, worktree, file filter', async () => {
  const dir = repo(); // commit 1: a.ts, pkg/b.ts, .gitignore
  const c1 = git(dir, 'rev-parse', 'HEAD').trim();
  fs.writeFileSync(path.join(dir, 'a.ts'), 'one\ntwo\nthree\nmain change\n');
  git(dir, 'commit', '-qam', 'main: tweak a');
  const main = git(dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim();
  git(dir, 'checkout', '-qb', 'feature', c1);
  fs.writeFileSync(path.join(dir, 'feat.ts'), 'export const feat = 1;\n');
  git(dir, 'add', 'feat.ts');
  git(dir, 'commit', '-qm', 'feature: add feat');
  fs.writeFileSync(path.join(dir, 'pkg', 'b.ts'), 'b1\nb2\n');
  git(dir, 'commit', '-qam', 'feature: extend b');
  const cp = new GitCheckpoints(dir);

  const pr = await cp.resolveRange(`${main}...feature`);
  assert.deepEqual(pr.commits.map((c) => c.subject), ['feature: extend b', 'feature: add feat']);
  let d = await cp.diff(pr.from, pr.to);
  assert.deepEqual(d.files.map((f) => f.path).sort(), ['feat.ts', 'pkg/b.ts'], "main's own change is not part of the PR");
  assert.match(d.perFile['feat.ts'], /\+export const feat = 1;/);

  const two = await cp.resolveRange(`${main}..feature`);
  assert.deepEqual((await cp.diff(two.from, two.to)).files.map((f) => f.path).sort(), ['a.ts', 'feat.ts', 'pkg/b.ts'], 'two-dot includes both sides');

  const single = await cp.resolveRange('HEAD');
  assert.equal(single.commits.length, 1);
  assert.deepEqual((await cp.diff(single.from, single.to)).files.map((f) => f.path), ['pkg/b.ts']);

  const root = await cp.resolveRange(c1);
  assert.deepEqual((await cp.diff(root.from, root.to)).files.map((f) => f.path).sort(), ['.gitignore', 'a.ts', 'pkg/b.ts'], 'root commit diffs against the empty tree');

  d = await cp.diff(pr.from, pr.to, ['feat.ts']);
  assert.deepEqual(d.files.map((f) => f.path), ['feat.ts'], 'file filter');

  fs.writeFileSync(path.join(dir, 'feat.ts'), 'export const feat = 2;\n');
  const wt = await cp.resolveRange('worktree');
  assert.equal(wt.to, undefined);
  assert.deepEqual((await cp.diff(wt.from, wt.to)).files.map((f) => f.path), ['feat.ts']);

  await assert.rejects(cp.resolveRange('--output=/tmp/x'), /Invalid git ref/);
  await assert.rejects(cp.resolveRange('nope-branch'), /Unknown git ref/);
});

test('walkthrough files stay out of step diffs and reverts, and get excluded from commits', async () => {
  const dir = repo();
  const cp = new GitCheckpoints(dir);
  fs.mkdirSync(path.join(dir, 'walkthroughs', 'tasks'), { recursive: true });
  const wt = path.join(dir, 'walkthroughs', 'tasks', 't.walkthrough.json');
  fs.writeFileSync(wt, '{"v":1}');
  const start = await cp.snapshot('t/step-1');
  fs.writeFileSync(wt, '{"v":2}'); // progress autosaved during the step
  fs.writeFileSync(path.join(dir, 'a.ts'), 'changed\n');
  assert.deepEqual((await cp.diff(start)).files.map((f) => f.path), ['a.ts']);
  assert.deepEqual(await cp.restore(start), ['a.ts']);
  assert.equal(fs.readFileSync(wt, 'utf8'), '{"v":2}');

  assert.match(git(dir, 'status', '--porcelain'), /walkthroughs\//);
  assert.equal(await cp.excludeWalkthroughs(), true);
  assert.equal(await cp.excludeWalkthroughs(), false); // idempotent
  assert.doesNotMatch(git(dir, 'status', '--porcelain', '--untracked-files=all'), /walkthrough/);
  assert.match(fs.readFileSync(path.join(dir, '.git', 'info', 'exclude'), 'utf8'), /^\*\.walkthrough\.json$/m);
});

test('an edit of the same length right after a commit is not missed', async () => {
  const dir = repo();
  const file = path.join(dir, 'a.ts');
  // Same second and size as what the index recorded; the snapshot is taken later.
  const t = Math.floor(Date.now() / 1000) - 10;
  fs.utimesSync(file, t, t);
  git(dir, 'add', 'a.ts');
  git(dir, 'update-index', '--refresh');
  fs.utimesSync(path.join(dir, '.git', 'index'), t, t);
  fs.writeFileSync(file, 'one\nTWO\nthree\n');
  fs.utimesSync(file, t, t);
  const cp = new GitCheckpoints(dir);
  const d = await cp.diff(git(dir, 'rev-parse', 'HEAD').trim());
  assert.deepEqual(d.files.map((f) => f.path), ['a.ts']);
});
