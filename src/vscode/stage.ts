/**
 * Renders a player Scene in VS Code: opens the target (a file, a file at a
 * commit, or a diff), resolves the highlights' anchors (on either side of a
 * diff, with the matching lines lit on the other side), and decorates.
 */
import * as vscode from 'vscode';
import { Anchor, Focus, HighlightColor } from '../core/schema';
import { Scene, SceneArea, SceneHighlight, Target } from '../core/player';
import { mapRange } from '../core/linehistory';
import { ReplayFile, locate } from '../core/replay';
import { ChangeSet, GitCheckpoints, ResolvedRange } from '../task/checkpoints';
import { ResolvedLocation, linesAt, resolveLocation, toUri } from './anchors';
import { checkpointUri } from './changes';
import { codeColumn } from './columns';
import { ReplayEditor } from './replay';
import { Spotlight } from './spotlight';

/** A target, resolved to documents. */
export interface ShownTarget {
  key: string;
  target: Target;
  path: string;
  /** The document a plain file/commit target shows, or a diff's new side. */
  uri: vscode.Uri;
  diff?: { range: ResolvedRange; left: vscode.Uri; right: vscode.Uri; status?: string; patch?: string; files: ChangeSet['files'] };
  /** Set in a replay: the changed file, shown as it stands at this point. */
  replay?: ReplayFile;
  label: string;
}

export interface ResolvedHighlight {
  h: SceneHighlight;
  loc?: ResolvedLocation;
  other?: ResolvedLocation;
  error?: string;
}

export class Stage {
  private ranges = new Map<string, Promise<ResolvedRange>>();
  private diffs = new Map<string, Promise<ChangeSet>>();
  private token = 0;
  /** The target on screen, and what is lit. */
  shown?: ShownTarget;
  /** The area under discussion, resolved. */
  area?: ResolvedHighlight;
  lit: ResolvedHighlight[] = [];
  /** Problems resolving the current scene (shown in the panel). */
  problems: string[] = [];
  private shownKey?: string;
  private revealedKey?: string;
  /** A block being typed (replays). */
  writing?: Promise<void>;

  constructor(
    private readonly spotlight: Spotlight,
    private readonly checkpoints: () => GitCheckpoints | undefined,
    private readonly replay: ReplayEditor,
    private readonly log: (m: string) => void,
  ) {}

  /** Forget cached git data (new walkthrough, or HEAD moved). */
  reset(): void {
    this.ranges.clear();
    this.diffs.clear();
    this.shown = undefined;
    this.shownKey = undefined;
    this.revealedKey = undefined;
    this.lit = [];
    this.area = undefined;
    this.problems = [];
    this.spotlight.clear();
  }

  /** A new step: the next render re-opens its target even if it's the same file. */
  newStep(): void {
    this.shownKey = undefined;
    this.revealedKey = undefined;
  }

