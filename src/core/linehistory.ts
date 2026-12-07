/**
 * Line history and diff line mapping, for history blocks and diff focus.
 * Pure functions over git output (vscode-free, unit tested).
 */

/** Separates commits in `git log -L` output (see LINE_LOG_FORMAT). */
export const LINE_LOG_FORMAT = '%x1e%H%x09%P%x09%an%x09%aI%x09%ar%x09%s';

export interface LineRevision {
  sha: string;
  /** First parent; undefined for a root commit. */
  parent?: string;
  author: string;
  /** ISO date and "3 months ago". */
  date: string;
  when: string;
  subject: string;
  /** Repo-relative path of the file in this commit, and in its parent (differs after a rename). */
  path: string;
  oldPath?: string;
  /** 1-based inclusive range of the snippet in this commit's version of the file. */
  range: [number, number];
  /** The same in the parent's version; undefined when this commit introduced the snippet. */
  oldRange?: [number, number];
  added: number;
  removed: number;
  /** The snippet's diff in this commit (as `git log -L` prints it). */
  patch: string;
}

/** Parse `git log --format=LINE_LOG_FORMAT -L a,b:path` (newest first, as git prints it). */
export function parseLineLog(out: string): LineRevision[] {
  const revs: LineRevision[] = [];
  for (const chunk of out.split('\x1e').slice(1)) {
    const nl = chunk.indexOf('\n');
    const header = nl < 0 ? chunk : chunk.slice(0, nl);
    const body = nl < 0 ? '' : chunk.slice(nl + 1);
    const [sha, parents, author, date, when, ...subject] = header.split('\t');
    if (!/^[0-9a-f]{40,64}$/.test(sha)) {
      continue;
    }
    let path = '';
    let oldPath: string | undefined;
    let newStart = Infinity;
    let newEnd = 0;
    let oldStart = Infinity;
    let oldEnd = 0;
    let added = 0;
    let removed = 0;
    const patch: string[] = [];
    let inDiff = false;
    for (const l of body.split('\n')) {
      if (l.startsWith('diff --git ')) {
        inDiff = true;
      }
      if (!inDiff) {
        continue;
      }
      patch.push(l);
      if (l.startsWith('--- ')) {
        oldPath = l === '--- /dev/null' ? undefined : l.replace(/^--- a\//, '');
      } else if (l.startsWith('+++ ')) {
        path = l.replace(/^\+\+\+ b\//, '');
      } else if (l.startsWith('@@')) {
        const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
        if (m) {
          const [os, ol, ns, nlen] = [Number(m[1]), m[2] === undefined ? 1 : Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
          if (ol > 0) {
            oldStart = Math.min(oldStart, os);
            oldEnd = Math.max(oldEnd, os + ol - 1);
          }
          if (nlen > 0) {
            newStart = Math.min(newStart, ns);
            newEnd = Math.max(newEnd, ns + nlen - 1);
          }
        }
      } else if (l.startsWith('+')) {
        added++;
      } else if (l.startsWith('-')) {
        removed++;
      }
    }
    if (!path || newEnd === 0) {
      continue;
    }
    const parent = parents.split(' ').filter(Boolean)[0];
    revs.push({
      sha,
      parent,
      author,
      date,
      when,
      subject: subject.join('\t'),
      path,
      oldPath,
      range: [newStart, newEnd],
      oldRange: oldPath && oldEnd > 0 ? [oldStart, oldEnd] : undefined,
      added,
      removed,
      patch: patch.join('\n').trimEnd(),
    });
  }
  return revs;
}

interface Hunk {
  oldStart: number;
  oldLen: number;
  newStart: number;
  newLen: number;
  /** Lines in order: ' ' context, '-' removed, '+' added. */
  lines: string[];
}

function hunks(patch: string): Hunk[] {
  const out: Hunk[] = [];
  let cur: Hunk | undefined;
  for (const l of patch.split('\n')) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(l);
    if (m) {
      cur = { oldStart: Number(m[1]), oldLen: m[2] === undefined ? 1 : Number(m[2]), newStart: Number(m[3]), newLen: m[4] === undefined ? 1 : Number(m[4]), lines: [] };
      out.push(cur);
    } else if (cur && (l.startsWith(' ') || l.startsWith('-') || l.startsWith('+'))) {
      cur.lines.push(l[0]);
    } else if (cur && l === '') {
      cur.lines.push(' ');
    }
  }
  return out;
}

/**
 * Where a range on one side of a diff lands on the other side. Unchanged
 * lines map one to one; a line inside a changed block maps to the whole
 * block on the other side. `range` is undefined when the other side has no
 * lines there (code deleted or added outright); `line` is still where it sits.
 */
export function mapRange(patch: string | undefined, side: 'old' | 'new', [a, b]: [number, number]): { range?: [number, number]; line: number } {
  // The hunks as runs of lines: unchanged (one line each) or a change block. An empty side is [k, k-1]: no lines, sitting before line k.
  const blocks: { old: [number, number]; new: [number, number]; changed: boolean }[] = [];
  for (const h of hunks(patch ?? '')) {
    let o = h.oldStart;
    let n = h.newStart;
    // A pure insertion/deletion header ("-12,0") points at the line before.
    if (h.oldLen === 0) {
      o++;
    }
    if (h.newLen === 0) {
      n++;
    }
    let i = 0;
    while (i < h.lines.length) {
      if (h.lines[i] === ' ') {
        blocks.push({ old: [o, o], new: [n, n], changed: false });
        o++;
        n++;
        i++;
        continue;
      }
      const o0 = o;
      const n0 = n;
      while (i < h.lines.length && h.lines[i] !== ' ') {
        if (h.lines[i] === '-') {
          o++;
        } else {
          n++;
        }
        i++;
      }
      blocks.push({ old: [o0, o - 1], new: [n0, n - 1], changed: true });
    }
  }
  const from = side === 'old' ? 'old' : 'new';
  const to = side === 'old' ? 'new' : 'old';
  /** Map one line outside every hunk, by the offset of the last block before it. */
  const shift = (line: number): number => {
    let delta = 0;
    for (const bl of blocks) {
      const fromEnd = bl[from][1] >= bl[from][0] ? bl[from][1] : bl[from][0] - 1;
      const toEnd = bl[to][1] >= bl[to][0] ? bl[to][1] : bl[to][0] - 1;
      if (fromEnd < line) {
        delta = toEnd - fromEnd;
      }
    }
    return line + delta;
  };
  let lo = Infinity;
  let hi = 0;
  let anchor: number | undefined;
  for (let line = a; line <= b; line++) {
    const bl = blocks.find((x) => x[from][1] >= x[from][0] && line >= x[from][0] && line <= x[from][1]);
    if (!bl) {
      const m = shift(line);
      lo = Math.min(lo, m);
      hi = Math.max(hi, m);
      continue;
    }
    if (bl[to][1] >= bl[to][0]) {
      lo = Math.min(lo, bl.changed ? bl[to][0] : bl[to][0] + (line - bl[from][0]));
      hi = Math.max(hi, bl.changed ? bl[to][1] : bl[to][0] + (line - bl[from][0]));
    } else {
      anchor ??= bl[to][0];
    }
  }
  if (hi === 0) {
    return { line: Math.max(1, anchor ?? shift(a)) };
  }
  return { range: [lo, hi], line: lo };
}
