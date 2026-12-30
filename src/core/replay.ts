/**
 * Replays: a finished change, rebuilt block by block.
 *
 * The change is frozen as two versions of each file. A `write` command names a
 * part of the finished (or old) code; the matching lines of the real diff are
 * what gets typed, so a replay can't show code that isn't in the change, and
 * whatever no `write` covers can be listed.
 *
 * Everything here is a pure function of (files, writes so far), so seeking
 * back and forth just recomputes. vscode-free.
 */
import { Anchor, Command, NormalizedStep, NormalizedWalkthrough, Write, kindOf } from './schema';

export type Side = 'old' | 'new';

/** One line of the merged old + new file. */
export interface Entry {
  kind: 'same' | 'add' | 'del';
  text: string;
  /** 1-based line numbers in each version. */
  old?: number;
  new?: number;
  /** Changed lines next to each other form a block (its deletions come first). */
  block?: number;
}

export interface ReplayFile {
  path: string;
  status: 'added' | 'modified' | 'deleted';
  binary: boolean;
  entries: Entry[];
  oldText: string;
  newText: string;
}

const lines = (text: string): string[] => {
  const l = text.split('\n');
  if (l.at(-1) === '') {
    l.pop();
  }
  return l;
};

/** Merge both versions of a file along its unified diff. */
export function buildReplayFile(path: string, status: ReplayFile['status'], oldText: string, newText: string, patch: string | undefined): ReplayFile {
  const binary = oldText.includes('\0') || newText.includes('\0');
  const base = { path, status, binary, oldText, newText };
  if (binary) {
    return { ...base, entries: [] };
  }
  const a = lines(oldText);
  const b = lines(newText);
  const merged = mergePatch(a, b, patch ?? '');
  const valid =
    same(merged.flatMap((e) => (e.kind === 'add' ? [] : [e.text])), a) && same(merged.flatMap((e) => (e.kind === 'del' ? [] : [e.text])), b);
  // A patch that doesn't describe these texts (unusual git config): replace the whole file.
  return { ...base, entries: number(valid ? merged : [...a.map((text) => ({ kind: 'del' as const, text })), ...b.map((text) => ({ kind: 'add' as const, text }))]) };
}

const same = (x: string[], y: string[]) => x.length === y.length && x.every((l, i) => l === y[i]);

function mergePatch(a: string[], b: string[], patch: string): Entry[] {
  const out: Entry[] = [];
  let o = 0;
  let n = 0;
  const p = patch.split('\n');
  for (let i = 0; i < p.length; i++) {
    const m = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(p[i]);
    if (!m) {
      continue;
    }
    let oldLeft = Number(m[2] ?? 1);
    let newLeft = Number(m[4] ?? 1);
    // "-12,0" points at the line before the insertion.
    const start = oldLeft === 0 ? Number(m[1]) : Number(m[1]) - 1;
    for (; o < start && o < a.length; o++, n++) {
      out.push({ kind: 'same', text: a[o] });
    }
    // Deletions first, so that a block reads "old code, then new code".
    let adds: Entry[] = [];
    while ((oldLeft > 0 || newLeft > 0) && ++i < p.length) {
      const c = p[i][0];
      if (c === '\\') {
        continue; // "\ No newline at end of file"
      }
      if (c === '+') {
        adds.push({ kind: 'add', text: b[n++] ?? '' });
        newLeft--;
      } else if (c === '-') {
        out.push({ kind: 'del', text: a[o++] ?? '' });
        oldLeft--;
      } else {
        out.push(...adds, { kind: 'same', text: a[o++] ?? '' });
        adds = [];
        n++;
        oldLeft--;
        newLeft--;
      }
    }
    out.push(...adds);
  }
  for (; o < a.length; o++) {
    out.push({ kind: 'same', text: a[o] });
  }
  return out;
}

function number(entries: Entry[]): Entry[] {
  let o = 0;
  let n = 0;
  let block = -1;
  return entries.map((e, i) => {
    if (e.kind !== 'same' && (i === 0 || entries[i - 1].kind === 'same')) {
      block++;
    }
    return {
      ...e,
      ...(e.kind !== 'add' && { old: ++o }),
      ...(e.kind !== 'del' && { new: ++n }),
      ...(e.kind !== 'same' && { block }),
    };
  });
}

// --------------------------------------------------------------------- state

/** Indices of the changed entries that have been played, per file. */
export type Applied = ReadonlyMap<string, ReadonlySet<number>>;

export interface WriteResult {
  path: string;
  /** Entry indices this write types / removes. */
  adds: number[];
  dels: number[];
  /** Lines of the finished file it covers (undefined when it only removes code). */
  lines?: [number, number];
  error?: string;
}

export interface ReplayState {
  applied: Applied;
  /** One result per write, in order. */
  results: WriteResult[];
}

