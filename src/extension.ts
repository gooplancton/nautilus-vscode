import MarkdownIt from 'markdown-it';
import * as vscode from 'vscode';
import { McpHost, RunningMcpServer, startMcpServer } from './core/mcpServer';
import {
  Block,
  DiffFocus,
  ExerciseBlock,
  HistoryBlock,
  Location,
  NormalizedWalkthrough,
  QuizBlock,
  WalkthroughValidationError,
  parseWalkthrough,
  serializeWalkthrough,
} from './core/schema';
import { DEFAULT_POLICY, NotifyPolicy } from './core/notify';
import { Session } from './core/session';
import { OpencodeBridge, extractSessionId } from './opencode/bridge';
import { ResolvedLocation, linesAt, resolveLocation, toRelative, toUri, workspaceRoot } from './vscode/anchors';
import { ExerciseTracker } from './vscode/exercise';
import { PanelMessage, WalkthroughPanel } from './vscode/panel';
import { codeColumn } from './vscode/columns';
import { Spotlight } from './vscode/spotlight';
import { EngineStatus } from './tts/kokoro';
import { NarrationPlan, Segment, captionIdentifiers, historySegments, narrationPlan, traceSegments } from './core/speech';
import { LineRevision, mapRange } from './core/linehistory';
import { NarrationFocus, findWords } from './vscode/focus';
import { partsView } from './core/parts';
import { PinView, pinView, shortSha, walkthroughPaths } from './core/pin';
import { ResolvedRange } from './task/checkpoints';
import { runKokoroSetup } from './vscode/kokoroSetup';
import { CHECKPOINT_SCHEME, ChangeDecorations, CheckpointContentProvider, openStepDiff } from './vscode/changes';
import { GitCheckpoints } from './task/checkpoints';
import { CallNode, TaskHost, finalChange } from './core/tools';
import { PLAN_STEP_ID } from './core/task';
import { ChangedFile } from './core/schema';
import { TtsEngine, TtsEnv, createTts, kokoroAvailability, readTtsConfig } from './vscode/tts';

const WALKTHROUGH_GLOB = '**/*.walkthrough.json';

interface LocState {
  label: string;
  note?: string;
  warning?: string;
  error?: string;
  resolved?: ResolvedLocation;
}

