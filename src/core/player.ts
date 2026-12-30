/**
 * The step interpreter: a step is a script of commands, played in order.
 *
 *  - Shorthands (trace, history) are expanded into plain commands first.
 *  - Scene commands (open, highlight, clear, scroll) fold into a Scene: pure
 *    data that the VS Code side renders. Seeking replays the fold, so going
 *    back never needs to undo anything.
 *  - `write` (replays) is typed while the says after it are spoken; anything
 *    else waits for it to finish.
 *  - Pauses and interactive commands split a step into beats: Next plays the
 *    next beat, Back the previous one.
 *
 * vscode-free; unit tested with fake effects.
 */
import {
  Anchor,
  COMMAND_SCHEMAS,
  Command,
  CommandKind,
  HighlightColor,
  HistoryCommand,
  INTERACTIVE,
  Location,
  NormalizedWalkthrough,
  OpenCommand,
  SayCommand,
  TraceCommand,
  Write,
  WriteCommand,
  kindOf,
} from './schema';
import { sayToSpeech, splitSentences } from './speech';
import type { LineRevision } from './linehistory';

// ------------------------------------------------------------------ expansion

/** Where an expanded command came from, for the transcript ("Hop 2/5"). */
export interface CommandMeta {
  group: 'trace' | 'history';
  /** Position in the group (0-based) and its size. */
  index: number;
  count: number;
  /** The group's title (trace/history `title`), on its first item. */
  title?: string;
  /** Header of this hop / revision: "d5d1cbd Cap retries at 3". */
  label?: string;
  /** Second line: "Ana, 1 year ago". */
  detail?: string;
  warning?: string;
  error?: string;
}

export interface Expanded {
  cmd: Command;
  kind: CommandKind;
  /** Index of the top-level command it came from (progress keys use it). */
  top: number;
  /** Set on the first command of each hop / revision. */
  meta?: CommandMeta;
}

/** What history expansion needs from git and the editor. */
export interface HistorySource {
  /** 1-based lines of a location today. */
  lines(at: Location): Promise<[number, number]>;
  lineHistory(path: string, lines: [number, number]): Promise<LineRevision[]>;
  resolveCommit(rev: string): Promise<string | undefined>;
  commitInfo(sha: string): Promise<{ subject: string; author: string; when: string } | undefined>;
}

const short = (sha: string) => sha.slice(0, 7);

/** Expand a step's commands (trace and history become plain commands). */
export async function expandCommands(commands: Command[], src?: HistorySource): Promise<Expanded[]> {
  const out: Expanded[] = [];
  for (const [top, cmd] of commands.entries()) {
    const kind = kindOf(cmd);
    if (kind === 'trace') {
      out.push(...expandTrace((cmd as TraceCommand).trace, top));
    } else if (kind === 'history') {
      out.push(...(await expandHistory((cmd as HistoryCommand).history, top, src)));
    } else {
      out.push({ cmd, kind, top });
    }
  }
  return out;
}

function expandTrace(t: TraceCommand['trace'], top: number): Expanded[] {
  const out: Expanded[] = [];
  t.hops.forEach((hop, i) => {
    const label = hop.at.symbol ? hop.at.symbol : (hop.at.path.split('/').pop() ?? hop.at.path);
    const meta: CommandMeta = { group: 'trace', index: i, count: t.hops.length, title: i === 0 ? t.title : undefined, label: `${hop.at.path}${hop.at.symbol ? ` › ${hop.at.symbol}` : ''}` };
    out.push({ cmd: { open: { ...hop.at, dim: 0.3, note: `${i + 1}/${t.hops.length}` } }, kind: 'open', top, meta });
    const text = hop.show ?? hop.say;
    out.push({ cmd: { say: hop.say ?? label, ...(text && text !== hop.say ? { show: text } : !hop.say ? { show: `\`${label}\`` } : {}) }, kind: 'say', top });
    if (!t.autoplay && i < t.hops.length - 1) {
      out.push({ cmd: { pause: 'Next hop ›' }, kind: 'pause', top });
    }
  });
  return out;
}

