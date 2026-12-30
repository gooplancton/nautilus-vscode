/**
 * Git checkpoints for guided tasks: a snapshot of the working tree at a step
 * boundary, so each step's change can be diffed on its own and reverted.
 *
 * Snapshots never touch the user's index, branch or history:
 *  - a COPY of the index is used as GIT_INDEX_FILE (so unchanged files keep
 *    their cached stat info and big repos stay fast), `git add -A` stages the
 *    working tree into it (untracked files included, .gitignore respected),
 *  - `git write-tree` + `git commit-tree` make a dangling commit,
 *  - `refs/nautilus/<task>/<name>` keeps it from being garbage-collected.
 * Reverting writes files from the snapshot directly to disk (no checkout).
 *
 * vscode-free; tested against real temporary repositories.
 */
import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { LINE_LOG_FORMAT, LineRevision, mapRange, parseLineLog } from '../core/linehistory';

export interface FileChange {
  /** Path relative to the workspace root. */
  path: string;
  status: 'added' | 'modified' | 'deleted';
  added: number;
  removed: number;
  /** 1-based inclusive line ranges added/changed in the new version. */
  addedRanges: [number, number][];
}

export interface ChangeSet {
  files: FileChange[];
  /** Unified diff (truncated for very large changes). */
  patch: string;
  /** Unified diff per (workspace-relative) file. */
  perFile: Record<string, string>;
}

export interface ResolvedRange {
  /** Tree-ish to diff from (a commit, or the empty tree). */
  from: string;
  /** Commit to diff to; undefined = the working tree. */
  to?: string;
  /** Commits in the range, newest first (max 30). */
  commits: { sha: string; subject: string; author: string; when: string }[];
  label: string;
}

const MAX_PATCH = 80_000;

const WALKTHROUGH_PATTERN = '*.walkthrough.json';
/** Walkthrough files (a guided task's own progress file among them) are never part of a step's change. */
const NOT_WALKTHROUGHS = `:(exclude,glob)**/${WALKTHROUGH_PATTERN}`;

export class GitCheckpoints {
  private top?: string;
  private gitDir?: string;

  /** `root`: the workspace folder (may be a subdirectory of the repo). */
  constructor(private readonly root: string) {}

  async isRepo(): Promise<boolean> {
    try {
      await this.init();
      return true;
    } catch {
      return false;
    }
  }

  private async init(): Promise<void> {
    if (this.top) {
      return;
    }
    const [top, gitDir] = (await this.git(['rev-parse', '--show-toplevel', '--absolute-git-dir'])).trim().split('\n');
    this.top = top;
    this.gitDir = gitDir;
  }

  /** Snapshot the working tree; returns the checkpoint commit id. */
  async snapshot(ref: string): Promise<string> {
    await this.init();
    const tmpIndex = path.join(this.gitDir!, `nautilus-index-${randomBytes(4).toString('hex')}`);
    const realIndex = path.join(this.gitDir!, 'index');
    try {
      if (fs.existsSync(realIndex)) {
        fs.copyFileSync(realIndex, tmpIndex);
        // Git re-reads files as recent as the index itself, in case they changed in the same
        // second. A newer copy would defeat that and miss quick, same-length edits.
        const written = Math.floor(fs.statSync(realIndex).mtimeMs / 1000);
        fs.utimesSync(tmpIndex, written, written);
      }
      const env = { GIT_INDEX_FILE: tmpIndex };
      await this.git(['add', '-A', '--', '.'], { env, cwd: this.top });
      const tree = (await this.git(['write-tree'], { env })).trim();
      const head = await this.git(['rev-parse', '--verify', '-q', 'HEAD']).then((s) => s.trim(), () => '');
      const commit = (
        await this.git(['commit-tree', tree, ...(head ? ['-p', head] : []), '-m', `nautilus checkpoint ${ref}`], {
          env: { GIT_AUTHOR_NAME: 'Nautilus', GIT_AUTHOR_EMAIL: 'nautilus@localhost', GIT_COMMITTER_NAME: 'Nautilus', GIT_COMMITTER_EMAIL: 'nautilus@localhost' },
        })
      ).trim();
      await this.git(['update-ref', `refs/nautilus/${sanitize(ref)}`, commit]);
      return commit;
    } finally {
      fs.rmSync(tmpIndex, { force: true });
    }
  }