class Controller implements vscode.Disposable, McpHost {
  readonly session = new Session();
  private readonly out = vscode.window.createOutputChannel('Nautilus');
  private readonly md = new MarkdownIt({ html: false, linkify: true, breaks: false });
  private readonly spotlight = new Spotlight();
  private readonly exercises = new ExerciseTracker();
  private readonly panel: WalkthroughPanel;
  private readonly status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 50);
  private tts: TtsEngine;
  private mcp?: RunningMcpServer;
  private mcpError?: string;
  private terminal?: vscode.Terminal;
  private disposables: vscode.Disposable[] = [];

  /** Resolved locations of spotlight/highlight blocks of the current step, by block index. */
  private locs = new Map<number, LocState[]>();
  /** Trace blocks of the current step: resolved hops and the hop shown. */
  private traces = new Map<number, { hops: LocState[]; current: number }>();
  private traceTimer?: ReturnType<typeof setInterval>;
  /** Diff blocks of the current step. */
  private diffs = new Map<number, DiffView>();
  /** History blocks of the current step: the revisions and the one shown. */
  private histories = new Map<number, HistoryView>();
  private activation = 0;
  private speaking = false;
  private lastWalkthrough?: NormalizedWalkthrough;
  private files: string[] = [];
  private readonly changeDecorations = new ChangeDecorations();
  private readonly narrationFocus = new NarrationFocus();
  /** The learner switched the spotlight off for this step. */
  private spotlightOff = false;
  /** Resolved `at` of narration lines of the current step, by "block/line". */
  private lineFocus = new Map<string, ResolvedLocation>();
  private checkpoints?: GitCheckpoints;
  private gitReady = false;
  /** The loaded walkthrough's pinned commit vs what is checked out. */
  private pin?: PinView;
  private pinCheck = 0;
  /** Pin banners the learner dismissed (by commit), for this window. */
  private pinDismissed = new Set<string>();
  /** Set while we have the learner on a walkthrough's commit: where to go back to. */
  private pinReturn?: PinReturn;
  private lastSavedJson?: string;
  private saveTimer?: ReturnType<typeof setTimeout>;
  /** Step statuses last seen, to notify on transitions. */
  private seenStatus = new Map<string, string>();
  /** Live "changes so far" for learner-written steps. */
  private liveChanges = new Map<string, ChangedFile[]>();
  private ttsStatus?: EngineStatus;
  private announced = new Set<string>();
  private bridge?: OpencodeBridge;
  /** The next walkthrough change comes from the learner opening a file (restore its opencode link). */
  private pendingUserLoad = false;

  constructor(private readonly ctx: vscode.ExtensionContext) {
    this.tts = createTts(readTtsConfig(), this.ttsEnv());
    this.panel = new WalkthroughPanel(ctx.extensionUri, (m) => void this.onPanelMessage(m).catch((e) => this.showError(e)));
    this.disposables.push(
      this.out,
      this.spotlight,
      this.changeDecorations,
      this.narrationFocus,
      vscode.workspace.registerTextDocumentContentProvider(CHECKPOINT_SCHEME, new CheckpointContentProvider(() => this.checkpoints)),
      vscode.workspace.onDidSaveTextDocument(() => this.refreshLiveChange()),
      this.status,
      vscode.window.registerWebviewViewProvider(WalkthroughPanel.viewId, this.panel, {
        webviewOptions: { retainContextWhenHidden: true },
      }),
      vscode.window.registerWebviewPanelSerializer(WalkthroughPanel.editorViewType, this.panel),
      this.panel,
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('nautilus.tts')) {
          this.recreateTts();
        }
        if (e.affectsConfiguration('nautilus.mcp')) {
          void this.restartMcp();
        }
        if (e.affectsConfiguration('nautilus.opencode.enabled') || e.affectsConfiguration('nautilus.opencode.url')) {
          void this.restartBridge();
        }
      }),
      vscode.window.onDidCloseTerminal((t) => {
        if (t === this.terminal) {
          this.terminal = undefined;
        }
      }),
    );
    this.session.onChange((kind) => {
      if (kind === 'activate') {
        void this.activateStep();
      } else {
        this.render();
      }
      this.scheduleTaskSave();
    });
    void this.initGit();
    this.session.events.onListeningChange(() => this.render());
    this.status.command = 'nautilus.showPlayer';
    this.registerCommands();
    void this.refreshFiles();
    void this.restartMcp();
    void this.restartBridge();
  }

  // ------------------------------------------------------------ McpHost

  async loadFromPath(p: string, origin: 'user' | 'agent' = 'agent'): Promise<NormalizedWalkthrough> {
    const uri = toUri(p);
    let raw: string;
    try {
      raw = Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8');
    } catch {
      throw new WalkthroughValidationError(`Cannot read ${p}`);
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      throw new WalkthroughValidationError(`${p} is not valid JSON: ${(e as Error).message}`);
    }
    const wt = parseWalkthrough(json);
    void this.excludeWalkthroughs();
    this.exercises.reset();
    this.pendingUserLoad = origin === 'user';
    this.session.load(wt, { filePath: toRelative(uri), origin });
    return wt;
  }

  async listWalkthroughs(): Promise<string[]> {
    return this.refreshFiles();
  }

  async save(p?: string, opts: { repin?: boolean } = {}): Promise<string> {
    const wt = this.session.walkthrough;
    if (!wt) {
      throw new WalkthroughValidationError('No walkthrough is loaded.');
    }
    // Learning walkthroughs are pinned to the commit they describe (tasks have their own baseline).
    if (!wt.task && (opts.repin || !wt.commit) && this.gitReady) {
      const head = await this.checkpoints!.head();
      if (head) {
        Object.assign(wt, { commit: head.sha, branch: head.branch });
        if (!head.branch) {
          delete wt.branch;
        }
        void this.refreshPin();
      }
    }
    const target = p ?? this.session.filePath;
    if (!target) {
      throw new WalkthroughValidationError('This walkthrough has no file yet; pass a path such as "walkthroughs/intro.walkthrough.json".');
    }
    const uri = toUri(target);
    await this.excludeWalkthroughs();
    await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(uri, '..'));
    const json = JSON.stringify(serializeWalkthrough(wt), null, 2) + '\n';
    await vscode.workspace.fs.writeFile(uri, Buffer.from(json, 'utf8'));
    this.session.filePath = toRelative(uri);
    void this.refreshFiles();
    return this.session.filePath;
  }

  /** Walkthroughs are never committed: make sure git ignores them in this clone. */
  private async excludeWalkthroughs(): Promise<void> {
    if (!this.gitReady) {
      return;
    }
    try {
      if (await this.checkpoints!.excludeWalkthroughs()) {
        this.log('Added *.walkthrough.json to .git/info/exclude (local to this clone) so walkthroughs are never committed.');
      }
    } catch (e) {
      this.log(`Could not update .git/info/exclude: ${String(e)}`);
    }
  }

  /** Guided tasks need git (per-step checkpoints); undefined otherwise. */
  get task(): TaskHost | undefined {
    const cp = this.checkpoints;
    if (!cp || !this.gitReady) {
      return undefined;
    }
    return {
      checkpoint: (label) => cp.snapshot(`${this.taskRefPrefix()}/${label}`),
      diff: (from) => cp.diff(from),
      diffBetween: (from, to) => cp.diff(from, to),
      saveTask: () => this.saveTask(),
    };
  }

  private async initGit(): Promise<void> {
    const root = workspaceRoot();
    if (!root || root.scheme !== 'file') {
      return;
    }
    this.checkpoints = new GitCheckpoints(root.fsPath);
    this.gitReady = await this.checkpoints.isRepo();
    if (!this.gitReady) {
      this.log('Not a git repository: guided tasks are unavailable (they use git checkpoints for per-step diffs and reverts).');
      return;
    }
    this.pinReturn = this.ctx.workspaceState.get<PinReturn>(PIN_RETURN_KEY);
    // Re-check the pinned commit whenever something (us, a terminal, the Git view) moves HEAD.
    const gitDir = await this.checkpoints.gitDirPath();
    const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(gitDir), 'HEAD'));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => void this.refreshPin(), 300);
    };
    this.disposables.push(
      watcher,
      watcher.onDidChange(later),
      watcher.onDidCreate(later),
      vscode.window.onDidChangeWindowState((w) => w.focused && later()),
    );
    void this.refreshPin();
  }

  private taskRefPrefix(): string {
    const title = this.session.walkthrough?.title ?? 'task';
    return `tasks/${slugify(title)}`;
  }

  /** Save a task walkthrough, choosing walkthroughs/tasks/<slug>.walkthrough.json for a new one. */
  private async saveTask(): Promise<string | undefined> {
    const wt = this.session.walkthrough;
    if (!wt?.task) {
      return undefined;
    }
    let target = this.session.filePath;
    if (!target) {
      const base = `walkthroughs/tasks/${slugify(wt.title)}`;
      target = `${base}.walkthrough.json`;
      for (let n = 2; await exists(toUri(target)); n++) {
        target = `${base}-${n}.walkthrough.json`;
      }
    }
    const saved = await this.save(target);
    this.lastSavedJson = JSON.stringify(serializeWalkthrough(wt));
    return saved;
  }

  /** Task progress is saved as it happens (only when the content changed). */
  private scheduleTaskSave(): void {
    const wt = this.session.walkthrough;
    if (!wt?.task || !this.session.filePath) {
      return;
    }
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      const json = JSON.stringify(serializeWalkthrough(wt));
      if (json !== this.lastSavedJson && wt === this.session.walkthrough) {
        this.lastSavedJson = json;
        void this.save().catch((e) => this.log(`Saving the task failed: ${String(e)}`));
      }
    }, 500);
  }

  /** Recompute "changes so far" for the learner's own step (on save). */
  private refreshLiveChange(): void {
    const st = this.session.currentStep;
    const from = st?.task?.checkpoint;
    if (!this.checkpoints || !st || !from || st.task!.status !== 'your_turn') {
      return;
    }
    void this.checkpoints.diff(from).then((d) => {
      this.liveChanges.set(st.id, d.files);
      if (this.session.currentStep === st) {
        this.changeDecorations.set(d.files);
        this.render();
      }
    });
  }

  /** McpHost: a snippet's line history, for the agent writing a history block. */
  async snippetHistory(at: Location): Promise<unknown> {
    const cp = this.checkpoints;
    if (!cp || !this.gitReady) {
      throw new Error('The workspace is not a git repository.');
    }
    const r = await resolveLocation(at);
    const lines: [number, number] = [r.range.start.line + 1, r.range.end.line + 1];
    const revs = await cp.lineHistory(at.path, lines);
    const msgs = await cp.messages(revs.map((x) => x.sha));
    const clip = (patch: string) => {
      const l = patch.split('\n');
      return l.length > 80 ? [...l.slice(0, 80), `… (${l.length - 80} more lines)`].join('\n') : patch;
    };
    return {
      snippet: { path: at.path, lines, ...(r.warning && { warning: r.warning }) },
      revisions: revs.map((x) => ({
        commit: x.sha,
        date: x.date,
        when: x.when,
        author: x.author,
        message: msgs.get(x.sha) ?? x.subject,
        path: x.path,
        ...(x.oldPath && x.oldPath !== x.path && { renamedFrom: x.oldPath }),
        introduced: !x.oldRange,
        lines: x.range,
        added: x.added,
        removed: x.removed,
        diff: clip(x.patch),
      })),
    };
  }

  /** Call hierarchy via the language server, as a tree of trace-ready locations. */
  async callTree(at: Location, direction: 'outgoing' | 'incoming', depth: number): Promise<CallNode> {
    const r = await resolveLocation(at);
    const doc = await vscode.workspace.openTextDocument(r.uri);
    const line = doc.lineAt(r.range.start.line).text;
    const name = at.symbol?.split('.').pop() ?? /[A-Za-z_$][\w$]*/.exec(at.match ?? '')?.[0];
    const col = name && line.indexOf(name) >= 0 ? line.indexOf(name) : line.search(/\S/);
    const items = await vscode.commands.executeCommand<vscode.CallHierarchyItem[]>(
      'vscode.prepareCallHierarchy',
      r.uri,
      new vscode.Position(r.range.start.line, Math.max(0, col)),
    );
    if (!items?.length) {
      throw new Error(`The language server has no call hierarchy at ${toRelative(r.uri)}:${r.range.start.line + 1} (is a language extension installed for this file type?).`);
    }
    const MAX_CHILDREN = 12;
    const toNode = (item: vscode.CallHierarchyItem): CallNode => ({
      name: item.name,
      detail: item.detail || undefined,
      at: { path: toRelative(item.uri), symbol: item.name, lines: [item.range.start.line + 1, item.range.end.line + 1] },
    });
    const seen = new Set<string>();
    const expand = async (item: vscode.CallHierarchyItem, level: number): Promise<CallNode> => {
      const node = toNode(item);
      const key = `${item.uri.toString()}#${item.range.start.line}`;
      if (level >= depth || seen.has(key)) {
        return node;
      }
      seen.add(key);
      const calls =
        direction === 'outgoing'
          ? ((await vscode.commands.executeCommand<vscode.CallHierarchyOutgoingCall[]>('vscode.provideOutgoingCalls', item)) ?? []).map((c) => c.to)
          : ((await vscode.commands.executeCommand<vscode.CallHierarchyIncomingCall[]>('vscode.provideIncomingCalls', item)) ?? []).map((c) => c.from);
      // Skip library internals: keep calls into the workspace.
      const local = calls.filter((c) => vscode.workspace.getWorkspaceFolder(c.uri) && !/[\\/]node_modules[\\/]/.test(c.uri.fsPath));
      node.calls = await Promise.all(local.slice(0, MAX_CHILDREN).map((c) => expand(c, level + 1)));
      if (local.length > MAX_CHILDREN) {
        node.truncated = true;
      }
      return node;
    };
    return expand(items[0], 0);
  }

  agentCalled(sessionID: string, claim: boolean): void {
    this.bridge?.agentCalled(sessionID, claim);
  }

  extraState(): Record<string, unknown> {
    const pin = this.pin && { pinnedCommit: { state: this.pin.state, summary: this.pin.summary, changedFiles: this.pin.changed, learnerOnPinnedCommit: this.pin.state === 'match' } };
    return { ...this.extraStateBase(), ...pin };
  }

  private extraStateBase(): Record<string, unknown> {
    const b = this.bridge;
    if (!this.gitReady) {
      return { guidedTasks: 'unavailable: the workspace is not a git repository', ...(b ? { opencode: { state: b.state, linkedSession: b.link?.id } } : {}) };
    }
    return b ? { opencode: { state: b.state, linkedSession: b.link?.id, learnerEventsArePushedToYou: !!b.link } } : {};
  }

  editorContext(): unknown {
    const e = vscode.window.activeTextEditor;
    if (!e) {
      return { activeFile: null };
    }
    const sel = e.selection;
    const selected = e.document.getText(sel);
    return {
      activeFile: toRelative(e.document.uri),
      languageId: e.document.languageId,
      visibleLines: e.visibleRanges.map((r) => [r.start.line + 1, r.end.line + 1]),
      selection: sel.isEmpty
        ? { cursorLine: sel.active.line + 1 }
        : { lines: [sel.start.line + 1, sel.end.line + 1], text: selected.length > 4000 ? `${selected.slice(0, 4000)}…` : selected },
      dirty: e.document.isDirty,
    };
  }

  log(message: string): void {
    this.out.appendLine(`[${new Date().toLocaleTimeString()}] ${message}`);
  }

  // ---------------------------------------------------------- MCP server

  private async restartMcp(): Promise<void> {
    await this.mcp?.close();
    this.mcp = undefined;
    this.mcpError = undefined;
    const cfg = vscode.workspace.getConfiguration('nautilus.mcp');
    if (!cfg.get('enabled', true)) {
      this.render();
      return;
    }
    const port = cfg.get('port', 7337);
    try {
      this.mcp = await startMcpServer(this, { port, token: cfg.get<string>('token') || undefined });
      this.log(`MCP server listening on ${this.mcp.url}`);
    } catch (e) {
      const err = e as NodeJS.ErrnoException;
      this.mcpError = err.code === 'EADDRINUSE' ? `port ${port} is already in use` : String(err.message ?? err);
      this.log(`MCP server failed to start: ${this.mcpError}`);
      const pick = await vscode.window.showWarningMessage(
        `Nautilus MCP server could not start (${this.mcpError}). Another VS Code window may be using it. Set a different "nautilus.mcp.port" for this workspace.`,
        'Open Settings',
      );
      if (pick) {
        void vscode.commands.executeCommand('workbench.action.openWorkspaceSettings', 'nautilus.mcp.port');
      }
    }
    this.render();
  }

  // --------------------------------------------------------- step runtime

  private async activateStep(): Promise<void> {
    const token = ++this.activation;
    this.tts.stop();
    this.speaking = false;
    this.showCaption(undefined);
    this.spotlight.clear();
    this.locs.clear();
    this.lineFocus.clear();
    this.narrationFocus.clear();
    if (this.spotlightOff) {
      // Back on for every new step.
      this.spotlightOff = false;
      this.spotlight.setEnabled(true);
      this.narrationFocus.setEnabled(true);
    }
    this.traces.clear();
    this.diffs.clear();
    this.histories.clear();
    clearInterval(this.traceTimer);

    const wt = this.session.walkthrough;
    void vscode.commands.executeCommand('setContext', 'nautilus.active', !!wt);
    const wtChanged = wt !== this.lastWalkthrough;
    if (wtChanged) {
      this.lastWalkthrough = wt;
      if (wt) {
        this.panel.reveal();
        void this.maybeOfferKokoro();
      }
      this.pin = undefined;
      void this.refreshPin();
      // A link belongs to a walkthrough. Agent loads re-link right after (the
      // calling session claims it); learner loads restore the remembered link.
      const stored = wt && this.pendingUserLoad && this.session.filePath ? this.storedLink(this.session.filePath) : undefined;
      void this.bridge?.setLink(stored, { announce: !!stored });
    }
    this.pendingUserLoad = false;
    const step = this.session.currentStep;
    if (!wt || !step) {
      this.render();
      return;
    }

    let reveal: ResolvedLocation | undefined;
    for (const [i, block] of step.blocks.entries()) {
      if (block.type === 'spotlight') {
        const targets = Array.isArray(block.at) ? block.at : [block.at];
        const states = await Promise.all(targets.map((t, ti) => this.resolve(t, ti === 0 ? block.note : undefined)));
        const ok = states.flatMap((s) => (s.resolved ? [s.resolved] : []));
        this.spotlight.spotlight(ok, block.dim ?? 0.3, block.note);
        reveal ??= ok[0];
        this.locs.set(i, states);
      } else if (block.type === 'highlight') {
        const states = await Promise.all(block.targets.map((t) => this.resolve(t.at, t.note)));
        this.spotlight.highlight(states.flatMap((s) => (s.resolved ? [{ loc: s.resolved, note: s.note }] : [])), block.dim);
        if (block.reveal !== false) {
          reveal ??= states.find((s) => s.resolved)?.resolved;
        }
        this.locs.set(i, states);
      } else if (block.type === 'exercise') {
        await this.exercises.snapshot(`${step.id}/${i}`, block.files);
      } else if (block.type === 'trace') {
        const hops = await Promise.all(block.hops.map((hp, n) => this.resolve(hp.at, hp.show ? undefined : `hop ${n + 1}`)));
        this.traces.set(i, { hops, current: 0 });
        if (!reveal && hops[0]?.resolved) {
          this.spotlight.spotlight([hops[0].resolved], 0.3, `1/${hops.length}`);
          reveal = hops[0].resolved;
        }
      } else if (block.type === 'diff') {
        // Opening the diff editor is the "spotlight" of a diff step (unless something else is spotlighted).
        const openIt = block.open !== false && !reveal && !this.diffOpened();
        await this.loadDiff(i, block, openIt);
      } else if (block.type === 'history') {
        await this.loadHistory(i, block);
        if (!reveal && !this.diffOpened() && this.histories.get(i)?.revisions.length) {
          await this.showHop(i, 0);
          this.histories.get(i)!.opened = true;
        }
      }
      if (token !== this.activation) {
        return; // user moved on meanwhile
      }
    }
    await this.resolveLineFocus(step, token);
    if (token !== this.activation) {
      return;
    }

    // Guided task step: highlight its change in the editor, and show it if nothing else is spotlighted.
    const change = step.task?.change;
    const live = ['awaiting_review', 'your_turn', 'agent_reviewing'].includes(step.task?.status ?? '');
    this.changeDecorations.set(live ? change?.files : undefined);
    if (step.task?.status === 'your_turn') {
      this.refreshLiveChange();
    }
    // Nothing spotlighted by the agent: the change itself is the spotlight.
    if (live && change && !step.blocks.some((b) => b.type === 'spotlight' || (b.type === 'highlight' && b.dim !== undefined))) {
      const targets: ResolvedLocation[] = [];
      for (const f of change.files) {
        if (f.status === 'deleted') {
          continue;
        }
        for (const [a, b] of f.addedRanges ?? []) {
          targets.push({ location: { path: f.path, lines: [a, b] }, uri: toUri(f.path), range: new vscode.Range(a - 1, 0, b - 1, Number.MAX_SAFE_INTEGER), resolvedBy: 'lines' });
        }
      }
      if (targets.length) {
        this.spotlight.spotlight(targets, 0.3);
      }
    }
    if (!reveal && live && change) {
      const first = this.changeDecorations.first(change.files);
      if (first) {
        try {
          reveal = await resolveLocation({ path: first.path, lines: [first.line, first.line] });
        } catch {
          // file gone
        }
      }
    }
    if (reveal) {
      await this.spotlight.reveal(reveal);
    }
    if (token !== this.activation) {
      return;
    }
    this.render();
    if (vscode.workspace.getConfiguration('nautilus.tts').get('autoplay', true)) {
      void this.speak();
    }
    this.prefetchNarration(wtChanged);
  }

  /** Spoken text of a step's narration blocks. */
  /** Narration plans per narrate block (cached per block object). */
  private plans = new WeakMap<object, NarrationPlan>();

  private planOf(b: Block & { type: 'narrate' }): NarrationPlan {
    let p = this.plans.get(b);
    if (!p) {
      p = narrationPlan(b);
      this.plans.set(b, p);
    }
    return p;
  }

  /** Every sentence of a step's narration, with where it is displayed. */
  /**
   * Narration segments of a step. Traces are hop by hop: by default only the
   * current hop is narrated (the learner advances with Next hop); `allHops`
   * (Play all, prefetch, or a trace with autoplay) narrates every hop.
   */
  private narrationOf(step: { blocks: Block[] }, sel: number | { block?: number; hop?: number; allHops?: boolean } = {}) {
    const { block: only, hop, allHops } = typeof sel === 'number' ? { block: sel, hop: undefined, allHops: false } : sel;
    return step.blocks.flatMap((b, block) => {
      if (only !== undefined && block !== only) {
        return [];
      }
      if (b.type === 'narrate') {
        return hop === undefined ? this.planOf(b).segments.map((seg, local) => ({ ...seg, block, local, hop: undefined as number | undefined })) : [];
      }
      if (b.type === 'trace' || b.type === 'history') {
        const segs = this.hopSegments(block, b).map((seg, local) => ({ ...seg, block, local, hop: local as number | undefined }));
        if (hop !== undefined) {
          return segs.filter((x) => x.hop === hop);
        }
        return allHops || b.autoplay ? segs : segs.filter((x) => x.hop === (this.tour(block)?.current ?? 0));
      }
      return [];
    });
  }

  /**
   * Synthesize upcoming narration in the background (engines that render to
   * audio files, i.e. Kokoro) so moving forward plays instantly.
   */
  private prefetchNarration(wholeWalkthrough: boolean): void {
    const tts = this.tts;
    const mode = vscode.workspace.getConfiguration('nautilus.tts').get<'all' | 'next' | 'off'>('prefetch', 'all');
    const wt = this.session.walkthrough;
    const step = this.session.currentStep;
    if (!tts.prefetch || mode === 'off' || !wt || !step) {
      return;
    }
    const upcoming: typeof wt.steps = [];
    // Next step on the path the learner is on, plus the side trips offered here.
    try {
      upcoming.push(wt.steps[this.session.resolveTarget('next')]);
    } catch {
      // at the end
    }
    upcoming.push(...wt.steps.filter((x) => x.detour && x.detour.from === step.id && x.id === this.session.detour(x.detour.id)?.stepIds[0]));
    if (mode === 'all' && wholeWalkthrough) {
      upcoming.push(...wt.steps);
    }
    for (const st of upcoming) {
      const sentences = st ? this.narrationOf(st, { allHops: true }).map((x) => x.speech) : [];
      if (sentences.length) {
        tts.prefetch(sentences);
      }
    }
  }

  private ttsEnv(): TtsEnv {
    return {
      storageDir: this.ctx.globalStorageUri.fsPath,
      log: (m) => this.log(m),
      onStatus: (st) => {
        this.ttsStatus = st;
        this.render();
      },
    };
  }

  private recreateTts(): void {
    const old = this.tts;
    old.stop();
    void old.dispose?.();
    this.ttsStatus = undefined;
    this.tts = createTts(readTtsConfig(), this.ttsEnv());
    this.log(`Narration engine: ${this.tts.name}`);
    this.render();
  }

  /** On a capable Mac without Kokoro, offer the setup once. */
  private async maybeOfferKokoro(): Promise<void> {
    const cfg = readTtsConfig();
    if (cfg.engine !== 'auto' || this.ctx.globalState.get('nautilus.kokoroOffered')) {
      return;
    }
    if (kokoroAvailability(cfg, this.ctx.globalStorageUri.fsPath) !== 'not-installed') {
      return;
    }
    await this.ctx.globalState.update('nautilus.kokoroOffered', true);
    const pick = await vscode.window.showInformationMessage(
      'Nautilus can narrate with Kokoro, a natural-sounding voice model that runs locally on your Mac (via mlx-audio). Set it up now? It downloads a few hundred MB.',
      'Set Up Kokoro',
      'Not now',
    );
    if (pick === 'Set Up Kokoro') {
      await vscode.commands.executeCommand('nautilus.setupKokoro');
    }
  }

  private async resolve(loc: Parameters<typeof resolveLocation>[0], note?: string): Promise<LocState> {
    const base = describeLoc(loc);
    try {
      const r = await resolveLocation(loc);
      const label = `${loc.path}:${r.range.start.line + 1}${r.range.end.line > r.range.start.line ? `-${r.range.end.line + 1}` : ''}`;
      if (r.warning) {
        this.log(`${base}: ${r.warning}`);
      }
      return { label, note, warning: r.warning, resolved: r };
    } catch (e) {
      this.log(`${base}: ${(e as Error).message}`);
      return { label: base, note, error: (e as Error).message };
    }
  }

  private async speak(sel?: number | { block?: number; hop?: number; allHops?: boolean }): Promise<void> {
    const step = this.session.currentStep;
    if (!step) {
      return;
    }
    const segs = this.narrationOf(step, sel);
    if (!segs.length) {
      return;
    }
    const token = this.activation;
    this.speaking = true;
    this.render();
    const captions = vscode.workspace.getConfiguration('nautilus.subtitles').get('enabled', true) && this.tts.name !== 'off';
    try {
      await this.tts.speak(
        segs.map((x) => x.speech),
        {
          onSegment: (i) => {
            const seg = segs[i];
            if (token !== this.activation || !seg) {
              return;
            }
            if (seg.hop !== undefined) {
              void this.showHop(seg.block, seg.hop).then(() => this.followCode(seg));
            } else {
              void this.followCode(seg);
            }
            if (captions) {
              this.showCaption(seg);
            }
          },
        },
      );
    } finally {
      if (token === this.activation) {
        this.speaking = false;
        this.showCaption(undefined);
        this.narrationFocus.clear();
        this.render();
      }
    }
  }

  /** The sentence being spoken, highlighted in the panel (or shown under it when the narration isn't displayed as sentences). */
  private showCaption(seg?: { caption: string; block: number; local: number; nodes?: string[] }): void {
    this.panel.post({
      kind: 'caption',
      caption: seg ? { block: seg.block, seg: seg.local, nodes: seg.nodes, html: this.md.renderInline(seg.caption) } : null,
    });
  }

  /** The step's main spotlighted code (first spotlight target, else first highlight target). */
  private primarySpot(): ResolvedLocation | undefined {
    for (const key of [...this.locs.keys()].sort((a, b) => a - b)) {
      const hit = this.locs.get(key)?.find((x) => x.resolved)?.resolved;
      if (hit) {
        return hit;
      }
    }
    return this.diffSpots()[0]?.focus.loc;
  }

  /** Resolve the `at` of the step's narration lines up front (no lag when a line starts). */
  private async resolveLineFocus(step: { blocks: Block[] }, token: number): Promise<void> {
    const primary = this.primarySpot();
    for (const [block, b] of step.blocks.entries()) {
      if (b.type !== 'narrate') {
        continue;
      }
      const diff = this.diffSpots()[0];
      for (const [line, seg] of this.planOf(b).segments.entries()) {
        const f = seg.focus;
        const path = f?.path ?? primary?.location.path;
        if (!f || !path) {
          continue;
        }
        try {
          if (diff && (f.side || primary === diff.focus.loc)) {
            // A diff step: the line points into one side of the diff.
            const side = f.side ?? diff.focus.side;
            const p = f.path ?? diff.focus.path;
            const same = p === diff.focus.path;
            const within = same ? (side === diff.focus.side ? diff.focus.loc.range : diff.focus.other?.range) : undefined;
            this.lineFocus.set(`${block}/${line}`, await resolveLocation({ ...f, path: p }, within, sideUri(diff.range, side, p)));
            continue;
          }
          const within = primary && (!f.path || f.path === primary.location.path) ? primary.range : undefined;
          this.lineFocus.set(`${block}/${line}`, await resolveLocation({ ...f, path }, within));
        } catch (e) {
          this.log(`Narration focus "${f.match ?? f.symbol ?? f.lines}" not found: ${(e as Error).message}`);
        }
        if (token !== this.activation) {
          return;
        }
      }
    }
  }

  /** The reading cursor: highlight what the current line talks about, inside the spotlight. */
  private async followCode(seg: Segment & { block: number; local: number; hop?: number }): Promise<void> {
    const mode = vscode.workspace.getConfiguration('nautilus.narration').get<'auto' | 'authored' | 'off'>('followCode', 'auto');
    if (mode === 'off') {
      return;
    }
    const authored = seg.hop === undefined ? this.lineFocus.get(`${seg.block}/${seg.local}`) : undefined;
    if (authored) {
      this.narrationFocus.show(authored.uri, [authored.range], 'lines');
      return;
    }
    const groups = mode === 'auto' ? captionIdentifiers(seg.caption) : [];
    if (!groups.length) {
      this.narrationFocus.clear();
      return;
    }
    // Look inside the current trace hop, or the step's spotlights / highlights.
    const scopes =
      seg.hop !== undefined
        ? [this.traces.get(seg.block)?.hops[seg.hop]?.resolved ?? this.revisionSpot(seg.block, seg.hop)]
        : [...[...this.locs.values()].flat().map((x) => x.resolved), ...this.diffSpots().map((x) => x.focus.loc)];
    for (const scope of scopes) {
      if (!scope) {
        continue;
      }
      const doc = await vscode.workspace.openTextDocument(scope.uri);
      const words = findWords(doc, scope.range, groups);
      if (words.length) {
        this.narrationFocus.show(scope.uri, words, 'words');
        return;
      }
    }
    this.narrationFocus.clear();
  }

  /** Move a trace's spotlight to hop `hop` (a history block: show revision `hop`). */
  private async showHop(block: number, hop: number): Promise<void> {
    if (this.histories.has(block)) {
      return this.showRevision(block, hop);
    }
    const t = this.traces.get(block);
    const loc = t?.hops[hop]?.resolved;
    if (!t || !loc) {
      return;
    }
    t.current = hop;
    this.spotlight.clear();
    this.changeDecorations.set(undefined);
    this.spotlight.spotlight([loc], 0.3, `${hop + 1}/${t.hops.length}${t.hops[hop].note ? ` · ${t.hops[hop].note}` : ''}`);
    await this.spotlight.reveal(loc);
    this.panel.post({ kind: 'traceHop', block, hop });
  }

  /** Without a voice, step through the hops on a timer. */
  private animateTrace(block: number): void {
    clearInterval(this.traceTimer);
    const t = this.tour(block);
    if (!t) {
      return;
    }
    if (this.tts.name !== 'off') {
      void this.speak({ block, allHops: true });
      return;
    }
    let hop = 0;
    void this.showHop(block, hop);
    this.traceTimer = setInterval(() => {
      if (++hop >= t.count) {
        clearInterval(this.traceTimer);
        return;
      }
      void this.showHop(block, hop);
    }, 2500);
  }

  /** Go to a trace hop on the learner's request: spotlight it and narrate just that hop. */
  private async goHop(block: number, hop: number): Promise<void> {
    const t = this.tour(block);
    if (!t) {
      return;
    }
    const target = Math.max(0, Math.min(t.count - 1, hop));
    clearInterval(this.traceTimer);
    this.tts.stop();
    await this.showHop(block, target);
    this.render();
    if (vscode.workspace.getConfiguration('nautilus.tts').get('autoplay', true)) {
      void this.speak({ block, hop: target });
    }
  }

  /** The step's hop-by-hop trace (if any): Next/Back move through its hops before leaving the step. */
  private manualTrace(): { block: number; current: number; count: number } | undefined {
    const step = this.session.currentStep;
    for (const block of [...new Set([...this.traces.keys(), ...this.histories.keys()])].sort((a, b) => a - b)) {
      const b = step?.blocks[block];
      const t = this.tour(block);
      if ((b?.type === 'trace' || b?.type === 'history') && !b.autoplay && t && t.count > 1) {
        return { block, ...t };
      }
    }
    return undefined;
  }

  /** Position in a trace's hops or a history's revisions. */
  private tour(block: number): { current: number; count: number } | undefined {
    const t = this.traces.get(block);
    if (t) {
      return { current: t.current, count: t.hops.length };
    }
    const h = this.histories.get(block);
    return h?.revisions.length ? { current: h.current, count: h.revisions.length } : undefined;
  }

  /** Narration of a trace (per hop) or a history (per revision). */
  private hopSegments(block: number, b: Block & { type: 'trace' | 'history' }): Segment[] {
    if (b.type === 'trace') {
      return traceSegments(b.hops);
    }
    return historySegments(this.histories.get(block)?.revisions ?? []);
  }

  // ------------------------------------------------------------- history

  /** Resolve a history block: the snippet today, its line history, and the revisions to show. */
  private async loadHistory(block: number, b: HistoryBlock): Promise<void> {
    const cp = this.checkpoints;
    const view: HistoryView = { revisions: [], current: 0 };
    this.histories.set(block, view);
    if (!cp || !this.gitReady) {
      view.error = 'The workspace is not a git repository.';
      return;
    }
    const snippet = await this.resolve(b.at);
    view.snippet = snippet;
    const today = snippet.resolved;
    if (!today) {
      view.error = snippet.error;
      return;
    }
    const lines: [number, number] = [today.range.start.line + 1, today.range.end.line + 1];
    let revs: LineRevision[];
    try {
      revs = await cp.lineHistory(b.at.path, lines);
    } catch (e) {
      view.error = `No history for ${b.at.path}:${lines[0]}-${lines[1]}: ${(e as Error).message.split('\n')[0]}`;
      return;
    }
    const fromRev = (rev: LineRevision, authored?: { say?: string; show?: string }): RevisionView => ({
      ...authored,
      sha: rev.sha,
      rev,
      subject: rev.subject,
      author: rev.author,
      when: rev.when,
      caption: `\`${shortSha(rev.sha)}\` ${rev.subject}`,
      speech: `${rev.subject.replace(/[`*_]/g, '')}. ${rev.author}, ${rev.when}.`,
    });
    if (!b.revisions) {
      view.revisions = revs.map((r) => fromRev(r));
      if (!revs.length) {
        view.error = 'git found no commits that changed these lines (are they committed?).';
      }
      return;
    }
    view.revisions = await Promise.all(
      b.revisions.map(async (r): Promise<RevisionView> => {
        if (!r.commit) {
          return { ...r, today, caption: 'Today', speech: 'And this is the code today.', subject: 'Today' };
        }
        const sha = await cp.resolveCommit(r.commit);
        if (!sha) {
          return { ...r, caption: `\`${r.commit.slice(0, 7)}\``, speech: 'This commit is missing from your clone.', subject: r.commit.slice(0, 7), error: `Commit ${r.commit.slice(0, 7)} isn't in your clone (try git fetch).` };
        }
        const rev = revs.find((x) => x.sha === sha);
        if (rev) {
          return fromRev(rev, r);
        }
        // Not in the line history: show the whole commit's change to the file.
        const info = (await cp.resolveRange(sha).catch(() => undefined))?.commits[0];
        const parent = await cp.resolveCommit(`${sha}^`);
        return {
          ...r,
          sha,
          parent,
          subject: info?.subject ?? shortSha(sha),
          author: info?.author,
          when: info?.when,
          caption: `\`${shortSha(sha)}\` ${info?.subject ?? ''}`,
          speech: info?.subject || 'A commit that changed this file.',
          warning: "git log -L doesn't list this commit for these lines; showing its whole change to the file.",
        };
      }),
    );
  }

  /** Where the snippet is in revision `hop` (its new side), for the reading cursor. */
  private revisionSpot(block: number, hop: number): ResolvedLocation | undefined {
    const h = this.histories.get(block);
    const r = h?.revisions[hop];
    if (!r) {
      return undefined;
    }
    if (r.today) {
      return r.today;
    }
    return r.rev && r.sha ? linesAt(checkpointUriOf(r.sha, r.rev.path), r.rev.path, r.rev.range) : undefined;
  }

  /** Show one revision: the commit's diff of the snippet, everything else dimmed. */
  private async showRevision(block: number, hop: number): Promise<void> {
    const h = this.histories.get(block);
    const r = h?.revisions[hop];
    const path = h?.snippet?.resolved?.location.path;
    if (!h || !r || !path) {
      return;
    }
    h.current = hop;
    this.spotlight.clear();
    this.changeDecorations.set(undefined);
    const note = `${hop + 1}/${h.revisions.length}${r.sha ? ` · ${shortSha(r.sha)}` : ' · today'}`;
    this.panel.post({ kind: 'traceHop', block, hop });
    if (r.today) {
      this.spotlight.spotlight([r.today], 0.3, note);
      await this.spotlight.reveal(r.today);
      return;
    }
    if (!r.sha) {
      return;
    }
    const filePath = r.rev?.path ?? path;
    const right = checkpointUriOf(r.sha, filePath);
    const parent = r.rev ? r.rev.parent : r.parent;
    const oldPath = r.rev ? r.rev.oldPath : filePath;
    const spots: ResolvedLocation[] = [];
    if (r.rev) {
      spots.push(linesAt(right, filePath, r.rev.range));
      if (parent && oldPath && r.rev.oldRange) {
        spots.push(linesAt(checkpointUriOf(parent, oldPath), oldPath, r.rev.oldRange));
      }
      this.spotlight.spotlight(spots, 0.3, note);
    }
    const line = r.rev ? r.rev.range[0] - 1 : 0;
    const opts = { preview: true, preserveFocus: true, viewColumn: codeColumn(), selection: new vscode.Range(line, 0, line, 0) };
    const title = `${filePath.split('/').pop()} @ ${shortSha(r.sha)}${r.subject ? `: ${r.subject}` : ''}`;
    if (parent && oldPath) {
      await vscode.commands.executeCommand('vscode.diff', checkpointUriOf(parent, oldPath), right, title, opts);
    } else {
      // The commit created the file: just show it.
      await vscode.window.showTextDocument(right, opts);
    }
    centerOn(right, opts.selection);
  }

  // ---------------------------------------------------------- diff focus

  /** A diff or history block already opened the diff editor in this step. */
  private diffOpened(): boolean {
    return [...this.diffs.values()].some((d) => d.opened) || [...this.histories.values()].some((h) => h.opened);
  }

  /** Resolved focuses of the step's diff blocks (first block first). */
  private diffSpots(): { range: ResolvedRange; focus: FocusView & { loc: ResolvedLocation } }[] {
    return [...this.diffs.keys()]
      .sort((a, b) => a - b)
      .flatMap((k) => {
        const d = this.diffs.get(k)!;
        return (d.focus ?? []).flatMap((f) => (f.loc && d.range ? [{ range: d.range, focus: f as FocusView & { loc: ResolvedLocation } }] : []));
      });
  }

  /** Resolve a diff focus on its side, and find the matching lines on the other side. */
  private async resolveDiffFocus(range: ResolvedRange, d: { files: ChangedFile[]; perFile: Record<string, string> }, f: DiffFocus): Promise<FocusView> {
    const side = f.side ?? 'new';
    const status = d.files.find((x) => x.path === f.path)?.status;
    const label = `${f.path}${side === 'old' ? ' (before)' : ''}`;
    try {
      if (side === 'new' && status === 'deleted') {
        throw new Error('the file is deleted in this change: point at it with "side": "old"');
      }
      if (side === 'old' && status === 'added') {
        throw new Error('the file is new in this change: it has no "old" side');
      }
      const loc = await resolveLocation(f, undefined, sideUri(range, side, f.path));
      const lines: [number, number] = [loc.range.start.line + 1, loc.range.end.line + 1];
      const m = mapRange(d.perFile[f.path], side, lines);
      const other = side === 'old' ? 'new' : 'old';
      const otherExists = !(other === 'new' && status === 'deleted') && !(other === 'old' && status === 'added');
      return {
        path: f.path,
        side,
        note: f.note,
        status,
        loc,
        other: m.range && otherExists ? linesAt(sideUri(range, other, f.path), f.path, m.range) : undefined,
        line: side === 'new' ? lines[0] : m.line,
        oldLine: side === 'old' ? lines[0] : m.line,
        label: `${f.path}:${lines[0]}${lines[1] > lines[0] ? `-${lines[1]}` : ''}${side === 'old' ? ' (before)' : ''}`,
        warning: loc.warning,
      };
    } catch (e) {
      this.log(`Diff focus ${label}: ${(e as Error).message}`);
      return { path: f.path, side, note: f.note, status, label, line: 1, oldLine: 1, error: (e as Error).message };
    }
  }

  /** Open a diff focus: its file's diff, scrolled to it. */
  private async openFocus(range: ResolvedRange, f: FocusView): Promise<void> {
    await this.openRangeDiff(range, f.path, f.status, f.status === 'deleted' ? f.oldLine : f.line);
  }

  /** Spotlight + reading cursor off/on for the current step (to look around the surrounding code). */
  // ------------------------------------------------------ pinned commit

  /** Compare the walkthrough's commit with HEAD (and forget a stale "return to"). */
  private async refreshPin(): Promise<void> {
    const token = ++this.pinCheck;
    const cp = this.checkpoints;
    const wt = this.session.walkthrough;
    let pin: PinView | undefined;
    if (cp && this.gitReady) {
      const head = await cp.head().catch(() => undefined);
      if (this.pinReturn && head?.branch) {
        // The learner went back to a branch themselves.
        await this.setPinReturn(undefined);
      }
      if (wt?.commit && !wt.task) {
        const sha = await cp.resolveCommit(wt.commit);
        const compare = sha && head ? await cp.compareWith(sha, walkthroughPaths(wt)).catch(() => undefined) : undefined;
        pin = pinView({ commit: sha ?? wt.commit, branch: wt.branch, head, compare });
      }
    }
    if (token !== this.pinCheck) {
      return;
    }
    const before = this.pin && `${this.pin.state}/${this.pin.headShort}/${this.pin.changed.length}`;
    this.pin = pin;
    if (pin && before !== `${pin.state}/${pin.headShort}/${pin.changed.length}`) {
      this.log(`Pinned commit: ${pin.summary}`);
    }
    this.render();
  }

  private async setPinReturn(r: PinReturn | undefined): Promise<void> {
    this.pinReturn = r;
    await this.ctx.workspaceState.update(PIN_RETURN_KEY, r);
  }

  /** Detached checkout of the walkthrough's commit, stashing local changes if needed. */
  private async checkoutPin(): Promise<void> {
    const cp = this.checkpoints;
    const wt = this.session.walkthrough;
    if (!cp || !this.gitReady || !wt?.commit) {
      throw new Error('This walkthrough has no commit to check out.');
    }
    const sha = await cp.resolveCommit(wt.commit);
    if (!sha) {
      throw new Error(`Commit ${shortSha(wt.commit)} isn't in this clone. Fetch it first (git fetch), or ask your agent to re-pin the walkthrough.`);
    }
    const head = await cp.head();
    if (!head) {
      throw new Error('The repository has no commits.');
    }
    if (head.sha === sha) {
      return;
    }
    let stash: string | undefined;
    if (await cp.isDirty()) {
      const label = head.branch ?? shortSha(head.sha);
      const choice = await vscode.window.showWarningMessage(
        `You have uncommitted changes on ${label}.`,
        { modal: true, detail: `Nautilus can stash them, check out ${shortSha(sha)}, and put them back when you return to ${label}.` },
        'Stash and check out',
      );
      if (!choice) {
        return;
      }
      stash = `nautilus: before ${shortSha(sha)} (${wt.title})`;
      await cp.stash(stash);
    }
    try {
      await cp.checkout({ sha });
    } catch (e) {
      if (stash) {
        await cp.popStash(stash).catch(() => undefined);
      }
      throw e;
    }
    // Keep the original place if we were already on a walkthrough commit.
    const prev = this.pinReturn;
    await this.setPinReturn(prev ? { ...prev, stash: prev.stash ?? stash } : { branch: head.branch, sha: head.sha, stash });
    this.log(`Checked out ${shortSha(sha)} (detached) for "${wt.title}".`);
    await this.refreshPin();
    if (this.session.currentStep) {
      void this.activateStep(); // re-resolve the anchors against this version
    }
  }

  /** Back to where the learner was before checkoutPin, restoring stashed changes. */
  private async returnFromPin(): Promise<void> {
    const cp = this.checkpoints;
    const r = this.pinReturn;
    if (!cp || !r) {
      return;
    }
    await cp.checkout(r.branch ? { branch: r.branch } : { sha: r.sha });
    await this.setPinReturn(undefined);
    const back = r.branch ?? shortSha(r.sha);
    if (r.stash) {
      try {
        if (!(await cp.popStash(r.stash))) {
          void vscode.window.showWarningMessage(`Back on ${back}, but the stash "${r.stash}" is gone; check git stash list.`);
        }
      } catch (e) {
        void vscode.window.showWarningMessage(`Back on ${back}, but restoring your stashed changes failed (they are still in git stash list): ${String(e)}`);
      }
    }
    this.log(`Returned to ${back}.`);
    await this.refreshPin();
    if (this.session.currentStep) {
      void this.activateStep();
    }
  }

  private toggleSpotlight(): void {
    this.spotlightOff = !this.spotlightOff;
    this.spotlight.setEnabled(!this.spotlightOff);
    this.narrationFocus.setEnabled(!this.spotlightOff);
    this.render();
  }

  /** Resolve a diff block (git range → files, previews), and open the first file. */
  private async loadDiff(block: number, b: Block & { type: 'diff' }, open: boolean): Promise<void> {
    const cp = this.checkpoints;
    if (!cp || !this.gitReady) {
      this.diffs.set(block, { error: 'The workspace is not a git repository.' });
      return;
    }
    try {
      const range = await cp.resolveRange(b.range);
      const foci = b.focus ? (Array.isArray(b.focus) ? b.focus : [b.focus]) : [];
      // Focused files are part of the diff even when `files` leaves them out.
      const files = b.files && [...new Set([...b.files, ...foci.map((f) => f.path)])];
      const d = await cp.diff(range.from, range.to, files);
      const focus = await Promise.all(foci.map((f) => this.resolveDiffFocus(range, d, f)));
      const view: DiffView = { range, files: d.files, perFile: d.perFile, focus };
      this.diffs.set(block, view);
      const lit = focus.filter((f) => f.loc);
      if (lit.length) {
        this.spotlight.spotlight(lit.flatMap((f) => [f.loc!, ...(f.other ? [f.other] : [])]), 0.3, lit[0].note);
        for (const f of lit.slice(1).filter((x) => x.note)) {
          this.spotlight.highlight([{ loc: f.loc!, note: f.note }]);
        }
      }
      const first = d.files.find((f) => f.status !== 'deleted') ?? d.files[0];
      if (open && (focus[0] || first)) {
        view.opened = true;
        if (focus[0]) {
          await this.openFocus(range, focus[0]);
        } else {
          await this.openRangeDiff(range, first.path, first.status);
        }
      }
    } catch (e) {
      this.diffs.set(block, { error: (e as Error).message });
    }
  }

  /** `line` (1-based): scroll there (new side; old side for a deleted file). */
  private async openRangeDiff(range: ResolvedRange, path: string, status?: string, line?: number): Promise<void> {
    const left = sideUri(range, 'old', path);
    const right = sideUri(range, 'new', path);
    const at = line ? new vscode.Range(line - 1, 0, line - 1, 0) : undefined;
    const opts = { preview: true, preserveFocus: true, viewColumn: codeColumn(), ...(at && { selection: at }) };
    if (status === 'deleted') {
      await vscode.window.showTextDocument(left, opts);
      return;
    }
    await vscode.commands.executeCommand('vscode.diff', left, right, `${path} (${range.label})`, opts);
    if (at) {
      centerOn(right, at);
    }
  }

  private stopSpeaking(): void {
    this.tts.stop();
    this.speaking = false;
    this.showCaption(undefined);
    this.narrationFocus.clear();
    this.render();
  }

  // ---------------------------------------------------------------- view

  private render(): void {
    const s = this.session;
    const wt = s.walkthrough;
    const step = s.currentStep;
    this.updateStatus();
    this.announceNotices();
    this.announceTaskTransitions();
    const base = {
      mcp: this.mcp?.url,
      mcpError: this.mcpError,
      agentListening: s.events.agentListening,
      opencode: this.bridge && {
        state: this.bridge.state,
        version: this.bridge.version,
        error: this.bridge.error,
        link: this.bridge.link && { id: this.bridge.link.id, title: this.bridge.link.title, busy: this.bridge.link.busy },
      },
      tts: this.tts.name,
      ttsStatus:
        this.ttsStatus?.state === 'starting'
          ? `Preparing the ${this.tts.name.split(' ')[0]} voice${this.ttsStatus.detail ? ` (${this.ttsStatus.detail})` : ''}…`
          : this.ttsStatus?.state === 'error'
            ? `Voice unavailable: ${this.ttsStatus.message.split('\n')[0]}`
            : undefined,
      files: this.files,
      pinReturn: this.pinReturn && { to: this.pinReturn.branch ?? shortSha(this.pinReturn.sha), stashed: !!this.pinReturn.stash },
    };
    if (!wt) {
      this.panel.render({ ...base, loaded: false });
      return;
    }
    const r = (text: string | undefined) => (text ? this.md.render(text) : undefined);
    const ri = (text: string) => this.md.renderInline(text);
    const partsModel = partsView(wt.steps, s.index, (i) => s.isStepComplete(wt.steps[i]));
    this.panel.render({
      ...base,
      loaded: true,
      title: wt.title,
      description: r(wt.description),
      file: s.filePath,
      ...this.positionModel(),
      parts: partsModel,
      pin: this.pin && (this.pin.state === 'match' || !this.pinDismissed.has(this.pin.commit)) ? this.pin : undefined,
      spotlightOff: this.spotlightOff,
      hasSpotlight: this.spotlight.hasFocus || !!step?.blocks.some((b) => b.type === 'spotlight' || b.type === 'highlight' || b.type === 'trace' || b.type === 'history'),
      traceNav: (() => {
        const tr = this.manualTrace();
        return tr && { hasNext: tr.current < tr.count - 1, hasPrev: tr.current > 0, hop: tr.current + 1, count: tr.count, unit: step?.blocks[tr.block]?.type === 'history' ? 'revision' : 'hop' };
      })(),
      steps: wt.steps.map((st, i) => ({
        partStart: partsModel?.boundaries.includes(i),
        index: i,
        title: st.detour ? `↪ ${st.detour.title}: ${st.title}` : st.title,
        complete: s.isStepComplete(st),
        detour: !!st.detour,
        ephemeral: st.ephemeral,
        status: st.task?.status,
      })),
      stepComplete: step ? s.isStepComplete(step) : true,
      notices: s.notices.map((n) => ({ id: n.id, kind: n.kind, text: n.text, detourId: n.detourId })),
      offers: step && !step.detour
        ? s.detours().filter((d) => d.from === step.id).map((d) => ({ id: d.id, title: d.title, count: d.stepIds.length, kept: d.kept, question: d.question }))
        : [],
      hasNarration: !!step?.blocks.some((b) => b.type === 'narrate' || b.type === 'trace' || b.type === 'history') && this.tts.name !== 'off',
      speaking: this.speaking,
      questions: s.questions
        .filter((q) => !step || q.stepId === step.id)
        .map((q) => ({
          id: q.id,
          text: q.text,
          wantsDetour: q.wantsDetour,
          answerHtml: r(q.answer),
          detour: q.detourId ? { id: q.detourId, title: s.detour(q.detourId)?.title } : undefined,
        })),
      task: wt.task && {
        phase: wt.task.phase,
        openDecisions: s.task.openDecisions().map((d) => d.id),
        git: this.gitReady,
        steps: s.task.buildSteps().map((st) => ({ id: st.id, title: st.title, author: st.task!.author ?? 'agent', status: st.task!.status, summaryHtml: ri(st.task!.summary ?? '') })),
        prDescription: wt.task.prDescription,
      },
      step: step && {
        id: step.id,
        title: step.title,
        ephemeral: step.ephemeral,
        detour: step.detour && this.detourModel(step.detour.id),
        task: step.task && {
          role: step.task.role,
          author: step.task.author,
          status: step.task.status,
          files: step.task.files,
          change: (step.task.change?.files ?? (step.task.status === 'your_turn' ? this.liveChanges.get(step.id) : undefined))?.map((f) => ({
            path: f.path,
            status: f.status,
            added: f.added,
            removed: f.removed,
          })),
          live: !step.task.change && step.task.status === 'your_turn',
          thread: (step.task.thread ?? []).map((t) => ({ from: t.from, html: r(t.text) })),
        },
        blocks: step.blocks.map((b, index) => {
          switch (b.type) {
            case 'narrate': {
              // Prose narration is rendered sentence by sentence so the one being spoken can be highlighted.
              const plan = this.planOf(b);
              return plan.inline
                ? { type: 'narrate', index, segments: plan.segments.map((x) => ({ html: ri(x.caption), paragraph: x.paragraph })) }
                : { type: 'narrate', index, html: r(b.text ?? '') };
            }
            case 'markdown':
              return { type: b.type, index, html: r(b.text) };
            case 'spotlight':
            case 'highlight':
              return { type: b.type, index, targets: this.locs.get(index) ?? [] };
            case 'quiz': {
              const p = s.quizProgress(step.id, index);
              return {
                type: 'quiz',
                index,
                kind: b.kind ?? 'single',
                questionHtml: r(b.question),
                options: (b.options ?? []).map((o) => ({
                  html: ri(o.text),
                  explainHtml: p ? r(o.explain) : undefined,
                  correct: p ? !!o.correct : undefined, // don't leak answers before answering
                })),
                answerHtml: p?.status === 'graded' ? r(b.answer) : undefined,
                progress: p && { ...p, feedbackHtml: r(p.feedback) },
              };
            }
            case 'exercise': {
              const p = s.exerciseProgress(step.id, index);
              return {
                type: 'exercise',
                index,
                promptHtml: r(b.prompt),
                files: b.files ?? [],
                grading: b.grading ?? 'agent',
                hintsHtml: (b.hints ?? []).slice(0, p.hintsShown).map((h) => r(h)),
                hasMoreHints: p.hintsShown < (b.hints ?? []).length,
                canRevealSolution: !!b.solution && !p.solutionShown && (p.attempts > 0 || p.hintsShown >= (b.hints ?? []).length),
                solutionHtml: p.solutionShown ? r(b.solution) : undefined,
                progress: { ...p, feedbackHtml: r(p.feedback) },
              };
            }
            case 'command':
              return { type: 'command', index, label: b.label, command: b.command };
            case 'diagram':
              return {
                type: 'diagram',
                index,
                mermaid: b.mermaid,
                captionHtml: r(b.caption),
                links: Object.keys(b.links ?? {}),
              };
            case 'trace': {
              const t = this.traces.get(index);
              const segs = traceSegments(b.hops);
              return {
                type: 'trace',
                index,
                title: b.title,
                current: t?.current ?? 0,
                hops: b.hops.map((_, n) => ({
                  html: ri(segs[n].caption),
                  label: t?.hops[n]?.label,
                  error: t?.hops[n]?.error,
                  warning: t?.hops[n]?.warning,
                })),
              };
            }
            case 'diff': {
              const d = this.diffs.get(index);
              return {
                type: 'diff',
                index,
                range: b.range,
                noteHtml: r(b.note),
                loading: !d,
                error: d?.error,
                label: d?.range?.label,
                commits: (d?.range?.commits ?? []).map((c) => ({ sha: c.sha.slice(0, 7), subject: c.subject, author: c.author, when: c.when })),
                focus: (d?.focus ?? []).map((f) => ({ label: f.label, noteHtml: f.note ? ri(f.note) : undefined, error: f.error, warning: f.warning })),
                files: (d?.files ?? []).map((f) => ({
                  path: f.path,
                  status: f.status,
                  added: f.added,
                  removed: f.removed,
                  preview: previewLines(d?.perFile?.[f.path]),
                })),
              };
            }
            case 'history': {
              const hv = this.histories.get(index);
              const segs = historySegments(hv?.revisions ?? []);
              return {
                type: 'history',
                index,
                title: b.title,
                snippet: hv?.snippet?.label ?? describeLoc(b.at),
                loading: !hv,
                error: hv?.error,
                current: hv?.current ?? 0,
                revisions: (hv?.revisions ?? []).map((r, n) => ({
                  sha: r.sha && shortSha(r.sha),
                  today: !!r.today,
                  subject: r.subject,
                  author: r.author,
                  when: r.when,
                  added: r.rev?.added,
                  removed: r.rev?.removed,
                  // The caption only when it says more than the commit line.
                  html: r.say || r.show ? ri(segs[n].caption) : undefined,
                  error: r.error,
                  warning: r.warning,
                })),
              };
            }
            case 'decision': {
              const a = s.task.decision(b.id);
              return {
                type: 'decision',
                index,
                id: b.id,
                questionHtml: r(b.question),
                options: b.options.map((o) => ({ label: o.label, detailHtml: r(o.detail), recommended: !!o.recommended })),
                allowOther: b.allowOther !== false,
                answer: a && { choice: a.choice, comment: a.comment },
                locked: step.id === PLAN_STEP_ID && wt.task?.phase !== 'planning',
              };
            }
          }
        }),
      },
    });
  }

  /** "Step i / n" counts the main path; inside a detour, the step it branches from. */
  private positionModel() {
    const s = this.session;
    const main = s.mainPath();
    const step = s.currentStep;
    const anchorIndex = step?.detour ? s.walkthrough!.steps.findIndex((x) => x.id === step.detour!.from) : s.index;
    const mainPos = Math.max(0, main.indexOf(anchorIndex));
    const atMainEnd = !step?.detour && main.every((i) => i <= s.index);
    return { index: s.index, mainIndex: mainPos, count: main.length, isLast: atMainEnd, isFirst: !step?.detour && main.every((i) => i >= s.index) };
  }

  private detourModel(detourId: string) {
    const s = this.session;
    const d = s.detour(detourId)!;
    const ret = s.returnStepId;
    return {
      id: d.id,
      title: d.title,
      question: d.question,
      position: d.stepIds.indexOf(s.currentStep!.id) + 1,
      count: d.stepIds.length,
      kept: d.kept,
      returnTitle: ret ? s.walkthrough!.steps.find((x) => x.id === ret)?.title : undefined,
    };
  }

  /** "Step ready for your review" toasts (the panel may be hidden, or the learner elsewhere). */
  private announceTaskTransitions(): void {
    const wt = this.session.walkthrough;
    if (!wt?.task) {
      this.seenStatus.clear();
      return;
    }
    for (const st of this.session.task.buildSteps()) {
      const key = `${wt.title}/${st.id}`;
      const status = st.task!.status ?? '';
      const before = this.seenStatus.get(key);
      this.seenStatus.set(key, status);
      if (before === undefined || before === status) {
        continue;
      }
      const msg =
        status === 'awaiting_review'
          ? `Step "${st.title}" is ready for your review.`
          : status === 'your_turn' && before !== 'agent_reviewing'
            ? `Your turn: "${st.title}".`
            : status === 'your_turn'
              ? `Your agent reviewed "${st.title}": a few things to fix.`
              : status === 'done' && before === 'agent_reviewing'
                ? `Your agent approved "${st.title}".`
                : undefined;
      if (msg) {
        void vscode.window.showInformationMessage(`Nautilus: ${msg}`, 'Show').then((pick) => {
          if (pick) {
            this.panel.reveal();
            if (this.session.currentStep?.id !== st.id && this.session.walkthrough === wt) {
              this.session.goto(st.id, 'user');
            }
          }
        });
      }
    }
  }

  /** Surface "detour ready" outside the panel too (it may be hidden). */
  private announceNotices(): void {
    for (const n of this.session.notices) {
      if (n.kind !== 'detour' || this.announced.has(n.id)) {
        continue;
      }
      this.announced.add(n.id);
      void vscode.window.showInformationMessage(n.text, 'Take it', 'Later').then((pick) => {
        if (pick === 'Take it' && n.detourId && this.session.detour(n.detourId)) {
          this.session.takeDetour(n.detourId, 'user');
        }
      });
    }
  }

  private updateStatus(): void {
    const wt = this.session.walkthrough;
    const link = this.bridge?.link;
    const listening = link ? (link.busy ? ' $(sync~spin)' : ' $(link)') : this.session.events.agentListening ? ' $(radio-tower)' : '';
    this.status.text = wt ? `$(mortar-board) ${this.session.index + 1}/${wt.steps.length}${listening}` : `$(mortar-board)${listening}`;
    this.status.tooltip = [
      wt ? `Nautilus: ${wt.title}` : 'Nautilus walkthroughs',
      this.mcp ? `MCP: ${this.mcp.url}` : `MCP: ${this.mcpError ?? 'disabled'}`,
      this.bridge
        ? `opencode: ${this.bridge.state}${link ? ` · linked to "${link.title ?? link.id}"${link.busy ? ' (working)' : ''}` : ' · not linked'}`
        : 'opencode: disabled',
      this.session.events.agentListening ? 'Agent is listening (MCP poll)' : '',
      `TTS: ${this.tts.name}`,
    ].join('\n');
    this.status.show();
  }

  // ------------------------------------------------------------ messages

  private async onPanelMessage(m: PanelMessage): Promise<void> {
    const s = this.session;
    const step = s.currentStep;
    switch (m.kind) {
      case 'ready':
        this.render();
        return;
      case 'nav': {
        // A hop-by-hop trace: Next/Back walk its hops first.
        const tr = this.manualTrace();
        if (tr && m.target === 'next' && tr.current < tr.count - 1) {
          return this.goHop(tr.block, tr.current + 1);
        }
        if (tr && m.target === 'prev' && tr.current > 0) {
          return this.goHop(tr.block, tr.current - 1);
        }
      }
        if (s.walkthrough?.steps.length) {
          const finishing = m.target === 'next' && this.positionModel().isLast;
          s.goto(m.target, 'user');
          if (finishing) {
            void vscode.window.showInformationMessage(`🎉 You finished "${s.walkthrough.title}".`);
          }
        }
        return;
      case 'open':
        return m.path ? void (await this.loadFromPath(m.path, 'user')) : this.pickAndOpen();
      case 'close':
        this.tts.stop();
        s.close();
        if (this.pinReturn) {
          const back = this.pinReturn.branch ?? shortSha(this.pinReturn.sha);
          void vscode.window
            .showInformationMessage(`You're still on the walkthrough's commit (detached HEAD). Return to ${back}?`, `Return to ${back}`)
            .then((c) => c && this.returnFromPin().catch((e) => this.showError(e)));
        }
        return;
      case 'openInEditor':
        this.panel.openInEditor();
        return;
      case 'openInSidebar':
        this.panel.openInSidebar();
        return;
      case 'checkoutPin':
        return this.checkoutPin();
      case 'returnFromPin':
        return this.returnFromPin();
      case 'fetchPin':
        await this.checkpoints?.fetch();
        return this.refreshPin();
      case 'dismissPin':
        if (this.pin) {
          this.pinDismissed.add(this.pin.commit);
        }
        this.render();
        return;
      case 'reveal': {
        const loc = this.locs.get(m.block)?.[m.target]?.resolved;
        if (loc) {
          await this.spotlight.reveal(loc, false);
        }
        return;
      }
      case 'speak':
        return this.speak(m.block);
      case 'stopSpeaking':
        return this.stopSpeaking();
      case 'quiz':
        if (step) {
          s.answerQuiz(step.id, m.block, { selected: m.selected, text: m.text });
        }
        return;
      case 'submitExercise': {
        if (!step) {
          return;
        }
        const block = step.blocks[m.block] as ExerciseBlock;
        const diff = await this.exercises.diff(`${step.id}/${m.block}`, block.files);
        s.submitExercise(step.id, m.block, diff, m.note);
        return;
      }
      case 'hint':
        return step && s.revealHint(step.id, m.block);
      case 'solution':
        return step && s.revealSolution(step.id, m.block);
      case 'runCommand': {
        const b = step?.blocks[m.block];
        if (b?.type === 'command') {
          this.runInTerminal(b.command, b.cwd);
        }
        return;
      }
      case 'takeDetour':
        s.takeDetour(m.detourId, 'user');
        return;
      case 'returnFromDetour':
        s.returnFromDetour('user');
        return;
      case 'keepDetour':
        s.keepDetour(m.detourId);
        if (s.filePath) {
          const save = await vscode.window.showInformationMessage('Detour kept. Save it to the walkthrough file now?', 'Save');
          if (save) {
            await this.save();
          }
        }
        return;
      case 'dropDetour':
        s.dropDetour(m.detourId);
        return;
      case 'dismissNotice':
        s.dismissNotice(m.id);
        return;
      case 'ask':
        s.ask(m.text, { detour: m.detour });
        return;
      case 'linkSession':
        return this.pickSession();
      case 'retryOpencode':
        this.bridge ? this.bridge.retry() : void this.restartBridge();
        return;
      case 'copyAgentPrompt':
        await vscode.env.clipboard.writeText(this.agentPrompt(m.block));
        void vscode.window.showInformationMessage('Prompt copied. Paste it into your agent.');
        return;
      // ------------------------------------------------------ guided tasks
      case 'setAuthor':
        s.task.setAuthor(m.stepId, m.author);
        return;
      case 'decide':
        if (step) {
          s.task.answerDecision(step.id, m.decisionId, { choice: m.choice, comment: m.comment });
        }
        return;
      case 'approvePlan': {
        const cp = this.task;
        if (!cp) {
          throw new Error('Guided tasks need a git repository.');
        }
        s.task.approvePlan(await cp.checkpoint('baseline'), m.comment);
        return;
      }
      case 'requestPlanChanges':
        s.task.requestPlanChanges(m.comment);
        return;
      case 'approveStep':
        if (step) {
          s.task.approveStep(step.id, await finalChange(this, step.id));
        }
        return;
      case 'requestChanges':
        if (step) {
          s.task.requestChanges(step.id, m.comment);
        }
        return;
      case 'submitStep': {
        const from = step?.task?.checkpoint;
        if (!step || !from || !this.checkpoints) {
          return;
        }
        const d = await this.checkpoints.diff(from);
        if (!d.files.length) {
          const go = await vscode.window.showWarningMessage('No changes since this step started. Submit anyway?', 'Submit');
          if (!go) {
            return;
          }
        }
        s.task.submitYourChange(step.id, { from, files: d.files }, d.patch, m.note);
        return;
      }
      case 'revertStep': {
        const from = step?.task?.checkpoint;
        if (!step || !from || !this.checkpoints) {
          return;
        }
        const d = await this.checkpoints.diff(from);
        const list = d.files.map((f) => `${f.status === 'added' ? 'delete' : 'restore'} ${f.path}`).join('\n');
        const go = await vscode.window.showWarningMessage(
          `Revert "${step.title}"?`,
          { modal: true, detail: d.files.length ? `These files go back to how they were before the step:\n\n${list}` : 'No files changed since the step started.' },
          'Revert',
        );
        if (go !== 'Revert') {
          return;
        }
        const restored = await this.checkpoints.restore(from);
        s.task.reverted(step.id, restored, m.comment);
        return;
      }
      case 'openDiff': {
        const st = s.walkthrough?.steps.find((x) => x.id === m.stepId);
        const change = st?.task?.change;
        const from = change?.from ?? st?.task?.checkpoint;
        if (!st || !from) {
          return;
        }
        const file = change?.files.find((f) => f.path === m.path) ?? { path: m.path };
        if (change?.to) {
          await vscode.commands.executeCommand(
            'vscode.diff',
            checkpointUriOf(from, m.path),
            checkpointUriOf(change.to, m.path),
            `${m.path} (${st.title})`,
            { preview: true, viewColumn: codeColumn() },
          );
        } else {
          await openStepDiff(from, file, st.title);
        }
        return;
      }
      case 'hop':
        return this.goHop(m.block, m.hop);
      case 'nextHop':
        return this.goHop(m.block, (this.tour(m.block)?.current ?? 0) + 1);
      case 'prevHop':
        return this.goHop(m.block, (this.tour(m.block)?.current ?? 0) - 1);
      case 'diffFocus': {
        const d = this.diffs.get(m.block);
        const f = d?.focus?.[m.focus];
        if (d?.range && f) {
          await this.openFocus(d.range, f);
        }
        return;
      }
      case 'toggleSpotlight':
        this.toggleSpotlight();
        return;
      case 'playTrace':
        this.animateTrace(m.block);
        return;
      case 'diagramNode': {
        const b = step?.blocks[m.block];
        const loc = b?.type === 'diagram' ? b.links?.[m.node] : undefined;
        if (loc) {
          const st = await this.resolve(loc, m.node);
          if (st.resolved) {
            this.spotlight.clear();
            this.spotlight.spotlight([st.resolved], 0.3, m.node);
            await this.spotlight.reveal(st.resolved, false);
          } else {
            void vscode.window.showWarningMessage(`Nautilus: ${st.error ?? 'location not found'}`);
          }
        }
        return;
      }
      case 'openRangeDiff': {
        const d = this.diffs.get(m.block);
        if (d?.range) {
          await this.openRangeDiff(d.range, m.path, d.files?.find((f) => f.path === m.path)?.status);
        }
        return;
      }
      case 'copyPr':
        await vscode.env.clipboard.writeText(s.walkthrough?.task?.prDescription ?? '');
        void vscode.window.showInformationMessage('PR description copied.');
        return;
      case 'link':
        return this.openLink(m.href);
    }
  }

  private agentPrompt(block?: number): string {
    const step = this.session.currentStep;
    if (block !== undefined && step) {
      const b = step.blocks[block] as QuizBlock | ExerciseBlock;
      const what = b.type === 'exercise' ? 'exercise' : 'quiz answer';
      return `I submitted the ${what} on step "${step.title}" of my Nautilus walkthrough. Use the nautilus MCP tools: call wait_for_event with timeoutSeconds 0 to get my submission, review it, and grade it (grade_exercise / grade_quiz). Then keep looping on wait_for_event while I continue the walkthrough.`;
    }
    return 'Tutor me through my Nautilus walkthrough: call the nautilus get_state tool, then loop on wait_for_event and react to my answers, exercise submissions and questions (see the nautilus protocol in get_authoring_guide).';
  }

  private runInTerminal(command: string, cwd?: string): void {
    const root = workspaceRoot();
    if (!this.terminal || this.terminal.exitStatus) {
      this.terminal = vscode.window.createTerminal({ name: 'Nautilus', cwd: root });
    }
    this.terminal.show(true);
    const prefix = cwd ? `cd ${JSON.stringify(cwd)} && ` : '';
    this.terminal.sendText(prefix + command);
  }

  private async openLink(href: string): Promise<void> {
    if (/^[a-z][a-z0-9+.-]*:/i.test(href)) {
      await vscode.env.openExternal(vscode.Uri.parse(href));
      return;
    }
    const [file, frag] = href.split('#');
    if (!file) {
      return;
    }
    const m = /^L(\d+)(?:-L?(\d+))?$/.exec(frag ?? '');
    const r = await resolveLocation({ path: decodeURIComponent(file), lines: m ? [Number(m[1]), Number(m[2] ?? m[1])] : undefined });
    if (m) {
      await this.spotlight.reveal(r, false);
    } else {
      await vscode.window.showTextDocument(r.uri, { preview: false, viewColumn: codeColumn() });
    }
  }

  // ------------------------------------------------------------ commands

  private registerCommands(): void {
    const reg = (id: string, fn: (...args: any[]) => unknown) =>
      this.disposables.push(
        vscode.commands.registerCommand(id, async (...args) => {
          try {
            await fn(...args);
          } catch (e) {
            this.showError(e);
          }
        }),
      );

    reg('nautilus.open', async (uri?: vscode.Uri) => (uri ? this.loadFromPath(uri.fsPath, 'user') : this.pickAndOpen()));
    reg('nautilus.next', () => this.session.walkthrough && this.onPanelMessage({ kind: 'nav', target: 'next' }));
    reg('nautilus.prev', () => this.session.walkthrough && this.onPanelMessage({ kind: 'nav', target: 'prev' }));
    reg('nautilus.close', () => this.onPanelMessage({ kind: 'close' }));
    reg('nautilus.replayNarration', () => this.speak());
    reg('nautilus.toggleSpotlight', () => this.session.walkthrough && this.toggleSpotlight());
    reg('nautilus.checkoutWalkthroughCommit', () => this.checkoutPin());
    reg('nautilus.openPlayerInEditor', () => this.panel.openInEditor());
    reg('nautilus.showPlayer', () => this.panel.reveal());
    reg('nautilus.openPlayerInSidebar', () => this.panel.openInSidebar());
    reg('nautilus.returnFromWalkthroughCommit', async () => {
      if (!this.pinReturn) {
        void vscode.window.showInformationMessage("Nautilus didn't check out a walkthrough commit, so there's nothing to return from.");
        return;
      }
      await this.returnFromPin();
    });
    reg('nautilus.stopNarration', () => this.stopSpeaking());
    reg('nautilus.askAboutSelection', async () => {
      const e = vscode.window.activeTextEditor;
      const where = e && !e.selection.isEmpty ? ` (about ${toRelative(e.document.uri)}:${e.selection.start.line + 1}-${e.selection.end.line + 1})` : '';
      const text = await vscode.window.showInputBox({ prompt: `Ask your agent${where}` });
      if (text) {
        this.session.ensureLive();
        this.session.ask(text + where);
        this.panel.reveal();
      }
    });
    reg('nautilus.copyTutorPrompt', async () => {
      await vscode.env.clipboard.writeText(this.agentPrompt());
      void vscode.window.showInformationMessage('Tutor prompt copied. Paste it into your agent.');
    });
    reg('nautilus.copyMcpConfig', () => this.copyMcpConfig());
    reg('nautilus.installSkill', () => this.installSkill());
    reg('nautilus.restartMcp', () => this.restartMcp());
    reg('nautilus.showLog', () => this.out.show());
    reg('nautilus.linkSession', () => this.pickSession());
    reg('nautilus.diagnoseOpencode', () => this.diagnoseOpencode());
    reg('nautilus.setupKokoro', async () => {
      const ok = await runKokoroSetup(this.ctx.globalStorageUri.fsPath, (m) => this.log(m), () => this.out.show(true));
      if (!ok) {
        return;
      }
      const c = vscode.workspace.getConfiguration('nautilus.tts');
      if (c.get('engine') !== 'auto' && c.get('engine') !== 'kokoro') {
        await c.update('engine', 'kokoro', vscode.ConfigurationTarget.Global);
      }
      this.recreateTts(); // picks Kokoro now that it is installed
      await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: 'Nautilus: loading Kokoro (the first time downloads the model)…' },
        () => this.tts.speak('Kokoro is ready. This is how your walkthroughs will sound.'),
      );
    });
    reg('nautilus.pickVoice', () => this.pickVoice());
    reg('nautilus.tryPronunciation', async () => {
      const text = await vscode.window.showInputBox({
        title: `Try pronunciation (${this.tts.name})`,
        prompt: 'Type what the voice should say, e.g. "The Order Service A-P-I" vs "The Order Service A.P.I." Press Enter to hear it.',
        value: this.ctx.globalState.get<string>('nautilus.lastPronunciation') ?? 'The Order Service A-P-I talks to the H-T-T-P layer.',
        ignoreFocusOut: true,
      });
      if (text?.trim()) {
        await this.ctx.globalState.update('nautilus.lastPronunciation', text);
        this.tts.stop();
        await this.tts.speak(text);
        void vscode.commands.executeCommand('nautilus.tryPronunciation');
      }
    });
    reg('nautilus.setOpencodePassword', async () => {
      const pw = await vscode.window.showInputBox({
        prompt: 'Password of the opencode server set in "nautilus.opencode.url" (username "opencode"). Leave empty to clear.',
        password: true,
      });
      if (pw === undefined) {
        return;
      }
      await (pw ? this.ctx.secrets.store(SECRET_PASSWORD, pw) : this.ctx.secrets.delete(SECRET_PASSWORD));
      await this.restartBridge();
    });
  }

  private async pickAndOpen(): Promise<void> {
    const files = await this.refreshFiles();
    const browse = '$(folder-opened) Browse…';
    const pick = await vscode.window.showQuickPick([...files, browse], { placeHolder: 'Open a walkthrough' });
    if (!pick) {
      return;
    }
    if (pick === browse) {
      const uris = await vscode.window.showOpenDialog({ filters: { Walkthrough: ['json'] }, canSelectMany: false, defaultUri: workspaceRoot() });
      if (uris?.[0]) {
        await this.loadFromPath(uris[0].fsPath, 'user');
      }
      return;
    }
    await this.loadFromPath(pick, 'user');
  }

  private async refreshFiles(): Promise<string[]> {
    const uris = await vscode.workspace.findFiles(WALKTHROUGH_GLOB, '**/node_modules/**', 500);
    this.files = uris.map(toRelative).sort();
    this.render();
    return this.files;
  }

  private async copyMcpConfig(): Promise<void> {
    const url = this.mcp?.url ?? `http://127.0.0.1:${vscode.workspace.getConfiguration('nautilus.mcp').get('port', 7337)}/mcp`;
    const token = vscode.workspace.getConfiguration('nautilus.mcp').get<string>('token');
    const headerFlag = token ? ` --header "Authorization=Bearer ${token}"` : '';
    const json = {
      $schema: 'https://opencode.ai/config.json',
      mcp: { servers: { nautilus: { type: 'remote', url, oauth: false, ...(token ? { headers: { Authorization: `Bearer ${token}` } } : {}) } } },
    };
    const options = [
      { label: 'opencode: CLI command', value: `opencode mcp add nautilus --url ${url}${headerFlag}` },
      { label: 'opencode: opencode.json snippet', value: JSON.stringify(json, null, 2) },
      { label: 'Claude Code: CLI command', value: `claude mcp add --transport http nautilus ${url}${token ? ` --header "Authorization: Bearer ${token}"` : ''}` },
      { label: 'Generic: URL only', value: url },
    ];
    const pick = await vscode.window.showQuickPick(options.map((o) => ({ label: o.label, detail: o.value.split('\n')[0], value: o.value })), {
      placeHolder: 'Copy MCP configuration for your agent',
    });
    if (pick) {
      await vscode.env.clipboard.writeText(pick.value);
      void vscode.window.showInformationMessage(`Copied: ${pick.label}`);
    }
  }

  private async installSkill(): Promise<void> {
    const root = workspaceRoot();
    if (!root) {
      throw new Error('Open a folder first.');
    }
    const pick = await vscode.window.showQuickPick(
      [
        { label: '.opencode/skills', description: 'opencode (project)' },
        { label: '.claude/skills', description: 'Claude Code, also read by opencode' },
        { label: '.agents/skills', description: 'generic, also read by opencode' },
      ],
      { placeHolder: 'Where should the Nautilus authoring skill be installed?' },
    );
    if (!pick) {
      return;
    }
    const skills = await vscode.window.showQuickPick(
      [
        { label: 'nautilus-walkthrough', description: 'learning walkthroughs and tutoring', picked: true },
        { label: 'nautilus-guided-task', description: 'guided tasks: turn a plan into reviewed steps (for the planner agent)', picked: true },
      ],
      { canPickMany: true, placeHolder: 'Which skills?' },
    );
    if (!skills?.length) {
      return;
    }
    const installed: vscode.Uri[] = [];
    for (const skill of skills) {
      const src = vscode.Uri.joinPath(this.ctx.extensionUri, 'skills', skill.label, 'SKILL.md');
      const dest = vscode.Uri.joinPath(root, pick.label, skill.label, 'SKILL.md');
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(dest, '..'));
      await vscode.workspace.fs.copy(src, dest, { overwrite: true });
      installed.push(dest);
    }
    const open = await vscode.window.showInformationMessage(`Installed ${installed.map(toRelative).join(', ')}.`, 'Open');
    if (open) {
      await vscode.window.showTextDocument(installed[0]);
    }
  }

  private showError(e: unknown): void {
    const msg = e instanceof Error ? e.message : String(e);
    this.log(`Error: ${msg}`);
    void vscode.window.showErrorMessage(`Nautilus: ${msg}`);
  }

  // ------------------------------------------------------------- opencode

  private async restartBridge(): Promise<void> {
    await this.bridge?.stop();
    this.bridge = undefined;
    const cfg = vscode.workspace.getConfiguration('nautilus.opencode');
    const root = workspaceRoot();
    if (!cfg.get('enabled', true) || !root || root.scheme !== 'file') {
      this.render();
      return;
    }
    const url = cfg.get<string>('url') || undefined;
    const bridge = new OpencodeBridge(this, {
      directory: root.fsPath,
      url,
      password: url ? await this.ctx.secrets.get(SECRET_PASSWORD) : undefined,
      policy: () => readPolicy(),
      log: (m) => this.log(m),
    });
    this.bridge = bridge;
    bridge.onChange(() => {
      const link = bridge.link;
      const file = this.session.filePath;
      if (link && file && this.storedLink(file) !== link.id) {
        void this.ctx.workspaceState.update(linkKey(file), link.id);
      }
      this.render();
    });
    bridge.start();
    // Restore the link of a walkthrough that is already open.
    const file = this.session.filePath;
    const stored = file ? this.storedLink(file) : undefined;
    if (stored) {
      void bridge.setLink(stored);
    }
  }

  /** "Why don't I see the tools in opencode?" */
  private async diagnoseOpencode(): Promise<void> {
    const cfg = vscode.workspace.getConfiguration('nautilus.opencode');
    if (!cfg.get('enabled', true)) {
      void vscode.window.showWarningMessage('The opencode integration is disabled (nautilus.opencode.enabled).');
      return;
    }
    if (!this.bridge) {
      void vscode.window.showWarningMessage('The opencode integration needs a folder open in VS Code.');
      return;
    }
    this.bridge.retry();
    await new Promise((r) => setTimeout(r, 2500));
    const d = this.bridge.diagnostics();
    const lines = Object.entries(d).map(([k, v]) => `  ${k}: ${Array.isArray(v) ? `\n    ${v.join('\n    ')}` : String(v ?? '—')}`);
    this.log(`opencode diagnostics:\n${lines.join('\n')}`);
    const hints =
      d.state === 'connected'
        ? [
            `Connected. The tools are offered as nautilus_* to opencode sessions started in ${d.toolsRegisteredFor}; a session in another folder won't see them.`,
            "opencode's MCP panel may only list servers from its config, so Nautilus may not appear there even when it works. Ask the agent which nautilus tools it has.",
          ]
        : [
            'Not connected. Is opencode v2 running (its shared background service), e.g. with `opencode service status`?',
            'If opencode runs elsewhere or with --standalone, set "nautilus.opencode.url" (and its password via "Nautilus: Set opencode Server Password").',
          ];
    const pick = await vscode.window.showInformationMessage(`Nautilus ↔ opencode: ${d.state}`, { modal: true, detail: `${hints.join('\n\n')}\n\nFull report in "Nautilus: Show Log".` }, 'Show Log', 'Copy Report');
    if (pick === 'Show Log') {
      this.out.show();
    } else if (pick === 'Copy Report') {
      await vscode.env.clipboard.writeText(lines.join('\n'));
    }
  }

  private storedLink(file: string): string | undefined {
    return this.ctx.workspaceState.get<string>(linkKey(file));
  }

  private async pickSession(): Promise<void> {
    const bridge = this.bridge;
    if (!bridge) {
      void vscode.window.showWarningMessage('The opencode integration is disabled ("nautilus.opencode.enabled").');
      return;
    }
    if (bridge.state !== 'connected') {
      const retry = await vscode.window.showWarningMessage(
        `Nautilus can't reach opencode${bridge.error ? ` (${bridge.error})` : ''}. Start opencode v2 in this folder, or set "nautilus.opencode.url".`,
        'Retry',
      );
      if (retry) {
        bridge.retry();
      }
      return;
    }
    type Item = vscode.QuickPickItem & { action: 'link' | 'new' | 'unlink' | 'none'; id?: string };
    const qp = vscode.window.createQuickPick<Item>();
    qp.title = 'Link this walkthrough to an opencode session';
    qp.placeholder = 'Paste a session ID (ses_…), or pick a recent session';
    qp.matchOnDetail = true;
    qp.matchOnDescription = true;
    const fixed: Item[] = [
      { label: '$(add) Start a new tutor session', description: 'creates an opencode session and asks it to tutor you', action: 'new' },
      ...(bridge.link ? [{ label: '$(debug-disconnect) Unlink', description: bridge.link.title ?? bridge.link.id, action: 'unlink' as const }] : []),
      {
        label: '$(lightbulb) Or, in opencode: "link this session to Nautilus"',
        description: 'the agent calls nautilus_link_session',
        action: 'none',
      },
    ];
    let recent: Item[] = [];
    const update = () => {
      const typed = extractSessionId(qp.value);
      qp.items = [
        ...(typed ? [{ label: `$(link) Link ${typed}`, description: 'session ID you entered', action: 'link' as const, id: typed, alwaysShow: true }] : []),
        ...fixed,
        ...(recent.length ? [{ label: 'Recent sessions (all folders)', kind: vscode.QuickPickItemKind.Separator, action: 'none' as const }] : []),
        ...recent,
      ];
    };
    qp.onDidChangeValue(update);
    update();
    qp.busy = true;
    qp.show();
    void bridge
      .listSessions()
      .then((sessions) => {
        recent = sessions.map((x) => ({
          label: `${x.id === bridge.link?.id ? '$(link) ' : ''}${x.title || x.id}`,
          description: [x.busy ? 'working' : '', x.updated ? new Date(x.updated).toLocaleString() : '', x.directory ? x.directory.split(/[\\/]/).pop() : '']
            .filter(Boolean)
            .join(' · '),
          detail: x.id,
          action: 'link' as const,
          id: x.id,
        }));
        update();
      })
      .catch((e) => this.log(`Listing opencode sessions failed: ${String(e)}`))
      .finally(() => (qp.busy = false));

    const pick = await new Promise<Item | undefined>((resolve) => {
      qp.onDidAccept(() => {
        const item = qp.selectedItems[0];
        if (item && item.action !== 'none') {
          resolve(item);
          qp.hide();
        }
      });
      qp.onDidHide(() => resolve(undefined));
    });
    qp.dispose();
    if (!pick) {
      return;
    }
    if (pick.action === 'new') {
      const created = await bridge.createTutorSession();
      void vscode.window.showInformationMessage(`Started "${created.title}" in opencode. Open it there to follow along.`);
    } else if (pick.action === 'unlink') {
      await bridge.setLink(undefined);
      const file = this.session.filePath;
      if (file) {
        await this.ctx.workspaceState.update(linkKey(file), undefined);
      }
    } else if (pick.id) {
      const found = await bridge.verifySession(pick.id); // throws a readable error if it doesn't exist
      await bridge.setLink(found.id, { announce: true });
      const where = found.directory && found.directory !== workspaceRoot()?.fsPath ? ` Note: it runs in ${found.directory}; the nautilus tools are offered to sessions in ${workspaceRoot()?.fsPath}.` : '';
      void vscode.window.showInformationMessage(`Linked to "${found.title || found.id}".${where}`);
    }
  }

  private async pickVoice(): Promise<void> {
    const tts = this.tts as TtsEngine & { preview?(text: string, voice: string): Promise<void> };
    if (!tts.voices || !tts.preview) {
      const setup = await vscode.window.showInformationMessage(
        `The current narration engine (${tts.name}) has no voice list. Voice picking is available with Kokoro.`,
        ...(kokoroAvailability(readTtsConfig(), this.ctx.globalStorageUri.fsPath) === 'not-installed' ? ['Set Up Kokoro'] : []),
      );
      if (setup) {
        await vscode.commands.executeCommand('nautilus.setupKokoro');
      }
      return;
    }
    const voices = await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Nautilus: loading voices…' },
      () => tts.voices!(),
    );
    const current = readTtsConfig().kokoro.voice;
    const qp = vscode.window.createQuickPick<vscode.QuickPickItem & { voice: string }>();
    qp.placeholder = 'Pick a narration voice (moving through the list plays a preview)';
    qp.items = voices.map((v) => ({ label: v === current ? `$(check) ${v}` : v, description: describeVoice(v), voice: v }));
    qp.activeItems = qp.items.filter((i) => i.voice === current);
    let previewTimer: ReturnType<typeof setTimeout> | undefined;
    qp.onDidChangeActive(([item]) => {
      clearTimeout(previewTimer);
      tts.stop();
      if (item) {
        previewTimer = setTimeout(() => void tts.preview!('This is how I would narrate your walkthroughs.', item.voice).catch(() => undefined), 350);
      }
    });
    const picked = await new Promise<string | undefined>((resolve) => {
      qp.onDidAccept(() => resolve(qp.selectedItems[0]?.voice));
      qp.onDidHide(() => resolve(undefined));
      qp.show();
    });
    clearTimeout(previewTimer);
    tts.stop();
    qp.dispose();
    if (picked) {
      await vscode.workspace.getConfiguration('nautilus.tts').update('kokoro.voice', picked, vscode.ConfigurationTarget.Global);
    }
  }

  dispose(): void {
    this.tts.stop();
    void this.tts.dispose?.();
    void this.mcp?.close();
    void this.bridge?.stop();
    this.disposables.forEach((d) => d.dispose());
  }
}

