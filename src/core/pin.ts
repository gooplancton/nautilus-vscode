/**
 * Pinned commits: a walkthrough records the commit it was written against, and
 * the extension compares it with what the learner has checked out.
 */

/** Workspace-relative files a walkthrough points at (every `path` in its blocks). */
export function walkthroughPaths(wt: { steps: { blocks: unknown[] }[] }): string[] {
  const out = new Set<string>();
  const visit = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(visit);
    } else if (v && typeof v === 'object') {
      for (const [k, x] of Object.entries(v)) {
        if (k === 'path' && typeof x === 'string' && x && !x.startsWith('/')) {
          out.add(x.replace(/^\.\//, ''));
        } else {
          visit(x);
        }
      }
    }
  };
  wt.steps.forEach((s) => visit(s.blocks));
  return [...out].sort();
}

export type PinState =
  /** HEAD is the pinned commit. */
  | 'match'
  /** HEAD differs, but none of the files the walkthrough uses do. */
  | 'unchanged'
  /** HEAD differs and some of the files it uses changed: highlights may be off. */
  | 'changed'
  /** The pinned commit isn't in this clone. */
  | 'missing';

export interface PinInfo {
  commit: string;
  branch?: string;
  head?: { sha: string; branch?: string };
  /** Undefined when the commit is missing. */
  compare?: { ahead: number; behind: number; changed: string[] };
}

export interface PinView {
  state: PinState;
  commit: string;
  short: string;
  branch?: string;
  headShort?: string;
  headBranch?: string;
  /** Commits on HEAD that the pinned commit doesn't have, and the reverse. */
  ahead: number;
  behind: number;
  changed: string[];
  /** One line for the learner (and the agent). */
  summary: string;
}

export const shortSha = (sha: string) => sha.slice(0, 7);

export function pinView(info: PinInfo): PinView {
  const short = shortSha(info.commit);
  const base = {
    commit: info.commit,
    short,
    branch: info.branch,
    headShort: info.head && shortSha(info.head.sha),
    headBranch: info.head?.branch,
    ahead: info.compare?.ahead ?? 0,
    behind: info.compare?.behind ?? 0,
    changed: info.compare?.changed ?? [],
  };
  const written = `Written at ${short}${info.branch ? ` (${info.branch})` : ''}`;
  if (!info.compare || !info.head) {
    return { ...base, state: 'missing', summary: `${written}, which isn't in your clone.` };
  }
  const { ahead, behind, changed } = info.compare;
  if (info.head.sha === info.commit || (ahead === 0 && behind === 0)) {
    return { ...base, state: 'match', summary: `You have ${short} checked out, the commit this walkthrough was written against.` };
  }
  const where = info.head.branch ? `${shortSha(info.head.sha)} (${info.head.branch})` : shortSha(info.head.sha);
  const relation =
    behind === 0
      ? `${count(ahead, 'commit')} before ${where}`
      : ahead === 0
        ? `${count(behind, 'commit')} after ${where}`
        : `on a different line of history from ${where}`;
  if (!changed.length) {
    return { ...base, state: 'unchanged', summary: `${written}, ${relation}. The files it uses haven't changed since.` };
  }
  const list = changed.slice(0, 3).join(', ') + (changed.length > 3 ? ` and ${changed.length - 3} more` : '');
  return {
    ...base,
    state: 'changed',
    summary: `${written}, ${relation}. ${changed.length === 1 ? 'One file it uses has' : `${changed.length} files it uses have`} changed since (${list}), so some highlights may be off.`,
  };
}

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}