  async render(scene: Scene): Promise<void> {
    const token = ++this.token;
    await this.replay.setWrites(scene.writes ?? []);
    const problems: string[] = [];
    let shown: ShownTarget | undefined;
    if (scene.target) {
      try {
        shown = await this.resolveTarget(scene.target);
      } catch (e) {
        problems.push((e as Error).message);
      }
    }
    const area = scene.area ? await this.resolveHighlight(areaHighlight(scene.area)) : undefined;
    // Highlights are looked for inside the area first (a short `match` is enough).
    const lit = await Promise.all(scene.highlights.map((h) => this.resolveHighlight(h, area && sameDoc(area, h) ? area.loc?.range : undefined)));
    let reveal: ResolvedLocation | undefined;
    if (scene.reveal) {
      const r = scene.reveal;
      const same = [...lit, ...(area ? [area] : [])].find((x) => x.h.anchor === r.anchor);
      reveal = same ? same.loc : (await this.resolveAnchor(r.anchor, r.side, r.target).catch(() => undefined));
    }
    if (token !== this.token) {
      return;
    }
    for (const x of [...(area ? [area] : []), ...lit]) {
      if (x.error) {
        problems.push(x.error);
      }
    }
    this.problems = problems;
    this.lit = lit;
    this.area = area;
    this.shown = shown;

    // Decorate.
    this.spotlight.clear();
    const items: { loc: ResolvedLocation; note?: string; color: HighlightColor | 'area' }[] = [];
    if (area?.loc) {
      items.push({ loc: area.loc, note: area.h.note, color: 'area' });
      if (area.other) {
        items.push({ loc: area.other, color: 'area' });
      }
    }
    for (const x of lit) {
      if (x.loc) {
        items.push({ loc: x.loc, note: x.h.note, color: x.h.color });
      }
      if (x.other) {
        items.push({ loc: x.other, color: x.h.color });
      }
    }
    this.spotlight.highlight(items, scene.dim);
    if (scene.dim !== undefined && shown) {
      for (const uri of shown.diff ? [shown.diff.left, shown.diff.right] : [shown.uri]) {
        this.spotlight.dimFile(uri, scene.dim);
      }
    }

    // Open the target (only when it changed), then scroll.
    if (shown && shown.key !== this.shownKey) {
      this.shownKey = shown.key;
      this.revealedKey = undefined;
      await this.open(shown, reveal);
    }
    const rkey = reveal && `${reveal.uri.toString()}#${reveal.range.start.line}`;
    if (reveal && rkey !== this.revealedKey) {
      this.revealedKey = rkey;
      await this.scrollTo(reveal);
    }
  }

  /** Type the block that turns `before` into `after`, then light it. */
  write(before: Scene, after: Scene): Promise<void> {
    const run = this.replay.begin();
    const typing = (async () => {
      await this.render({ target: after.target, highlights: [], writes: before.writes });
      if (await this.replay.type(run, after.writes!)) {
        await this.render(after);
      }
    })()
      .catch((e) => this.log(`Typing failed: ${(e as Error).message}`))
      .finally(() => {
        if (this.writing === typing) {
          this.writing = undefined;
        }
      });
    this.writing = typing;
    return typing;
  }

  /** Resolve what a narration line points at, inside the current target. */
  async resolveFocus(f: Focus): Promise<ResolvedLocation | undefined> {
    const last = this.lit.at(-1) ?? this.area;
    const target = last?.h.target ?? this.shown?.target;
    if (!target) {
      return undefined;
    }
    const sideOf = f.side ?? last?.h.side;
    const within = last?.loc && (!f.path || f.path === last.loc.location.path) && (!f.side || f.side === (last.h.side ?? 'new')) ? last.loc.range : undefined;
    return this.resolveAnchor(f, sideOf, target, within).catch((e) => {
      this.log(`Narration focus: ${(e as Error).message}`);
      return undefined;
    });
  }

  /** Where to look for identifiers mentioned in a sentence: what is lit. */
  scopes(): ResolvedLocation[] {
    return [...this.lit, ...(this.area ? [this.area] : [])].flatMap((x) => (x.loc ? [x.loc] : []));
  }

  // ------------------------------------------------------------ resolving

  private range(diff: string): Promise<ResolvedRange> {
    let p = this.ranges.get(diff);
    if (!p) {
      const cp = this.checkpoints();
      p = cp ? cp.resolveRange(diff) : Promise.reject(new Error('Diffs need a git repository.'));
      this.ranges.set(diff, p);
      p.catch(() => this.ranges.delete(diff));
    }
    return p;
  }

  private changes(diff: string, path?: string): Promise<ChangeSet> {
    const key = `${diff}\u0000${path ?? ''}`;
    let p = this.diffs.get(key);
    if (!p) {
      p = this.range(diff).then((r) => this.checkpoints()!.diff(r.from, r.to, path ? [path] : undefined));
      this.diffs.set(key, p);
      p.catch(() => this.diffs.delete(key));
    }
    return p;
  }