interface DiffView {
  range?: ResolvedRange;
  files?: ChangedFile[];
  perFile?: Record<string, string>;
  focus?: FocusView[];
  /** This block opened the diff editor when the step started. */
  opened?: boolean;
  error?: string;
}

interface FocusView {
  path: string;
  side: 'old' | 'new';
  note?: string;
  status?: ChangedFile['status'];
  /** The focused lines on their side, and the matching lines on the other side. */
  loc?: ResolvedLocation;
  other?: ResolvedLocation;
  /** Where to scroll, 1-based, on the new and old side. */
  line: number;
  oldLine: number;
  label: string;
  warning?: string;
  error?: string;
}

interface RevisionView {
  say?: string;
  show?: string;
  /** Default caption / speech (from the commit). */
  caption: string;
  speech: string;
  sha?: string;
  /** The snippet in this commit (when git log -L lists it). */
  rev?: LineRevision;
  /** Without `rev`: the commit's parent. */
  parent?: string;
  subject?: string;
  author?: string;
  when?: string;
  /** The snippet as it is today (a revision without a commit). */
  today?: ResolvedLocation;
  warning?: string;
  error?: string;
}

interface HistoryView {
  snippet?: LocState;
  revisions: RevisionView[];
  current: number;
  opened?: boolean;
  error?: string;
}