export function runWrites(files: ReadonlyMap<string, ReplayFile>, writes: readonly Write[]): ReplayState {
  const applied = new Map<string, Set<number>>();
  const results = writes.map((w): WriteResult => {
    const path = w.path;
    const file = files.get(path);
    const done = applied.get(path) ?? new Set<number>();
    try {
      if (!file) {
        throw new Error(`${path} isn't part of this change.`);
      }
      const r = selectWrite(file, done, w);
      applied.set(path, new Set([...done, ...r.adds, ...r.dels]));
      return r;
    } catch (e) {
      return { path, adds: [], dels: [], error: (e as Error).message };
    }
  });
  return { applied, results };
}

function selectWrite(file: ReplayFile, done: ReadonlySet<number>, w: Write): WriteResult {
  if (file.binary) {
    throw new Error(`${file.path} is a binary file: it can't be typed.`);
  }
  const todo = file.entries.flatMap((e, i) => (e.kind !== 'same' && !done.has(i) ? [i] : []));
  if (!hasAnchor(w)) {
    if (!todo.length) {
      throw new Error(`Everything in ${file.path} is already written.`);
    }
    return result(file, todo);
  }
  const ranges = sideRanges(file, w, w.side ?? 'new');
  for (const r of ranges) {
    const picked = w.side === 'old' ? todo.filter((i) => inside(file.entries[i].old, r)) : pickNew(file, todo, r);
    if (picked.length) {
      return result(file, picked);
    }
  }
  throw new Error(`${describe(file.path, w)}: nothing left to write there (unchanged code, or already written).`);
}

/** Bring lines a..b of the finished file to their final state. */
function pickNew(file: ReplayFile, todo: number[], r: [number, number]): number[] {
  const adds = todo.filter((i) => inside(file.entries[i].new, r));
  const touched = new Set(adds.map((i) => file.entries[i].block));
  const dels = todo.filter((i) => {
    const e = file.entries[i];
    if (e.kind !== 'del') {
      return false;
    }
    if (touched.has(e.block)) {
      return true; // the old code these lines replace
    }
    // Code deleted outright within the range.
    const block = file.entries.flatMap((x, j) => (x.block === e.block ? [j] : []));
    if (block.some((j) => file.entries[j].kind === 'add')) {
      return false;
    }
    const next = file.entries.slice(block.at(-1)! + 1).find((x) => x.new !== undefined)?.new;
    return next !== undefined && next > r[0] && next <= r[1];
  });
  return [...adds, ...dels].sort((x, y) => x - y);
}

function result(file: ReplayFile, picked: number[]): WriteResult {
  const adds = picked.filter((i) => file.entries[i].kind === 'add');
  const dels = picked.filter((i) => file.entries[i].kind === 'del');
  return { path: file.path, adds, dels, ...(adds.length && { lines: [file.entries[adds[0]].new!, file.entries[adds.at(-1)!].new!] as [number, number] }) };
}

const NONE: ReadonlySet<number> = new Set();

/** Indices of the entries on screen. */
function visible(file: ReplayFile, done: ReadonlySet<number> = NONE): number[] {
  return file.entries.flatMap((e, i) => (e.kind === 'same' || (e.kind === 'add') === done.has(i) ? [i] : []));
}

function join(list: string[], file: ReplayFile): string {
  const end = file.status === 'deleted' ? file.oldText : file.newText;
  return list.join('\n') + (list.length && end.endsWith('\n') ? '\n' : '');
}

/** The file as it stands at this point of the replay. */
export function textAt(file: ReplayFile, applied: Applied): string {
  return join(visible(file, applied.get(file.path)).map((i) => file.entries[i].text), file);
}

/** Where a write's new lines are on screen (1-based, inclusive), once written. */
export function linesOnScreen(file: ReplayFile, applied: Applied, entries: number[]): [number, number] | undefined {
  const at = visible(file, applied.get(file.path));
  const hits = entries.map((i) => at.indexOf(i)).filter((x) => x >= 0);
  return hits.length ? [Math.min(...hits) + 1, Math.max(...hits) + 1] : undefined;
}

/**
 * Where an anchor is on screen now. `lines` count in the finished file (or the
 * old one with side "old"), so they don't shift while the replay progresses.
 */