async function expandHistory(h: HistoryCommand['history'], top: number, src?: HistorySource): Promise<Expanded[]> {
  const fail = (error: string): Expanded[] => [
    { cmd: { open: { ...h.at } }, kind: 'open', top, meta: { group: 'history', index: 0, count: 1, title: h.title, label: describe(h.at), error } },
  ];
  if (!src) {
    return fail('History needs a git repository.');
  }
  let lines: [number, number];
  let revs: LineRevision[];
  try {
    lines = await src.lines(h.at);
    revs = await src.lineHistory(h.at.path, lines);
  } catch (e) {
    return fail((e as Error).message.split('\n')[0]);
  }
  interface Item {
    open: OpenCommand['open'];
    highlight?: [number, number];
    say: string;
    show?: string;
    label: string;
    detail?: string;
    warning?: string;
    error?: string;
  }
  const items: Item[] = [];
  const fromRev = (r: LineRevision, say?: string, show?: string): Item => ({
    open: { diff: r.sha, path: r.path },
    highlight: r.range,
    say: say ?? `${r.subject.replace(/[`*_]/g, '')}. ${r.author}, ${r.when}.`,
    show: show ?? (say ? undefined : `\`${short(r.sha)}\` ${r.subject}`),
    label: `${short(r.sha)} ${r.subject}`,
    detail: `${r.author}, ${r.when} · +${r.added} −${r.removed}`,
  });
  if (!h.revisions) {
    if (!revs.length) {
      return fail('git found no commits that changed these lines (are they committed?).');
    }
    items.push(...revs.map((r) => fromRev(r)));
  } else {
    for (const r of h.revisions) {
      if (!r.commit) {
        items.push({ open: { ...h.at }, say: r.say ?? 'And this is the code today.', show: r.show, label: 'Today' });
        continue;
      }
      const sha = await src.resolveCommit(r.commit);
      if (!sha) {
        items.push({ open: { ...h.at }, say: r.say ?? 'This commit is missing.', show: r.show, label: short(r.commit), error: `Commit ${short(r.commit)} isn't in your clone (try git fetch).` });
        continue;
      }
      const rev = revs.find((x) => x.sha === sha);
      if (rev) {
        items.push(fromRev(rev, r.say, r.show));
        continue;
      }
      const info = await src.commitInfo(sha);
      items.push({
        open: { diff: sha, path: h.at.path },
        say: r.say ?? info?.subject ?? 'A commit that changed this file.',
        show: r.show,
        label: `${short(sha)} ${info?.subject ?? ''}`.trim(),
        detail: info && `${info.author}, ${info.when}`,
        warning: "git log -L doesn't list this commit for these lines; showing its whole change to the file.",
      });
    }
  }
  const out: Expanded[] = [];
  items.forEach((it, i) => {
    const n = `${i + 1}/${items.length}`;
    const meta: CommandMeta = { group: 'history', index: i, count: items.length, title: i === 0 ? h.title ?? describe(h.at) : undefined, label: it.label, detail: it.detail, warning: it.warning, error: it.error };
    const today = !it.open.diff;
    out.push({ cmd: { open: today ? { ...it.open, dim: 0.3, note: `${n} · today` } : it.open }, kind: 'open', top, meta });
    if (it.highlight) {
      out.push({ cmd: { spotlight: { lines: it.highlight, side: 'new', note: `${n} · ${it.label.split(' ')[0]}` } }, kind: 'spotlight', top });
    }
    out.push({ cmd: { say: it.say, ...(it.show ? { show: it.show } : {}) }, kind: 'say', top });
    if (!h.autoplay && i < items.length - 1) {
      out.push({ cmd: { pause: 'Next revision ›' }, kind: 'pause', top });
    }
  });
  return out;
}

function describe(loc: Location): string {
  return loc.symbol ? `${loc.path} › ${loc.symbol}` : loc.lines ? `${loc.path}:${loc.lines[0]}-${loc.lines[1]}` : loc.path;
}

// ---------------------------------------------------------------------- scene

/** What the editor shows: the current target and the highlights, as data. */
export interface Target {
  path?: string;
  commit?: string;
  diff?: string;
}

export interface SceneHighlight {
  /** Named highlights stay until cleared; the unnamed one moves. */
  id?: string;
  anchor: Anchor;
  side?: 'old' | 'new';
  color: HighlightColor;
  note?: string;
  /** The target it was made in (path and diff side default to it). */
  target: Target;
  /** Lights what this write (index in `Scene.writes`) typed, instead of the anchor. */
  write?: number;
}

/** The area under discussion: kept bright while highlights move inside it. */
export interface SceneArea {
  anchor: Anchor;
  side?: 'old' | 'new';
  note?: string;
  target: Target;
}