  /** Changes from checkpoint `from` to checkpoint `to` (default: the working tree now), limited to the workspace folder. */
  async diff(from: string, to?: string, paths?: string[]): Promise<ChangeSet> {
    await this.init();
    const target = to ?? (await this.snapshot('nautilus-tmp/now'));
    const scope = ['--', ...(paths?.length ? paths : ['.']), NOT_WALKTHROUGHS]; // relative to cwd = the workspace folder
    const [nameStatus, numstat, patch] = await Promise.all([
      this.git(['diff', '--no-renames', '--name-status', from, target, ...scope]),
      this.git(['diff', '--no-renames', '--numstat', from, target, ...scope]),
      // Prefixes and tool spelled out: the user's git config may change them.
      this.git(['diff', '--no-renames', '--no-color', '--no-ext-diff', '--no-textconv', '--src-prefix=a/', '--dst-prefix=b/', '-U3', from, target, ...scope]),
    ]);
    const counts = new Map<string, [number, number]>();
    for (const line of numstat.split('\n').filter(Boolean)) {
      const [a, r, p] = line.split('\t');
      counts.set(p, [Number(a) || 0, Number(r) || 0]);
    }
    const ranges = addedRanges(patch);
    const files: FileChange[] = nameStatus
      .split('\n')
      .filter(Boolean)
      .map((line) => {
        const [st, p] = line.split('\t');
        const [added, removed] = counts.get(p) ?? [0, 0];
        return {
          path: this.toWorkspace(p),
          status: st.startsWith('A') ? 'added' : st.startsWith('D') ? 'deleted' : 'modified',
          added,
          removed,
          addedRanges: ranges.get(p) ?? [],
        };
      });
    const perFile: Record<string, string> = {};
    for (const chunk of patch.split(/^(?=diff --git )/m).filter((c) => c.startsWith('diff --git '))) {
      const m = /^\+\+\+ b\/(.*)$/m.exec(chunk) ?? /^--- a\/(.*)$/m.exec(chunk);
      if (m) {
        perFile[this.toWorkspace(m[1])] = chunk;
      }
    }
    return { files, patch: patch.length > MAX_PATCH ? `${patch.slice(0, MAX_PATCH)}\n… (diff truncated)` : patch, perFile };
  }