/** Scroll the editors showing `uri` (e.g. a diff's modified side, which the original side follows) so `at` is centered. */
function centerOn(uri: vscode.Uri, at: vscode.Range): void {
  for (const e of vscode.window.visibleTextEditors) {
    if (e.document.uri.toString() === uri.toString()) {
      e.revealRange(at, vscode.TextEditorRevealType.InCenter);
    }
  }
}

/** A file on one side of a resolved range: the old commit, or the new one (the working tree when the range ends there). */
function sideUri(range: ResolvedRange, side: 'old' | 'new', path: string): vscode.Uri {
  return side === 'old' ? checkpointUriOf(range.from, path) : range.to ? checkpointUriOf(range.to, path) : toUri(path);
}

/** First lines of a file's hunks, for the panel preview. */
function previewLines(patch: string | undefined, max = 80): { t: string; text: string }[] {
  if (!patch) {
    return [];
  }
  const lines = patch.split('\n');
  const start = lines.findIndex((l) => l.startsWith('@@'));
  if (start < 0) {
    return [{ t: '@', text: '(binary or mode change)' }];
  }
  const body = lines.slice(start).filter((l, i, a) => !(i === a.length - 1 && l === ''));
  const out = body.slice(0, max).map((l) => ({ t: l[0] === '+' || l[0] === '-' || l[0] === '@' ? l[0] : ' ', text: l.startsWith('@@') ? l.replace(/^(@@[^@]*@@).*/, '$1') : l.slice(1) }));
  if (body.length > max) {
    out.push({ t: '@', text: `… ${body.length - max} more lines (open the diff)` });
  }
  return out;
}