  async resolveTarget(t: Target): Promise<ShownTarget> {
    if (t.diff) {
      const range = await this.range(t.diff);
      let path = t.path;
      let d = await this.changes(t.diff, path);
      if (!path) {
        const first = d.files.find((f) => f.status !== 'deleted') ?? d.files[0];
        if (!first) {
          throw new Error(`No changes in ${t.diff}.`);
        }
        path = first.path;
        d = await this.changes(t.diff, path);
      }
      const file = d.files.find((f) => f.path === path);
      const left = sideUri(range, 'old', path);
      const right = sideUri(range, 'new', path);
      return {
        key: `diff:${t.diff}:${path}`,
        target: { diff: t.diff, path },
        path,
        uri: right,
        diff: { range, left, right, status: file?.status, patch: d.perFile[path], files: d.files },
        label: `${path} (${range.label.replace(/\b[0-9a-f]{40}\b/g, (h) => h.slice(0, 7))})`,
      };
    }
    if (!t.path) {
      throw new Error('Nothing to open: give a path or a diff.');
    }
    if (t.commit) {
      return { key: `commit:${t.commit}:${t.path}`, target: t, path: t.path, uri: checkpointUri(t.commit, t.path), label: `${t.path} @ ${t.commit.slice(0, 7)}` };
    }
    const file = this.replay.files?.get(t.path);
    if (file) {
      return { key: `replay:${t.path}`, target: t, path: t.path, uri: this.replay.uri(t.path), replay: file, label: t.path };
    }
    if (this.replay.version && !(await this.sameOnDisk(this.replay.version, t.path))) {
      const uri = checkpointUri(this.replay.version, t.path);
      return { key: uri.toString(), target: t, path: t.path, uri, label: t.path };
    }
    return { key: `file:${t.path}`, target: t, path: t.path, uri: toUri(t.path), label: t.path };
  }

  /** A file outside the replayed change: is the one on disk still the replayed version's? */
  private async sameOnDisk(version: string, path: string): Promise<boolean> {
    const then = await this.checkpoints()?.show(version, path);
    const now = await vscode.workspace.fs.readFile(toUri(path)).then((b) => Buffer.from(b).toString('utf8'), () => undefined);
    return !then || then === now;
  }

  private async resolveHighlight(h: SceneHighlight, within?: vscode.Range): Promise<ResolvedHighlight> {
    try {
      const target = await this.resolveTarget(h.anchor.path && !h.target.diff ? { ...h.target, path: h.anchor.path } : h.target);
      if (h.write !== undefined && target.replay) {
        const { lines, error } = this.replay.written(h.write);
        if (error) {
          throw new Error(error);
        }
        return { h, loc: lines && linesAt(target.uri, target.path, lines) };
      }
      const side = h.side ?? (target.replay ? undefined : 'new');
      const loc = await this.anchorIn(h.anchor, side, target, within);
      let other: ResolvedLocation | undefined;
      if (target.diff) {
        const lines: [number, number] = [loc.range.start.line + 1, loc.range.end.line + 1];
        const m = mapRange(target.diff.patch, side ?? 'new', lines);
        const otherSide = side === 'old' ? 'new' : 'old';
        const exists = !(otherSide === 'new' && target.diff.status === 'deleted') && !(otherSide === 'old' && target.diff.status === 'added');
        if (m.range && exists) {
          other = linesAt(otherSide === 'old' ? target.diff.left : target.diff.right, target.path, m.range);
        }
      }
      if (loc.warning) {
        this.log(`${describe(h.anchor, target.path)}: ${loc.warning}`);
      }
      return { h, loc, other };
    } catch (e) {
      const msg = `${describe(h.anchor, h.anchor.path ?? h.target.path ?? '?')}: ${(e as Error).message}`;
      this.log(msg);
      return { h, error: msg };
    }
  }

  private async resolveAnchor(a: Anchor, side: 'old' | 'new' | undefined, t: Target, within?: vscode.Range): Promise<ResolvedLocation> {
    const target = await this.resolveTarget(a.path && !t.diff ? { ...t, path: a.path } : t);
    return this.anchorIn(a, side, target, within);
  }