  /**
   * Resolve what a diff block shows: "abc123" (a commit), "A..B", "A...B"
   * (changes on B since it branched from A, like a PR), or "worktree".
   * "A..worktree" and "A...worktree" include uncommitted changes.
   */
  async resolveRange(range: string): Promise<ResolvedRange> {
    await this.init();
    const r = range.trim();
    const commit = async (ref: string) => {
      if (!ref || ref.startsWith('-') || /\s/.test(ref)) {
        throw new Error(`Invalid git ref "${ref}".`);
      }
      return (await this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]).catch(() => '')).trim() || Promise.reject(new Error(`Unknown git ref "${ref}".`));
    };
    const emptyTree = async () => (await this.git(['hash-object', '-t', 'tree', '--stdin'], { input: '' })).trim();
    let from: string;
    let to: string | undefined;
    if (r === 'worktree' || r === 'working') {
      from = await commit('HEAD').catch(emptyTree);
    } else if (r.endsWith('...worktree')) {
      from = (await this.git(['merge-base', await commit(r.slice(0, -'...worktree'.length)), await commit('HEAD')])).trim();
    } else if (r.endsWith('..worktree')) {
      from = await commit(r.slice(0, -'..worktree'.length));
    } else if (r.includes('...')) {
      const [a, b] = r.split('...');
      to = await commit(b || 'HEAD');
      from = (await this.git(['merge-base', await commit(a), to])).trim();
    } else if (r.includes('..')) {
      const [a, b] = r.split('..');
      from = await commit(a);
      to = await commit(b || 'HEAD');
    } else {
      to = await commit(r);
      from = await commit(`${to}^`).catch(emptyTree);
    }
    const log = to
      ? await this.git(['log', '--format=%H%x09%s%x09%an%x09%ar', '-n', '30', ...(from.length && (await this.isCommit(from)) ? [`${from}..${to}`] : [to])])
      : '';
    const commits = log
      .split('\n')
      .filter(Boolean)
      .map((l) => {
        const [sha, subject, author, when] = l.split('\t');
        return { sha, subject, author, when };
      });
    return { from, to, commits, label: r === 'worktree' || r === 'working' ? 'uncommitted changes' : r };
  }

  private async isCommit(id: string): Promise<boolean> {
    return this.git(['cat-file', '-t', id]).then((t) => t.trim() === 'commit', () => false);
  }

  /** Restore the files changed since `from` to their state at `from` (on disk only). */
  async restore(from: string): Promise<string[]> {
    await this.init();
    const now = await this.snapshot('nautilus-tmp/now');
    const scope = ['--', '.', NOT_WALKTHROUGHS]; // relative to cwd = the workspace folder
    const changed = (await this.git(['diff', '--no-renames', '--name-status', from, now, ...scope])).split('\n').filter(Boolean);
    const restored: string[] = [];
    for (const line of changed) {
      const [st, p] = line.split('\t');
      const abs = path.join(this.top!, p);
      if (st.startsWith('A')) {
        fs.rmSync(abs, { force: true }); // didn't exist at the checkpoint
      } else {
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, await this.showBuffer(from, p));
      }
      restored.push(this.toWorkspace(p));
    }
    return restored;
  }

  /** Content of a workspace-relative file at a checkpoint ('' if absent). */
  async show(commit: string, workspacePath: string): Promise<string> {
    await this.init();
    const repoPath = path.relative(this.top!, path.join(this.root, workspacePath)).split(path.sep).join('/');
    return this.showBuffer(commit, repoPath).then((b) => b.toString('utf8'), () => '');
  }

  /**
   * Every commit that changed lines a..b of a workspace-relative file (as of
   * HEAD), oldest first, with the snippet's range in each version. Paths in
   * the result are workspace-relative.
   */
  async lineHistory(workspacePath: string, [a, b]: [number, number], max = 50): Promise<LineRevision[]> {
    await this.init();
    const repoPath = path.relative(this.top!, path.join(this.root, workspacePath)).split(path.sep).join('/');
    if (repoPath.startsWith('..')) {
      throw new Error(`${workspacePath} is outside the repository.`);
    }
    // The lines are the working tree's; git log -L counts HEAD's. Map across uncommitted edits.
    const local = await this.git(['diff', '--no-color', '-U0', 'HEAD', '--', `:(top,literal)${repoPath}`]).catch(() => '');
    if (local.trim()) {
      const m = mapRange(local, 'new', [a, b]);
      if (!m.range) {
        throw new Error('these lines are not committed yet, so they have no history');
      }
      [a, b] = m.range;
    }
    const out = await this.git(['log', '--no-color', `--format=${LINE_LOG_FORMAT}`, '-n', String(max), `-L${a},${b}:${repoPath}`, 'HEAD'], { cwd: this.top });
    return parseLineLog(out)
      .map((r) => ({ ...r, path: this.toWorkspace(r.path), oldPath: r.oldPath && this.toWorkspace(r.oldPath) }))
      .reverse();
  }

  /** Full commit messages, by sha. */
  async messages(shas: string[]): Promise<Map<string, string>> {
    await this.init();
    const out = new Map<string, string>();
    if (!shas.length) {
      return out;
    }
    const log = await this.git(['log', '--no-walk=unsorted', '--format=%H%x1f%B%x1e', ...shas]);
    for (const rec of log.split('\x1e')) {
      const [sha, body] = rec.replace(/^\s+/, '').split('\x1f');
      if (sha && body !== undefined) {
        out.set(sha, body.trim());
      }
    }
    return out;
  }

  // ------------------------------------------------ pinned commits

  /**
   * Keep walkthrough files out of commits: list them in the repository's local
   * exclude file (.git/info/exclude, never committed itself). Returns true if
   * it added the pattern. Files git already tracks are unaffected.
   */
  async excludeWalkthroughs(): Promise<boolean> {
    await this.init();
    const probe = 'nautilus-probe.walkthrough.json';
    const ignored = await this.git(['check-ignore', '-q', '--no-index', probe], { cwd: this.top }).then(() => true, () => false);
    if (ignored) {
      return false;
    }
    const common = path.resolve(this.top!, (await this.git(['rev-parse', '--git-common-dir'], { cwd: this.top })).trim());
    const file = path.join(common, 'info', 'exclude');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const before = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    fs.appendFileSync(file, `${before && !before.endsWith('\n') ? '\n' : ''}# Nautilus walkthroughs are personal study material, not part of the code\n${WALKTHROUGH_PATTERN}\n`);
    return true;
  }

  async gitDirPath(): Promise<string> {
    await this.init();
    return this.gitDir!;
  }

  /** What is checked out: the commit, and the branch unless HEAD is detached. */
  async head(): Promise<{ sha: string; branch?: string } | undefined> {
    await this.init();
    const sha = await this.git(['rev-parse', '--verify', '-q', 'HEAD']).then((s) => s.trim(), () => '');
    if (!sha) {
      return undefined;
    }
    const branch = await this.git(['symbolic-ref', '-q', '--short', 'HEAD']).then((s) => s.trim() || undefined, () => undefined);
    return { sha, branch };
  }

  /** Full hash of a commit, or undefined if it isn't in this clone. */
  async resolveCommit(rev: string): Promise<string | undefined> {
    await this.init();
    return this.git(['rev-parse', '--verify', '-q', `${rev}^{commit}`]).then((s) => s.trim() || undefined, () => undefined);
  }

  /**
   * How the working tree relates to `pinned`: commits between them, and which
   * of `paths` (workspace-relative) differ on disk from the pinned version.
   */
  async compareWith(pinned: string, paths: string[]): Promise<{ ahead: number; behind: number; changed: string[] }> {
    await this.init();
    const [behind, ahead] = (await this.git(['rev-list', '--left-right', '--count', `${pinned}...HEAD`])).trim().split(/\s+/).map(Number);
    const changed = paths.length
      ? (await this.git(['diff', '--name-only', '--no-renames', pinned, '--', ...paths.map((p) => `:(literal)${p}`)]))
          .split('\n')
          .filter(Boolean)
          .map((p) => this.toWorkspace(p))
      : [];
    return { ahead, behind, changed };
  }

  /** Uncommitted changes to tracked files (untracked files survive a checkout untouched). */
  async isDirty(): Promise<boolean> {
    await this.init();
    return (await this.git(['status', '--porcelain', '--untracked-files=no'])).trim() !== '';
  }

  /** `git checkout --detach <sha>` or `git checkout <branch>`. */
  async checkout(target: { sha: string } | { branch: string }): Promise<void> {
    await this.init();
    await this.git('sha' in target ? ['checkout', '-q', '--detach', target.sha] : ['checkout', '-q', target.branch], { cwd: this.top });
  }

  /** Stash tracked changes under `message`; false if there was nothing to stash. */
  async stash(message: string): Promise<boolean> {
    if (!(await this.isDirty())) {
      return false;
    }
    await this.git(['stash', 'push', '-q', '-m', message], { cwd: this.top });
    return true;
  }

  /** Pop the stash saved under `message` (wherever it now is in the list); false if it is gone. */
  async popStash(message: string): Promise<boolean> {
    await this.init();
    const list = (await this.git(['stash', 'list', '--format=%gd%x00%s'])).split('\n').filter(Boolean);
    const hit = list.map((l) => l.split('\0')).find(([, subject]) => subject === message || subject.endsWith(`: ${message}`));
    if (!hit) {
      return false;
    }
    await this.git(['stash', 'pop', '-q', hit[0]], { cwd: this.top });
    return true;
  }

  async fetch(): Promise<void> {
    await this.init();
    await this.git(['fetch', '-q', '--all'], { cwd: this.top });
  }

  /** Drop all refs of a task (the commits are then garbage-collected by git). */
  async dropRefs(prefix: string): Promise<void> {
    await this.init();
    const refs = (await this.git(['for-each-ref', '--format=%(refname)', `refs/nautilus/${sanitize(prefix)}`])).split('\n').filter(Boolean);
    for (const r of refs) {
      await this.git(['update-ref', '-d', r]);
    }
  }

  private showBuffer(commit: string, repoPath: string): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      execFile('git', ['show', `${commit}:${repoPath}`], { cwd: this.root, encoding: 'buffer', maxBuffer: 50_000_000 }, (err, out) =>
        err ? reject(err) : resolve(out),
      );
    });
  }

  private toWorkspace(repoPath: string): string {
    return path.relative(this.root, path.join(this.top!, repoPath)).split(path.sep).join('/');
  }

  private git(args: string[], opts: { env?: Record<string, string>; cwd?: string; input?: string } = {}): Promise<string> {
    return new Promise((resolve, reject) => {
      const child = execFile(
        'git',
        args,
        { cwd: opts.cwd ?? this.root, env: { ...process.env, ...opts.env }, maxBuffer: 50_000_000 },
        (err, stdout, stderr) => (err ? reject(new Error(`git ${args[0]}: ${stderr || err.message}`)) : resolve(stdout)),
      );
      if (opts.input !== undefined) {
        child.stdin?.end(opts.input);
      }
    });
  }
}

/** Added/changed line ranges per file (new-file line numbers) from a unified diff. */
export function addedRanges(patch: string): Map<string, [number, number][]> {
  const out = new Map<string, [number, number][]>();
  let file: string | undefined;
  let line = 0;
  for (const l of patch.split('\n')) {
    if (l.startsWith('+++ ')) {
      file = l === '+++ /dev/null' ? undefined : l.replace(/^\+\+\+ b\//, '');
      if (file) {
        out.set(file, []);
      }
    } else if (l.startsWith('@@')) {
      line = Number(/\+(\d+)/.exec(l)?.[1] ?? 0);
    } else if (file && l.startsWith('+')) {
      const ranges = out.get(file)!;
      const last = ranges[ranges.length - 1];
      if (last && last[1] === line - 1) {
        last[1] = line;
      } else {
        ranges.push([line, line]);
      }
      line++;
    } else if (file && (l.startsWith(' ') || l === '')) {
      line++;
    }
  }
  return out;
}

function sanitize(ref: string): string {
  return ref.replace(/[^A-Za-z0-9/_.-]/g, '-').replace(/\.\.+/g, '.').replace(/^\/+|\/+$/g, '');
}