const PIN_RETURN_KEY = 'nautilus.pinReturn';

/** Where the learner was before Nautilus checked out a walkthrough's commit. */
interface PinReturn {
  branch?: string;
  sha: string;
  /** Message of the stash holding their uncommitted changes. */
  stash?: string;
}

function slugify(title: string): string {
  return (
    title
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 60) || 'task'
  );
}

async function exists(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.stat(uri);
    return true;
  } catch {
    return false;
  }
}

function checkpointUriOf(commit: string, path: string): vscode.Uri {
  return vscode.Uri.from({ scheme: CHECKPOINT_SCHEME, path: `/${commit}/${path}` });
}

function describeLoc(loc: { path: string; symbol?: string; match?: string; lines?: [number, number] }): string {
  if (loc.symbol) {
    return `${loc.path} › ${loc.symbol}`;
  }
  if (loc.lines) {
    return `${loc.path}:${loc.lines[0]}-${loc.lines[1]}`;
  }
  return loc.path;
}

const SECRET_PASSWORD = 'nautilus.opencode.password';

function linkKey(file: string): string {
  return `nautilus.link:${file}`;
}

/** Kokoro voice ids encode language and gender: af_heart = American English, female. */
function describeVoice(id: string): string {
  const lang: Record<string, string> = {
    a: 'American English', b: 'British English', e: 'Spanish', f: 'French', h: 'Hindi', i: 'Italian', j: 'Japanese', p: 'Brazilian Portuguese', z: 'Mandarin',
  };
  const m = /^([a-z])([fm])_/.exec(id);
  return m ? `${lang[m[1]] ?? m[1]} · ${m[2] === 'f' ? 'female' : 'male'}` : '';
}

function readPolicy(): NotifyPolicy {
  const user = vscode.workspace.getConfiguration('nautilus.opencode').get<Partial<NotifyPolicy>>('notify') ?? {};
  return { ...DEFAULT_POLICY, ...user };
}

let controller: Controller | undefined;

export function activate(ctx: vscode.ExtensionContext): { session: Session } {
  controller = new Controller(ctx);
  ctx.subscriptions.push(controller);
  return { session: controller.session };
}

export function deactivate(): void {
  controller?.dispose();
  controller = undefined;
}