  private async anchorIn(a: Anchor, side: 'old' | 'new' | undefined, target: ShownTarget, within?: vscode.Range): Promise<ResolvedLocation> {
    const path = a.path ?? target.path;
    if (target.replay) {
      const lines = locate(target.replay, this.replay.applied, a, side, within && [within.start.line + 1, within.end.line + 1]);
      return linesAt(target.uri, target.path, lines);
    }
    side ??= 'new';
    if (target.diff) {
      if (side === 'new' && target.diff.status === 'deleted') {
        throw new Error('the file is deleted in this change: use "side": "old"');
      }
      if (side === 'old' && target.diff.status === 'added') {
        throw new Error('the file is new in this change: it has no "old" side');
      }
      const uri = path === target.path ? (side === 'old' ? target.diff.left : target.diff.right) : sideUri(target.diff.range, side, path);
      return resolveLocation({ ...a, path }, within, uri);
    }
    return resolveLocation({ ...a, path }, within, path === target.path ? target.uri : undefined);
  }

  // ------------------------------------------------------------- showing

  private async open(t: ShownTarget, reveal?: ResolvedLocation): Promise<void> {
    const line = reveal ? reveal.range.start.line : 0;
    const opts: vscode.TextDocumentShowOptions = { preview: true, preserveFocus: true, viewColumn: codeColumn(), selection: new vscode.Range(line, 0, line, 0) };
    try {
      if (t.diff) {
        if (t.diff.status === 'deleted') {
          await vscode.window.showTextDocument(t.diff.left, opts);
        } else {
          // The selection only applies to the new side; an old-side reveal scrolls after.
          const sel = reveal && reveal.uri.toString() === t.diff.right.toString() ? opts : { ...opts, selection: undefined };
          await vscode.commands.executeCommand('vscode.diff', t.diff.left, t.diff.right, t.label, sel);
        }
      } else {
        await vscode.window.showTextDocument(t.uri, { ...opts, preview: t.uri.scheme !== 'file' });
      }
    } catch (e) {
      this.problems.push(`Couldn't open ${t.label}: ${(e as Error).message}`);
    }
  }

  private async scrollTo(loc: ResolvedLocation): Promise<void> {
    const editors = vscode.window.visibleTextEditors.filter((e) => e.document.uri.toString() === loc.uri.toString());
    if (!editors.length) {
      // Not on screen (e.g. a highlight in another file): show it.
      await this.spotlight.reveal(loc);
      return;
    }
    for (const e of editors) {
      const lines = loc.range.end.line - loc.range.start.line;
      const visible = e.visibleRanges[0];
      const fits = visible ? lines < visible.end.line - visible.start.line - 2 : true;
      e.revealRange(loc.range, fits ? vscode.TextEditorRevealType.InCenter : vscode.TextEditorRevealType.AtTop);
    }
  }
}

/** A file on one side of a resolved range: the old commit, or the new one (the working tree when the range ends there). */
export function sideUri(range: ResolvedRange, side: 'old' | 'new', path: string): vscode.Uri {
  return side === 'old' ? checkpointUri(range.from, path) : range.to ? checkpointUri(range.to, path) : toUri(path);
}

/** The area, resolved like a highlight. */
function areaHighlight(a: SceneArea): SceneHighlight {
  return { anchor: a.anchor, side: a.side, note: a.note, color: 'focus', target: a.target };
}

/** A highlight in the same document (and diff side) as the area. */
function sameDoc(area: ResolvedHighlight, h: SceneHighlight): boolean {
  const pathOf = (x: SceneHighlight) => x.anchor.path ?? x.target.path;
  return pathOf(area.h) === pathOf(h) && (area.h.side ?? 'new') === (h.side ?? 'new') && area.h.target.diff === h.target.diff && area.h.target.commit === h.target.commit;
}

function describe(a: Anchor, path: string): string {
  return `${path}${a.symbol ? ` › ${a.symbol}` : a.match ? ` "${a.match.slice(0, 40)}"` : a.lines ? `:${a.lines[0]}-${a.lines[1]}` : ''}`;
}