export interface Scene {
  target?: Target;
  /** Opacity of the rest of the target's file(s); undefined = no dimming. */
  dim?: number;
  area?: SceneArea;
  highlights: SceneHighlight[];
  /** What to scroll to (undefined: the top of the target). */
  reveal?: { anchor: Anchor; side?: 'old' | 'new'; target: Target };
  /** Replays: every block written so far, earlier steps included. */
  writes?: Write[];
}

export const SCENE_KINDS: ReadonlySet<CommandKind> = new Set(['open', 'spotlight', 'highlight', 'clear', 'scroll']);

/** Commands that change the scene (a `write` does too, but takes time to type). */
const changesScene = (kind: CommandKind) => kind === 'write' || SCENE_KINDS.has(kind);

export const emptyScene = (writes?: Write[]): Scene => ({ highlights: [], ...(writes && { writes }) });

const ANCHOR_KEYS = ['symbol', 'match', 'endMatch', 'lines'] as const;
const hasAnchor = (a: object) => ANCHOR_KEYS.some((k) => (a as Record<string, unknown>)[k] !== undefined);

/** Apply one scene command (pure). */
export function applyScene(scene: Scene, cmd: Command): Scene {
  const kind = kindOf(cmd);
  if (kind === 'open') {
    const o = (cmd as OpenCommand).open;
    const target: Target = { path: o.path, commit: o.commit, diff: o.diff };
    const anchored = hasAnchor(o);
    const anchor: Anchor = { path: o.path, symbol: o.symbol, match: o.match, endMatch: o.endMatch, lines: o.lines };
    const highlights = scene.highlights.filter((h) => h.id);
    const area = anchored ? { anchor, note: o.note, target } : undefined;
    return { ...(scene.writes && { writes: scene.writes }), target, dim: o.dim ?? (anchored ? 0.3 : undefined), area, highlights, reveal: anchored ? { anchor, target } : undefined };
  }
  if (kind === 'write') {
    const w = (cmd as WriteCommand).write;
    const writes = [...(scene.writes ?? []), w];
    const target: Target = { path: w.path };
    const anchor: Anchor = { path: w.path };
    const written: SceneHighlight = { anchor, color: 'added', note: w.note, target, write: writes.length - 1 };
    return { target, highlights: [...scene.highlights.filter((h) => h.id), written], reveal: { anchor, target }, writes };
  }
  if (kind === 'spotlight') {
    const { side, note, dim, ...anchor } = (cmd as Extract<Command, { spotlight: unknown }>).spotlight;
    const target = scene.target ?? { path: anchor.path };
    return {
      ...scene,
      target,
      dim: dim ?? scene.dim ?? 0.3,
      area: { anchor, side, note, target },
      highlights: scene.highlights.filter((h) => h.id),
      reveal: { anchor, side, target },
    };
  }
  if (kind === 'highlight') {
    const h = (cmd as Extract<Command, { highlight: unknown }>).highlight;
    const target = scene.target ?? { path: h.path };
    const { side, color, note, id, dim, ...anchor } = h;
    const highlights = scene.highlights.filter((x) => (id ? x.id !== id : !!x.id));
    highlights.push({ id, anchor, side, color: color ?? 'focus', note, target });
    return { ...scene, target: scene.target ?? target, dim: dim ?? scene.dim, highlights, reveal: { anchor, side, target } };
  }
  if (kind === 'clear') {
    const c = (cmd as Extract<Command, { clear: unknown }>).clear;
    return c === true ? { ...scene, dim: undefined, area: undefined, highlights: [] } : { ...scene, highlights: scene.highlights.filter((h) => h.id !== c) };
  }
  if (kind === 'scroll') {
    const a = (cmd as Extract<Command, { scroll: unknown }>).scroll;
    return { ...scene, reveal: { anchor: a, target: scene.target ?? { path: a.path } } };
  }
  return scene;
}

export function sceneAt(list: Expanded[], k: number, before?: Write[]): Scene {
  let scene = emptyScene(before);
  for (const e of list.slice(0, k)) {
    if (changesScene(e.kind)) {
      scene = applyScene(scene, e.cmd);
    }
  }
  return scene;
}

// ---------------------------------------------------------------------- beats