export function locate(file: ReplayFile, applied: Applied, a: Partial<Anchor>, side?: Side, within?: [number, number]): [number, number] {
  const at = visible(file, applied.get(file.path));
  let hidden = false;
  let problem: Error | undefined;
  const found: [number, number][] = [];
  for (const s of side ? [side] : (['new', 'old'] as const)) {
    let ranges: [number, number][];
    try {
      ranges = sideRanges(file, a, s);
    } catch (e) {
      problem ??= e as Error;
      continue;
    }
    for (const r of ranges) {
      const hits = at.flatMap((i, n) => (inside(file.entries[i][s], r) ? [n + 1] : []));
      if (hits.length) {
        found.push([hits[0], hits.at(-1)!]);
      } else {
        hidden = true;
      }
    }
    if (found.length) {
      break;
    }
  }
  const best = (within && found.find((r) => r[0] >= within[0] && r[1] <= within[1])) ?? found[0];
  if (best) {
    return best;
  }
  throw hidden ? new Error(`not on screen at this point of the replay (${side === 'old' ? 'already removed' : 'not written yet, or already removed'})`) : problem!;
}

// ------------------------------------------------------------------- anchors

const hasAnchor = (a: Partial<Anchor>) => a.match !== undefined || a.lines !== undefined || a.symbol !== undefined;
const inside = (n: number | undefined, [a, b]: [number, number]) => n !== undefined && n >= a && n <= b;

/** Every place an anchor matches in one version of the file. */
function sideRanges(file: ReplayFile, a: Partial<Anchor>, side: Side): [number, number][] {
  const text = side === 'old' ? file.oldText : file.newText;
  const count = lines(text).length;
  const which = side === 'old' ? 'old' : 'finished';
  if (a.match) {
    const out: [number, number][] = [];
    let endMissing = false;
    for (let at = text.indexOf(a.match); at >= 0; at = text.indexOf(a.match, at + 1)) {
      const start = lineAt(text, at);
      let end = lineAt(text, at + a.match.length - 1);
      if (a.endMatch) {
        const e = text.indexOf(a.endMatch, at + a.match.length);
        if (e < 0) {
          endMissing = true;
          continue;
        }
        end = lineAt(text, e + a.endMatch.length - 1);
      } else if (a.lines) {
        end = Math.min(count, start + (a.lines[1] - a.lines[0]));
      }
      out.push([start, end]);
    }
    if (out.length) {
      return out;
    }
    if (!a.lines) {
      throw new Error(endMissing ? `endMatch "${clip(a.endMatch!)}" not found after "${clip(a.match)}" in the ${which} file` : `text "${clip(a.match)}" not found in the ${which} file`);
    }
  }
  if (a.lines) {
    const [x, y] = a.lines;
    if (x > count || y < x) {
      throw new Error(`lines ${x}-${y} don't exist in the ${which} file (${count} lines)`);
    }
    return [[x, Math.min(y, count)]];
  }
  if (a.symbol) {
    throw new Error(`symbols can't be looked up in a replay: use match/endMatch or lines instead of "${a.symbol}"`);
  }
  return [[1, Math.max(1, count)]];
}

function lineAt(text: string, offset: number): number {
  let n = 1;
  for (let i = text.indexOf('\n'); i >= 0 && i < offset; i = text.indexOf('\n', i + 1)) {
    n++;
  }
  return n;
}

const clip = (s: string) => (s.length > 40 ? `${s.slice(0, 37)}…` : s).replace(/\n/g, '⏎');

export function describe(path: string, a: Partial<Anchor>): string {
  return `${path}${a.match ? ` "${clip(a.match)}"` : a.lines ? `:${a.lines[0]}-${a.lines[1]}` : ''}`;
}

// -------------------------------------------------------------------- typing

export interface Frame {
  text: string;
  /** 0-based position of the typing cursor. */
  caret: { line: number; character: number };
  /** 1-based lines typed so far (runs). */
  typed: [number, number][];
}

export interface Typing {
  /** 1-based on-screen lines about to be removed. */
  removing: [number, number][];
  /** Characters to type (indentation is free). */
  length: number;
  /** The file with the old code gone and `n` characters typed. */
  frame(n: number): Frame;
}

/** The animation of one write: old lines go, then the new ones are typed top to bottom. */
export function typing(file: ReplayFile, before: Applied, w: WriteResult): Typing {
  const done = before.get(file.path) ?? NONE;
  const removing = runs(visible(file, done).flatMap((i, n) => (w.dels.includes(i) ? [n + 1] : [])));
  const start = new Map<number, number>();
  let length = 0;
  const cost = (i: number) => file.entries[i].text.trimStart().length + 1;
  for (const i of w.adds) {
    start.set(i, length);
    length += cost(i);
  }
  const during = new Set([...done, ...w.adds, ...w.dels]);
  const rows = visible(file, during);
  return {
    removing,
    length,
    frame(n) {
      const out: string[] = [];
      const typed: number[] = [];
      let caret: Frame['caret'] | undefined;
      let last: Frame['caret'] | undefined;
      for (const i of rows) {
        const { text } = file.entries[i];
        const from = start.get(i);
        if (from === undefined) {
          out.push(text);
          continue;
        }
        if (from > n || (from === n && n > 0)) {
          continue; // not started
        }
        const shown = n - from >= cost(i) - 1 ? text : text.slice(0, text.length - text.trimStart().length + (n - from));
        out.push(shown);
        typed.push(out.length);
        last = { line: out.length - 1, character: shown.length };
        if (n - from < cost(i)) {
          caret = last;
        }
      }
      return { text: join(out, file), caret: caret ?? last ?? { line: Math.max(0, (removing[0]?.[0] ?? 1) - 1), character: 0 }, typed: runs(typed) };
    },
  };
}

