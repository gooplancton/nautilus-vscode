/**
 * The replay's editor: read-only documents (`nautilus-replay:`) showing each
 * changed file as it stands at this point of the replay, and the typing
 * animation. The learner's files are never touched.
 */
import * as vscode from 'vscode';
import type { PreparedReplay } from '../core/tools';
import { NormalizedWalkthrough, Write } from '../core/schema';
import { ReplayCheck, ReplayFile, ReplayState, buildReplayFile, checkReplay, linesOnScreen, runWrites, textAt, typing } from '../core/replay';
import { GitCheckpoints } from '../task/checkpoints';

export const REPLAY_SCHEME = 'nautilus-replay';

type Files = ReadonlyMap<string, ReplayFile>;

const FRAME_MS = 33;
const REMOVE_MS = 700;
const MAX_BLOCK_MS = 12_000;
/** Patches returned to the agent, in characters, all files together. */
const MAX_PATCHES = 120_000;

export class ReplayEditor implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.changed.event;
  private readonly caretType = vscode.window.createTextEditorDecorationType({
    after: { contentText: '▍', color: new vscode.ThemeColor('editorCursor.foreground') },
  });
  private readonly typedType = lineType('added');
  private readonly removedType = lineType('removed');

  /** Files by frozen version (loading takes git calls). */
  private cache = new Map<string, Promise<Files>>();
  private current?: { to: string; files: Files };
  private state: ReplayState = { applied: new Map(), results: [] };
  private texts = new Map<string, string>();
  private run = 0;
  private used = 0;
  private wake?: () => void;

  constructor(
    private readonly checkpoints: () => GitCheckpoints | undefined,
    private readonly speed: () => number,
  ) {}

  // ------------------------------------------------------------- the change

  /** Freeze a change and describe it to the agent. */
  async prepare(diff: string): Promise<PreparedReplay> {
    const cp = this.git();
    const range = await cp.resolveRange(diff);
    const to = range.to ?? (await cp.snapshot(`replays/${Date.now()}`));
    const d = await cp.diff(range.from, to);
    if (!d.files.length) {
      throw new Error(`Nothing to replay: no changes in ${diff}.`);
    }
    let left = MAX_PATCHES;
    return {
      replay: { from: range.from, to, label: range.label },
      commits: range.commits.map(({ sha, subject, author }) => ({ sha, subject, author })),
      files: d.files.map(({ path, status, added, removed }) => {
        const patch = d.perFile[path];
        const fits = patch !== undefined && patch.length <= left;
        left -= fits ? patch.length : 0;
        return { path, status, added, removed, patch: fits ? patch : `(not included; read it with: git diff ${range.from} ${to} -- ${JSON.stringify(path)}, from the workspace folder)` };
      }),
    };
  }

  async check(wt: NormalizedWalkthrough): Promise<ReplayCheck> {
    return checkReplay(wt, await this.load(wt.replay!));
  }

  /** Show this replay from now on (undefined: none). */
  async use(replay: { from: string; to: string } | undefined): Promise<void> {
    const token = ++this.used;
    this.cancel();
    this.current = undefined;
    this.state = { applied: new Map(), results: [] };
    this.texts.clear();
    const files = replay && (await this.load(replay));
    if (files && token === this.used) {
      this.current = { to: replay.to, files };
    }
  }

  private load(r: { from: string; to: string }): Promise<Files> {
    const key = `${r.from}..${r.to}`;
    let p = this.cache.get(key);
    if (!p) {
      p = this.readFiles(r.from, r.to);
      this.cache.clear(); // one replay at a time
      this.cache.set(key, p);
      p.catch(() => this.cache.delete(key));
    }
    return p;
  }

  private async readFiles(from: string, to: string): Promise<Files> {
    const cp = this.git();
    const d = await cp.diff(from, to).catch((e) => {
      throw new Error(`The replayed version isn't in this clone (${(e as Error).message.split('\n')[0]}).`);
    });
    const out = new Map<string, ReplayFile>();
    const BATCH = 8;
    for (let i = 0; i < d.files.length; i += BATCH) {
      const batch = d.files.slice(i, i + BATCH).map(async (f) => {
        const [a, b] = await Promise.all([f.status === 'added' ? '' : cp.show(from, f.path), f.status === 'deleted' ? '' : cp.show(to, f.path)]);
        return buildReplayFile(f.path, f.status, a, b, d.perFile[f.path]);
      });
      (await Promise.all(batch)).forEach((f) => out.set(f.path, f));
    }
    return out;
  }

  private git(): GitCheckpoints {
    const cp = this.checkpoints();
    if (!cp) {
      throw new Error('Replays need a git repository in the VS Code workspace.');
    }
    return cp;
  }

  get files(): Files | undefined {
    return this.current?.files;
  }

  /** The replayed (finished) version: a commit. */
  get version(): string | undefined {
    return this.current?.to;
  }

  get applied() {
    return this.state.applied;
  }

  // ---------------------------------------------------------- the documents

  uri(path: string): vscode.Uri {
    return vscode.Uri.from({ scheme: REPLAY_SCHEME, path: `/${this.current!.to.slice(0, 7)}/${path}` });
  }

  /** The replayed file a document shows. */
  fileOf(uri: vscode.Uri): ReplayFile | undefined {
    return uri.scheme === REPLAY_SCHEME && this.current ? this.current.files.get(uri.path.split('/').slice(2).join('/')) : undefined;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const known = this.texts.get(uri.toString());
    const file = this.fileOf(uri);
    return known ?? (file ? textAt(file, this.state.applied) : '');
  }

  /** Bring every open document to the state after `writes`. */
  async setWrites(writes: readonly Write[]): Promise<void> {
    if (!this.current) {
      return;
    }
    const { files } = this.current;
    this.state = runWrites(files, writes);
    this.decorate();
    const { applied } = this.state;
    await Promise.all([...files.values()].map((f) => this.setText(this.uri(f.path), textAt(f, applied))));
  }

  /** What write number `index` put on screen; undefined when it only removed code. */
  written(index: number): { lines?: [number, number]; error?: string } {
    const r = this.state.results[index];
    const file = r && this.current?.files.get(r.path);
    return { lines: file && linesOnScreen(file, this.state.applied, r.adds), error: r?.error };
  }

  /** Update a document, and wait until editors have it (decorations need the new lines). */
  private async setText(uri: vscode.Uri, text: string, timeout = 1000): Promise<void> {
    const key = uri.toString();
    this.texts.set(key, text);
    const doc = vscode.workspace.textDocuments.find((d) => d.uri.toString() === key);
    const wanted = plain(text);
    if (!doc || plain(doc.getText()) === wanted) {
      return;
    }
    await new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(timer);
        sub.dispose();
        resolve();
      };
      const timer = setTimeout(done, timeout);
      const sub = vscode.workspace.onDidChangeTextDocument((e) => {
        if (e.document.uri.toString() === key && plain(e.document.getText()) === wanted) {
          done();
        }
      });
      this.changed.fire(uri);
    });
  }

  // ----------------------------------------------------------------- typing

  /** Start a write; pass the result to `type`. Anything newer (or `cancel`) makes it stale. */
  begin(): number {
    this.cancel();
    return this.run;
  }

  cancel(): void {
    this.run++;
    this.wake?.();
    this.decorate();
  }

  /** Type the last of `writes`. False when it was cancelled half-way. */
  async type(run: number, writes: readonly Write[]): Promise<boolean> {
    const stale = () => run !== this.run;
    if (!this.current || stale()) {
      return false;
    }
    const before = this.state.applied;
    const result = runWrites(this.current.files, writes).results.at(-1)!;
    const file = this.current.files.get(result.path);
    const speed = this.speed();
    if (!file || result.error || speed <= 0) {
      return true; // the caller renders the outcome (or the error)
    }
    const uri = this.uri(file.path);
    const t = typing(file, before, result);
    if (t.removing.length) {
      this.decorate(uri, { removed: t.removing });
      this.follow(uri, t.removing[0][0] - 1);
      await this.sleep(REMOVE_MS);
      if (stale()) {
        return false;
      }
    }
    const rate = Math.max(speed, t.length / (MAX_BLOCK_MS / 1000));
    const start = Date.now();
    for (let n = 0; ; ) {
      const f = t.frame(n);
      await this.setText(uri, f.text, 250);
      if (stale()) {
        return false;
      }
      this.decorate(uri, { typed: f.typed, caret: f.caret });
      this.follow(uri, f.caret.line);
      if (n >= t.length) {
        break;
      }
      await this.sleep(FRAME_MS);
      if (stale()) {
        return false;
      }
      n = Math.min(t.length, Math.floor(((Date.now() - start) / 1000) * rate));
    }
    this.decorate();
    return true;
  }

  private decorate(uri?: vscode.Uri, show: { removed?: [number, number][]; typed?: [number, number][]; caret?: { line: number; character: number } } = {}): void {
    const rows = (list: [number, number][] = []) => list.map(([a, b]) => new vscode.Range(a - 1, 0, b - 1, 0));
    for (const e of vscode.window.visibleTextEditors.filter((x) => x.document.uri.scheme === REPLAY_SCHEME)) {
      const mine = uri && e.document.uri.toString() === uri.toString() ? show : {};
      e.setDecorations(this.removedType, rows(mine.removed));
      e.setDecorations(this.typedType, rows(mine.typed));
      e.setDecorations(this.caretType, mine.caret ? [new vscode.Range(mine.caret.line, mine.caret.character, mine.caret.line, mine.caret.character)] : []);
    }
  }

  private follow(uri: vscode.Uri, line: number): void {
    for (const e of vscode.window.visibleTextEditors.filter((x) => x.document.uri.toString() === uri.toString())) {
      e.revealRange(new vscode.Range(line, 0, line, 0), vscode.TextEditorRevealType.InCenterIfOutsideViewport);
    }
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        this.wake = undefined;
        resolve();
      };
      const timer = setTimeout(done, ms);
      this.wake = done;
    });
  }

  dispose(): void {
    this.cancel();
    this.changed.dispose();
    this.caretType.dispose();
    this.typedType.dispose();
    this.removedType.dispose();
  }
}

/** Documents normalise line endings; ours keep the file's. */
const plain = (s: string) => s.replace(/\r\n?/g, '\n');

function lineType(color: 'added' | 'removed'): vscode.TextEditorDecorationType {
  return vscode.window.createTextEditorDecorationType({ isWholeLine: true, backgroundColor: new vscode.ThemeColor(`nautilus.highlight.${color}`) });
}