/** Start index of each beat: 0, and the index after every pause / interactive command. */
export function beatStarts(list: Expanded[]): number[] {
  const starts = [0];
  list.forEach((e, i) => {
    if (INTERACTIVE.has(e.kind) && i + 1 < list.length) {
      starts.push(i + 1);
    }
  });
  return starts;
}

/** The beat containing command `i`. */
export function beatOf(starts: number[], i: number): number {
  let b = 0;
  starts.forEach((s, n) => {
    if (s <= i) {
      b = n;
    }
  });
  return b;
}

// --------------------------------------------------------------------- player

export interface Effects {
  /** Render the scene (open editors, decorate). */
  scene(scene: Scene): Promise<void>;
  /** Speak a sentence (or wait a reading delay); resolves when done or stopped. `index` is its position in the list. */
  say(cmd: SayCommand, index: number): Promise<void>;
  /** Type a block (replays); resolves when done or stopped. Never rejects. */
  write(before: Scene, after: Scene): Promise<void>;
  /** Stop speaking, waiting and typing. */
  stopSpeech(): void;
  wait(ms: number): Promise<void>;
  /** Position, revealed count or playing state changed (re-render the panel). */
  changed(): void;
}

/**
 * Plays one step. `revealed` (how many commands the learner has seen) only
 * grows; `position` is the next command to run.
 */
export class Player {
  list: Expanded[] = [];
  position = 0;
  revealed = 0;
  playing = false;
  /** Index of the command being spoken, while speaking. */
  speakingAt?: number;
  private run = 0;
  private starts: number[] = [0];
  /** Replays: what earlier steps wrote. */
  private before?: Write[];

  constructor(private readonly fx: Effects) {}

  load(list: Expanded[], revealed: number, before?: Write[]): void {
    this.stop();
    this.before = before;
    this.list = list;
    this.starts = beatStarts(list);
    this.position = 0;
    this.revealed = Math.min(revealed, list.length);
  }

  /** The scene at the current position. */
  get scene(): Scene {
    return sceneAt(this.list, this.position, this.before);
  }

  get length(): number {
    return this.list.length;
  }

  get beats(): number {
    return this.starts.length;
  }

  /** The beat the learner is on: the one containing the last command run. */
  get beat(): number {
    return beatOf(this.starts, Math.max(0, this.position - 1));
  }

  get done(): boolean {
    return this.position >= this.list.length;
  }

  /** The interactive command playback stopped after, if any (for the Next label). */
  get stoppedAt(): Expanded | undefined {
    const prev = this.list[this.position - 1];
    return !this.playing && prev && INTERACTIVE.has(prev.kind) ? prev : undefined;
  }

  /** Where to start when entering the step: its beginning, its end when fully seen, or where the learner left off. */
  async enter(opts: { autoplay: boolean; atEnd?: boolean }): Promise<void> {
    const len = this.list.length;
    if (opts.atEnd || (this.revealed >= len && len > 0)) {
      return this.seek(len, false);
    }
    if (this.revealed > 0) {
      const atBoundary = this.starts.includes(this.revealed);
      return this.seek(this.revealed, opts.autoplay && !atBoundary);
    }
    if (!opts.autoplay) {
      // Set the scene, then wait for Play.
      const first = this.list.findIndex((e) => !SCENE_KINDS.has(e.kind));
      return this.seek(first < 0 ? len : first, false);
    }
    return this.seek(0, true);
  }

  /** Jump to command `k`: rebuild the scene from the start (no undo), then optionally play on. */
  async seek(k: number, play: boolean): Promise<void> {
    this.stop();
    const token = this.run;
    this.position = Math.max(0, Math.min(k, this.list.length));
    this.revealed = Math.max(this.revealed, this.position);
    await this.fx.scene(this.scene);
    if (token !== this.run) {
      return;
    }
    this.fx.changed();
    if (play) {
      await this.play();
    }
  }