/** Consecutive numbers as [first, last] runs. */
function runs(list: number[]): [number, number][] {
  const out: [number, number][] = [];
  for (const n of list) {
    const last = out.at(-1);
    if (last && last[1] === n - 1) {
      last[1] = n;
    } else {
      out.push([n, n]);
    }
  }
  return out;
}

// --------------------------------------------------------------- walkthrough

export const writesIn = (commands: Command[]): Write[] => commands.flatMap((c) => (kindOf(c) === 'write' ? [(c as { write: Write }).write] : []));

/** What earlier main-path steps have written when `step` starts (a detour: everything up to the step it hangs off). */
export function writesBefore(wt: NormalizedWalkthrough, step: NormalizedStep): Write[] {
  const main = wt.steps.filter((s) => !s.detour);
  const at = main.findIndex((s) => s.id === (step.detour?.from ?? step.id));
  return main.slice(0, step.detour ? at + 1 : at).flatMap((s) => writesIn(s.do));
}

export interface Remaining {
  path: string;
  status: ReplayFile['status'];
  added: number;
  removed: number;
  binary?: boolean;
}

/** The parts of the change that `applied` leaves out. */
export function remaining(files: ReadonlyMap<string, ReplayFile>, applied: Applied): Remaining[] {
  return [...files.values()].flatMap((f) => {
    const done = applied.get(f.path) ?? NONE;
    const left = f.entries.filter((e, i) => e.kind !== 'same' && !done.has(i));
    if (!left.length && f.entries.some((e) => e.kind !== 'same')) {
      return [];
    }
    const added = left.filter((e) => e.kind === 'add').length;
    return [{ path: f.path, status: f.status, added, removed: left.length - added, ...(f.binary && { binary: true }) }];
  });
}

export interface ReplayCheck {
  /** Commands that wouldn't work, with the reason. */
  problems: string[];
  /** Changes the replay never shows. */
  notShown: Remaining[];
}

/** Dry-run the main path: every write and every anchor in a replayed file. */
export function checkReplay(wt: NormalizedWalkthrough, files: ReadonlyMap<string, ReplayFile>): ReplayCheck {
  const problems: string[] = [];
  const writes: Write[] = [];
  let state = runWrites(files, writes);
  for (const step of wt.steps.filter((s) => !s.detour)) {
    let target: string | undefined;
    const check = (at: string, a: Partial<Anchor> & { side?: Side }) => {
      const file = files.get(a.path ?? target ?? '');
      if (!file || !hasAnchor(a)) {
        return;
      }
      try {
        locate(file, state.applied, a, a.side);
      } catch (e) {
        problems.push(`${at}: ${describe(file.path, a)}: ${(e as Error).message}`);
      }
    };
    step.do.forEach((c, i) => {
      const kind = kindOf(c);
      const at = `Step "${step.id}", command ${i + 1} (${kind})`;
      const body = (c as Record<string, any>)[kind];
      if (kind === 'write') {
        writes.push(body);
        state = runWrites(files, writes);
        target = body.path;
        const { error } = state.results.at(-1)!;
        if (error) {
          problems.push(`${at}: ${error}`);
        }
      } else if (kind === 'open') {
        target = body.diff || body.commit ? undefined : body.path;
        if (target) {
          check(at, body);
        }
      } else if (kind === 'highlight' || kind === 'spotlight' || kind === 'scroll') {
        check(at, body);
      } else if (kind === 'say' && (c as { at?: Anchor }).at) {
        check(at, (c as { at: Anchor }).at);
      }
    });
  }
  return { problems, notShown: remaining(files, state.applied) };
}

/** The lines on screen `a..b`, as lines of the finished file (undefined for code being deleted), and their text. */
export function screenLines(file: ReplayFile, applied: Applied, [a, b]: [number, number]): { lines?: [number, number]; code: string } {
  const picked = visible(file, applied.get(file.path)).slice(a - 1, b).map((i) => file.entries[i]);
  const nums = picked.flatMap((e) => (e.new !== undefined ? [e.new] : []));
  return { ...(nums.length && { lines: [nums[0], nums.at(-1)!] as [number, number] }), code: picked.map((e) => e.text).join('\n') };
}

/** Everything the main path writes. */
export const allWrites = (wt: NormalizedWalkthrough): Write[] => wt.steps.filter((s) => !s.detour).flatMap((s) => writesIn(s.do));
