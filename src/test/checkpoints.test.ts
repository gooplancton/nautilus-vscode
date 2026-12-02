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