  /** Play from the current position to the end of the beat. */
  async play(): Promise<void> {
    this.stop();
    const token = ++this.run;
    this.playing = true;
    this.fx.changed();
    let scene = this.scene;
    let typing: Promise<void> | undefined;
    // The editor may show something else (an aside): put this step's scene back.
    await this.fx.scene(scene);
    try {
      while (this.position < this.list.length && token === this.run) {
        const e = this.list[this.position];
        if (typing && e.kind !== 'say' && e.kind !== 'wait') {
          await typing;
          typing = undefined;
          continue; // still our run?
        }
        if (e.kind === 'write') {
          const before = scene;
          scene = applyScene(scene, e.cmd);
          this.advance();
          this.fx.changed();
          typing = this.fx.write(before, scene);
          continue;
        }
        if (SCENE_KINDS.has(e.kind)) {
          // Fold consecutive scene commands into one render.
          while (this.position < this.list.length && SCENE_KINDS.has(this.list[this.position].kind)) {
            scene = applyScene(scene, this.list[this.position].cmd);
            this.advance();
          }
          await this.fx.scene(scene);
          continue;
        }
        if (e.kind === 'say') {
          this.revealed = Math.max(this.revealed, this.position + 1);
          this.speakingAt = this.position;
          this.fx.changed();
          await this.fx.say(e.cmd as SayCommand, this.position);
          this.speakingAt = undefined;
          if (token !== this.run) {
            return;
          }
          this.advance();
          continue;
        }
        if (e.kind === 'wait') {
          await this.fx.wait((e.cmd as { wait: number }).wait);
          if (token !== this.run) {
            return;
          }
          this.advance();
          continue;
        }
        this.advance();
        if (INTERACTIVE.has(e.kind)) {
          return; // the beat ends here
        }
      }
      await typing;
    } finally {
      if (token === this.run) {
        this.playing = false;
        this.speakingAt = undefined;
        this.fx.changed();
      }
    }
  }

  /** Next: play the next beat (or skip the rest of this one). Returns false at the end of the step. */
  async next(): Promise<boolean> {
    if (this.playing) {
      // Skip the rest of this beat.
      const end = this.starts.find((s) => s > this.position) ?? this.list.length;
      await this.seek(end, false);
      return true;
    }
    if (this.done) {
      return false;
    }
    await this.play();
    return true;
  }

  /** Back: replay this beat if it's playing, else the previous one. Returns false at the first beat. */
  async back(): Promise<boolean> {
    const b = this.beat;
    if (this.playing && this.position > this.starts[b]) {
      await this.seek(this.starts[b], true);
      return true;
    }
    if (b === 0) {
      return false;
    }
    await this.seek(this.starts[b - 1], true);
    return true;
  }

  /** Replay the current beat from its start. */
  async replayBeat(): Promise<void> {
    await this.seek(this.starts[this.beat], true);
  }

  stop(): void {
    this.run++;
    if (this.playing) {
      this.fx.stopSpeech();
    }
    this.playing = false;
    this.speakingAt = undefined;
  }

  private advance(): void {
    this.position++;
    this.revealed = Math.max(this.revealed, this.position);
  }
}

/** What a step will say (for TTS prefetch), without expanding history. */
export function spokenLines(commands: Command[]): string[] {
  return commands.flatMap((c) => {
    const kind = kindOf(c);
    if (kind === 'say') {
      return [sayToSpeech((c as SayCommand).say)];
    }
    if (kind === 'trace') {
      return (c as TraceCommand).trace.hops.flatMap((h) => (h.say ? [sayToSpeech(h.say)] : []));
    }
    if (kind === 'history') {
      return ((c as HistoryCommand).history.revisions ?? []).flatMap((r) => (r.say ? [sayToSpeech(r.say)] : []));
    }
    return [];
  });
}

// ---------------------------------------------------------------------- lints

/** Style problems worth telling the author about (not errors). */
export function lintWalkthrough(wt: NormalizedWalkthrough): string[] {
  const out: string[] = [];
  for (const step of wt.steps) {
    let opened = false;
    step.do.forEach((c, i) => {
      const kind = kindOf(c);
      const at = `Step "${step.id}", command ${i + 1}`;
      if (kind === 'open' || kind === 'trace' || kind === 'history' || kind === 'write') {
        opened = true;
      }
      if (kind === 'say') {
        const n = splitSentences((c as SayCommand).say).length;
        if (n > 2) {
          out.push(`${at}: a say has ${n} sentences; keep it to one or two, and split the rest into highlight + say pairs.`);
        }
      }
      const own = (c as Record<string, { path?: string } | undefined>)[kind];
      if ((kind === 'highlight' || kind === 'spotlight' || kind === 'scroll') && !opened && !own?.path) {
        out.push(`${at}: ${kind} before any open, without a path.`);
      }
    });
  }
  return out;
}

/** Re-exported for callers that check kinds. */
export { COMMAND_SCHEMAS, INTERACTIVE, kindOf };
