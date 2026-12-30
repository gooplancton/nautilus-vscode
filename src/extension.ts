import MarkdownIt from 'markdown-it';
import * as vscode from 'vscode';
import { McpHost, RunningMcpServer, startMcpServer } from './core/mcpServer';
import {
  Command,
  ExerciseCommand,
  Location,
  NormalizedStep,
  NormalizedWalkthrough,
  SayCommand,
  WalkthroughValidationError,
  kindOf,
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
import { captionIdentifiers, sayToSpeech } from './core/speech';
import {
  Effects,
  Expanded,
  HistorySource,
  Player,
  SCENE_KINDS,
  applyScene,
  expandCommands,
  lintWalkthrough,
  spokenLines,
} from './core/player';
import { Stage } from './vscode/stage';
import { NarrationFocus, findWords } from './vscode/focus';
import { partsView } from './core/parts';
import { PinView, pinView, shortSha, walkthroughPaths } from './core/pin';
import { runKokoroSetup } from './vscode/kokoroSetup';
import { CHECKPOINT_SCHEME, ChangeDecorations, CheckpointContentProvider, openStepDiff } from './vscode/changes';
import { GitCheckpoints } from './task/checkpoints';
import { CallNode, ReplayHost, TaskHost, finalChange, requireWorkingReplay } from './core/tools';
import { ReplayFile, allWrites, remaining, runWrites, screenLines, writesBefore, writesIn } from './core/replay';
import { REPLAY_SCHEME, ReplayEditor } from './vscode/replay';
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

  /** Replays: the documents being typed. */
  private readonly replayEditor: ReplayEditor;
  /** Why the loaded replay can't be shown. */
  private replayError?: string;
  /** Renders player scenes in the editor. */
  private readonly stage: Stage;
  /** Plays the current step's commands. */
  private readonly player: Player;
  /** The current step's expanded commands. */
  /** An agent's discussion commands are playing. */
  private asidePlaying = false;
  private progressTimer?: ReturnType<typeof setTimeout>;
  private activation = 0;
  private lastWalkthrough?: NormalizedWalkthrough;
  private files: string[] = [];
  private readonly changeDecorations = new ChangeDecorations();
  private readonly narrationFocus = new NarrationFocus();
  /** The learner switched the spotlight off for this step. */
  private spotlightOff = false;
  private checkpoints?: GitCheckpoints;
  private gitReady = false;
  private gitInit: Promise<void> = Promise.resolve();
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
    const git = () => (this.gitReady ? this.checkpoints : undefined);
    this.replayEditor = new ReplayEditor(git, () => vscode.workspace.getConfiguration('nautilus.replay').get('typingSpeed', 140));
    this.stage = new Stage(this.spotlight, git, this.replayEditor, (m) => this.log(m));
    this.player = new Player(this.effects());
    this.disposables.push(
      this.out,
      this.spotlight,
      this.changeDecorations,
      this.narrationFocus,
      vscode.workspace.registerTextDocumentContentProvider(CHECKPOINT_SCHEME, new CheckpointContentProvider(() => this.checkpoints)),
      this.replayEditor,
      vscode.workspace.registerTextDocumentContentProvider(REPLAY_SCHEME, this.replayEditor),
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
    this.session.onProgress(() => this.scheduleProgressWrite());
    this.session.onDiscussion((stepId, entry) => {
      if (stepId === this.session.currentStep?.id && entry.do?.length) {
        void this.runAside(entry.do);
      }
    });
    this.session.onChange((kind) => {
      if (kind === 'activate') {
        void this.activateStep();
      } else {
        this.render();
      }
      this.scheduleTaskSave();
    });
    this.gitInit = this.initGit().catch((e) => this.log(`git: ${String(e)}`));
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
    if (origin === 'agent') {
      await requireWorkingReplay(this, wt);
    }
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
    // Learning walkthroughs are pinned to the commit they describe (tasks and replays have their own versions).
    if (!wt.task && !wt.replay && (opts.repin || !wt.commit) && this.gitReady) {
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

  /** Replays need git (the change is frozen as commits); undefined otherwise. */
  get replay(): ReplayHost | undefined {
    return this.gitReady ? this.replayEditor : undefined;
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
    const all = e.document.getText(sel);
    const selected = all.length > 4000 ? `${all.slice(0, 4000)}…` : all;
    const replayed = this.replayEditor.fileOf(e.document.uri);
    if (replayed) {
      const at = this.selectionInReplay(replayed, sel);
      return {
        activeFile: replayed.path,
        inReplay: 'the file as it stands at this point of the replay; line numbers are those of the finished file',
        selection: sel.isEmpty ? { cursorLine: at.lines?.[0] } : { lines: at.lines, text: selected },
      };
    }
    return {
      activeFile: toRelative(e.document.uri),
      languageId: e.document.languageId,
      visibleLines: e.visibleRanges.map((r) => [r.start.line + 1, r.end.line + 1]),
      selection: sel.isEmpty
        ? { cursorLine: sel.active.line + 1 }
        : { lines: [sel.start.line + 1, sel.end.line + 1], text: selected },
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

  private replayReady: Promise<void> = Promise.resolve();

  private async openReplay(wt: NormalizedWalkthrough | undefined): Promise<void> {
    try {
      if (wt?.replay) {
        await this.gitInit;
      }
      await this.replayEditor.use(wt?.replay);
    } catch (e) {
      this.replayError = (e as Error).message;
      this.log(`Replay: ${this.replayError}`);
    }
  }

  private async activateStep(): Promise<void> {
    const token = ++this.activation;
    this.player.stop();
    this.cancelSleep();
    this.narrationFocus.clear();
    if (this.spotlightOff) {
      // Back on for every new step.
      this.spotlightOff = false;
      this.spotlight.setEnabled(true);
      this.narrationFocus.setEnabled(true);
    }

    const wt = this.session.walkthrough;
    void vscode.commands.executeCommand('setContext', 'nautilus.active', !!wt);
    const wtChanged = wt !== this.lastWalkthrough;
    if (wtChanged) {
      this.lastWalkthrough = wt;
      this.stage.reset();
      this.replayError = undefined;
      this.replayReady = this.openReplay(wt);
      if (wt) {
        this.panel.reveal();
        void this.maybeOfferKokoro();
        for (const l of lintWalkthrough(wt)) {
          this.log(`Style: ${l}`);
        }
      }
      this.pin = undefined;
      void this.refreshPin();
      // A link belongs to a walkthrough. Agent loads re-link right after (the
      // calling session claims it); learner loads restore the remembered link.
      const stored = wt && this.pendingUserLoad && this.session.filePath ? this.storedLink(this.session.filePath) : undefined;
      void this.bridge?.setLink(stored, { announce: !!stored });
    }
    this.pendingUserLoad = false;
    this.stage.newStep();
    const step = this.session.currentStep;
    if (!wt || !step) {
      this.player.load([], 0);
      this.spotlight.clear();
      this.render();
      return;
    }
    for (const [i, c] of step.do.entries()) {
      if (kindOf(c) === 'exercise') {
        await this.exercises.snapshot(`${step.id}/${i}`, (c as ExerciseCommand).exercise.files);
      }
    }
    await this.replayReady;
    let list: Expanded[];
    try {
      list = await expandCommands(step.do, this.historySource());
    } catch (e) {
      this.log(`Couldn't prepare the step: ${(e as Error).message}`);
      list = [];
    }
    if (token !== this.activation) {
      return; // the learner moved on meanwhile
    }
    this.player.load(list, this.session.revealedIn(step), wt.replay && writesBefore(wt, step));

    // Guided task step: mark its change in the editor.
    const change = step.task?.change;
    const live = ['awaiting_review', 'your_turn', 'agent_reviewing'].includes(step.task?.status ?? '');
    this.changeDecorations.set(live ? change?.files : undefined);
    if (step.task?.status === 'your_turn') {
      this.refreshLiveChange();
    }
    this.render();
    await this.player.enter({ autoplay: vscode.workspace.getConfiguration('nautilus.tts').get('autoplay', true) });
    if (token !== this.activation) {
      return;
    }
    if (!list.length && live && change) {
      await this.showTaskChange(step);
    }
    this.prefetchNarration(wtChanged);
  }

  /** Player effects: render scenes, speak, wait. */
  private effects(): Effects {
    return {
      scene: async (scene) => {
        await this.stage.render(scene);
        const step = this.session.currentStep;
        if (step && !scene.highlights.length && !scene.area && ['awaiting_review', 'your_turn', 'agent_reviewing'].includes(step.task?.status ?? '')) {
          await this.showTaskChange(step);
        }
      },
      say: (cmd) => this.say(cmd),
      write: (before, after) => {
        this.narrationFocus.clear();
        return this.stage.write(before, after);
      },
      stopSpeech: () => {
        this.replayEditor.cancel();
        this.tts.stop();
        this.cancelSleep();
        this.narrationFocus.clear();
      },
      wait: (ms) => this.sleep(ms),
      changed: () => {
        const step = this.session.currentStep;
        if (step) {
          this.session.markRevealed(step, this.player.revealed, this.player.revealed >= this.player.length);
        }
        this.render();
      },
    };
  }

  /** A live guided-task change is the spotlight when the step's commands light nothing. */
  private async showTaskChange(step: NormalizedStep): Promise<void> {
    const change = step.task?.change;
    if (!change) {
      return;
    }
    const targets: ResolvedLocation[] = [];
    for (const f of change.files) {
      if (f.status !== 'deleted') {
        for (const [a, b] of f.addedRanges ?? []) {
          targets.push(linesAt(toUri(f.path), f.path, [a, b]));
        }
      }
    }
    if (targets.length) {
      this.spotlight.spotlight(targets, 0.3);
      await this.spotlight.reveal(targets[0]);
    }
  }

  /** Speak one say command (or wait a reading delay without a voice), following the code it talks about. */
  private async say(cmd: SayCommand): Promise<void> {
    this.saying = cmd;
    void this.followCode(cmd);
    try {
      if (this.tts.name === 'off') {
        const words = (cmd.show ?? cmd.say).length;
        await this.sleep(Math.max(1500, words * 60));
      } else {
        await this.tts.speak([sayToSpeech(cmd.say)]);
      }
    } finally {
      if (this.saying === cmd) {
        this.saying = undefined;
        this.narrationFocus.clear();
      }
    }
  }

  /** The sentence being spoken. */
  private saying?: SayCommand;

  private sleepCancel?: () => void;

  /** A delay that ends early when playback stops. */
  private sleep(ms: number): Promise<void> {
    this.cancelSleep();
    return new Promise((resolve) => {
      const t = setTimeout(done, ms);
      const self = this;
      function done() {
        clearTimeout(t);
        if (self.sleepCancel === done) {
          self.sleepCancel = undefined;
        }
        resolve();
      }
      this.sleepCancel = done;
    });
  }

  private cancelSleep(): void {
    this.sleepCancel?.();
  }

  /** The reading cursor: what the sentence talks about, highlighted while it's spoken. */
  private async followCode(cmd: SayCommand): Promise<void> {
    const mode = vscode.workspace.getConfiguration('nautilus.narration').get<'auto' | 'authored' | 'off'>('followCode', 'auto');
    if (mode === 'off') {
      return;
    }
    if (this.stage.writing) {
      await this.stage.writing; // the code it talks about is still being typed
      if (this.saying !== cmd) {
        return;
      }
    }
    if (cmd.at) {
      const loc = await this.stage.resolveFocus(cmd.at);
      if (loc && this.saying === cmd) {
        this.narrationFocus.show(loc.uri, [loc.range], 'lines');
      }
      return;
    }
    const groups = mode === 'auto' ? captionIdentifiers(cmd.show ?? '') : [];
    if (!groups.length) {
      return;
    }
    for (const scope of this.stage.scopes()) {
      const doc = await vscode.workspace.openTextDocument(scope.uri);
      const words = findWords(doc, scope.range, groups);
      if (words.length && this.saying === cmd) {
        this.narrationFocus.show(scope.uri, words, 'words');
        return;
      }
    }
  }

  /** Run an agent's discussion commands now (an aside: the step's own scene comes back on Next). */
  private async runAside(cmds: Command[]): Promise<void> {
    const token = this.activation;
    await this.haltPlayer();
    let scene = this.player.scene;
    this.asidePlaying = true;
    this.render();
    try {
      for (const c of cmds) {
        if (token !== this.activation || !this.asidePlaying) {
          return;
        }
        const k = kindOf(c);
        if (SCENE_KINDS.has(k)) {
          scene = applyScene(scene, c);
          await this.stage.render(scene);
        } else if (k === 'say') {
          await this.say(c as SayCommand);
        } else if (k === 'wait') {
          await this.sleep((c as { wait: number }).wait);
        }
      }
    } finally {
      this.asidePlaying = false;
      this.render();
    }
  }

  /** Stop playing; a half-typed block is completed at once. */
  private async haltPlayer(): Promise<void> {
    const typing = !!this.stage.writing;
    this.player.stop();
    if (typing) {
      await this.stage.render(this.player.scene);
    }
  }

  private historySource(): HistorySource | undefined {
    const cp = this.checkpoints;
    if (!cp || !this.gitReady) {
      return undefined;
    }
    return {
      lines: async (at) => {
        const r = await resolveLocation(at);
        return [r.range.start.line + 1, r.range.end.line + 1];
      },
      lineHistory: (p, l) => cp.lineHistory(p, l),
      resolveCommit: (r) => cp.resolveCommit(r),
      commitInfo: async (sha) => (await cp.resolveRange(sha).catch(() => undefined))?.commits[0],
    };
  }

  /** Write `reached` and the discussions into the walkthrough file (only those fields). */
  private scheduleProgressWrite(): void {
    clearTimeout(this.progressTimer);
    this.progressTimer = setTimeout(() => void this.writeProgress().catch((e) => this.log(`Couldn't save progress: ${(e as Error).message}`)), 800);
  }

  private async writeProgress(): Promise<void> {
    const wt = this.session.walkthrough;
    const file = this.session.filePath;
    if (!wt || !file || wt.task) {
      return; // guided tasks save the whole file themselves
    }
    const uri = toUri(file);
    const raw = JSON.parse(Buffer.from(await vscode.workspace.fs.readFile(uri)).toString('utf8')) as {
      reached?: unknown;
      replay?: { comments?: unknown };
      steps?: { id?: string; discussion?: unknown }[];
    };
    const before = JSON.stringify(raw);
    if (wt.reached) {
      raw.reached = wt.reached;
    }
    if (raw.replay && wt.replay?.comments) {
      raw.replay.comments = wt.replay.comments;
    }
    for (const st of raw.steps ?? []) {
      const live = wt.steps.find((x) => x.id === st.id);
      if (live?.discussion?.length) {
        st.discussion = live.discussion;
      }
    }
    const after = JSON.stringify(raw, null, 2);
    if (JSON.stringify(raw) !== before) {
      await vscode.workspace.fs.writeFile(uri, Buffer.from(`${after}\n`, 'utf8'));
    }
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
    const upcoming: typeof wt.steps = [step];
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
      const sentences = st ? spokenLines(st.do) : [];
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

  /** Next / Back inside the step first (beats), then across steps. */
  private async navigate(target: 'next' | 'prev' | number): Promise<void> {
    const s = this.session;
    if (!s.walkthrough?.steps.length) {
      return;
    }
    this.asidePlaying = false;
    if (target === 'next' && (await this.player.next())) {
      return;
    }
    if (target === 'prev' && (await this.player.back())) {
      return;
    }
    if (typeof target === 'number' && s.isHidden(target)) {
      return; // not reached yet
    }
    const finishing = target === 'next' && this.positionModel().isLast;
    s.goto(target, 'user');
    if (finishing) {
      const drafts = s.draftComments.length;
      if (drafts) {
        const pick = await vscode.window.showInformationMessage(`That was the whole replay. You have ${drafts} comment${drafts > 1 ? 's' : ''} your agent hasn't seen yet.`, 'Send Review');
        if (pick && s.draftComments.length) {
          s.sendReview();
        }
        return;
      }
      void vscode.window.showInformationMessage(`🎉 You finished "${s.walkthrough.title}".`);
    }
  }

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
      if (wt?.commit && !wt.task && !wt.replay) {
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

  private stopSpeaking(): void {
    this.asidePlaying = false;
    void this.haltPlayer();
    this.cancelSleep();
    this.tts.stop();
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
    const replayed = step && this.replayedWrites(step);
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
      hasSpotlight: this.spotlight.hasFocus || !!this.stage.lit.length || !!this.stage.area,
      steps: wt.steps.map((st, i) => ({
        partStart: partsModel?.boundaries.includes(i),
        index: i,
        title: st.detour ? `↪ ${st.detour.title}: ${st.title}` : st.title,
        complete: s.isStepComplete(st),
        hidden: s.isHidden(i),
        detour: !!st.detour,
        ephemeral: st.ephemeral,
        status: st.task?.status,
      })),
      stepComplete: step ? s.isStepComplete(step) : true,
      notices: s.notices.map((n) => ({ id: n.id, kind: n.kind, text: n.text, detourId: n.detourId })),
      offers: step && !step.detour
        ? s.detours().filter((d) => d.from === step.id).map((d) => ({ id: d.id, title: d.title, count: d.stepIds.length, kept: d.kept, question: d.question }))
        : [],
      task: wt.task && {
        phase: wt.task.phase,
        openDecisions: s.task.openDecisions().map((d) => d.id),
        git: this.gitReady,
        steps: s.task.buildSteps().map((st) => ({ id: st.id, title: st.title, author: st.task!.author ?? 'agent', status: st.task!.status, summaryHtml: ri(st.task!.summary ?? '') })),
        prDescription: wt.task.prDescription,
      },
      play: step && this.playModel(),
      replay: wt.replay && this.replayModel(wt),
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
        problems: [...(this.replayError ? [this.replayError] : []), ...this.stage.problems],
        transcript: this.player.list.slice(0, this.player.revealed).flatMap((e, i) => {
          const m = e.kind === 'write' ? replayed?.get(i) : this.commandModel(step, e, i);
          return m ? [m] : [];
        }),
        discussion: (step.discussion ?? []).map((d, n) => {
          const q = d.questionId ? s.questions.find((x) => x.id === d.questionId) : undefined;
          return {
            n,
            from: d.from,
            html: d.from === 'agent' ? r(d.text) : undefined,
            text: d.from === 'you' ? d.text : undefined,
            canShow: !!d.do?.length,
            waiting: d.from === 'you' && q && q.answer === undefined && !q.detourId ? (q.wantsDetour ? 'detour' : 'answer') : undefined,
            detour: d.from === 'you' && q?.detourId ? { id: q.detourId, title: s.detour(q.detourId)?.title } : undefined,
          };
        }),
      },
    });
  }

  /** Transcript rows of a step's `write` commands, by command index. */
  private replayedWrites(step: NormalizedStep) {
    const wt = this.session.walkthrough;
    const out = new Map<number, { type: 'write'; i: number; path: string; label: string; added: number; removed: number; lines?: [number, number]; noteHtml?: string; error?: string }>();
    if (!wt?.replay) {
      return out;
    }
    const before = writesBefore(wt, step);
    const { results } = runWrites(this.replayEditor.files ?? new Map(), [...before, ...writesIn(step.do)]);
    let n = before.length;
    this.player.list.forEach((e, i) => {
      if (e.kind !== 'write') {
        return;
      }
      const r = results[n++];
      const { note } = (e.cmd as { write: { note?: string } }).write;
      if (r) {
        out.set(i, {
          type: 'write',
          i,
          path: r.path,
          label: `${r.path}${r.lines ? `:${r.lines[0]}${r.lines[1] > r.lines[0] ? `-${r.lines[1]}` : ''}` : ''}`,
          added: r.adds.length,
          removed: r.dels.length,
          lines: r.lines,
          noteHtml: note && this.md.renderInline(note),
          error: r.error,
        });
      }
    });
    return out;
  }

  private replayModel(wt: NormalizedWalkthrough) {
    const { files } = this.replayEditor;
    const atEnd = this.positionModel().isLast && this.player.done;
    return {
      inferred: wt.replay!.reasons === 'inferred',
      label: wt.replay!.label,
      atEnd,
      comments: (wt.replay!.comments ?? []).map((c) => ({
        id: c.id,
        where: c.path ? `${c.path}${c.lines ? `:${c.lines[0]}${c.lines[1] > c.lines[0] ? `-${c.lines[1]}` : ''}` : ''}` : (wt.steps.find((x) => x.id === c.step)?.title ?? 'General'),
        text: c.text,
        sent: !!c.sent,
      })),
      notShown: atEnd && files ? remaining(files, runWrites(files, allWrites(wt)).applied) : [],
    };
  }

  /** Comment on a written block (`i`: its place in the transcript), or on the whole step. */
  private comment(text: string, i?: number): void {
    const step = this.session.currentStep;
    if (!step) {
      return;
    }
    const w = i === undefined ? undefined : this.replayedWrites(step).get(i);
    const file = w && this.replayEditor.files?.get(w.path);
    // Typed lines sit next to each other, or around unchanged ones; quote the finished code they span.
    const code = file && w.lines ? file.newText.split('\n').slice(w.lines[0] - 1, w.lines[1]).join('\n') : undefined;
    this.session.addComment({ step: step.id, path: w?.path, lines: w?.lines, code: code && clipCode(code), text });
  }

  /** The selected lines of a replayed file, in the finished file's numbering (unknown while a block is being typed). */
  private selectionInReplay(file: ReplayFile, { start, end }: vscode.Selection): { lines?: [number, number]; code?: string } {
    const last = end.character === 0 && end.line > start.line ? end.line : end.line + 1;
    return this.stage.writing ? {} : screenLines(file, this.replayEditor.applied, [start.line + 1, last]);
  }

  /** Comment on the lines selected in a replayed file. */
  private async commentOnSelection(): Promise<void> {
    const e = vscode.window.activeTextEditor;
    const file = e && this.replayEditor.fileOf(e.document.uri);
    const step = this.session.currentStep;
    if (!e || !file || !step) {
      void vscode.window.showInformationMessage('Select code in a file that is being replayed first.');
      return;
    }
    const at = this.selectionInReplay(file, e.selection); // before stopping: completing a half-typed block moves the lines
    const code = at.code ?? e.document.getText(e.selection);
    await this.haltPlayer();
    const text = await vscode.window.showInputBox({ prompt: `Comment on ${file.path}${at.lines ? `:${at.lines[0]}-${at.lines[1]}` : ''}`, placeHolder: 'What should change, or what is unclear?', ignoreFocusOut: true });
    if (text?.trim()) {
      this.session.addComment({ step: step.id, path: file.path, lines: at.lines, code: clipCode(code), text });
    }
  }

  /** Go back to the code a comment is about. */
  private async showComment(id: string): Promise<void> {
    const c = this.session.walkthrough?.replay?.comments?.find((x) => x.id === id);
    const version = this.replayEditor.version;
    if (!c?.path || !version) {
      return;
    }
    await this.haltPlayer();
    const uri = checkpointUriOf(version, c.path);
    if (c.lines) {
      await this.spotlight.reveal(linesAt(uri, c.path, c.lines));
    } else {
      await vscode.window.showTextDocument(uri, { preview: true, viewColumn: codeColumn() });
    }
    this.stage.newStep(); // the next render brings the replay back
  }

  /** Playback state for the panel: what is spoken, and what Next / Play do. */
  private playModel() {
    const p = this.player;
    const s = this.session;
    const step = s.currentStep!;
    const d = step.detour && this.detourModel(step.detour.id);
    const pos = this.positionModel();
    const complete = s.isStepComplete(step);
    let next: string;
    if (!p.done) {
      const stop = p.stoppedAt;
      const label = stop?.kind === 'pause' ? (stop.cmd as { pause: true | string }).pause : undefined;
      next = p.playing ? 'Skip ›' : typeof label === 'string' ? label : p.position === 0 ? 'Start ›' : 'Continue ›';
    } else if (d) {
      next = d.position === d.count ? 'Done ↩' : complete ? 'Next step ›' : 'Skip step ›';
    } else {
      next = pos.isLast ? 'Finish ✓' : complete ? 'Next step ›' : 'Skip step ›';
    }
    const speaking = p.speakingAt !== undefined ? p.list[p.speakingAt] : undefined;
    return {
      playing: p.playing || this.asidePlaying,
      aside: this.asidePlaying,
      speakingAt: p.speakingAt,
      position: p.position,
      done: p.done,
      empty: !p.length,
      beat: p.beat,
      beats: p.beats,
      next,
      voice: this.tts.name !== 'off',
      nodes: speaking && (speaking.cmd as SayCommand).nodes,
    };
  }

  /** One transcript row for a revealed command (scene commands become small chips). */
  private commandModel(step: NormalizedStep, e: Expanded, i: number): Record<string, unknown> | undefined {
    const s = this.session;
    const r = (text: string | undefined) => (text ? this.md.render(text) : undefined);
    const ri = (text: string) => this.md.renderInline(text);
    const index = e.top;
    const c = e.cmd as Record<string, any>;
    switch (e.kind) {
      case 'open': {
        const o = c.open;
        const where = o.diff ? `${o.path ? `${o.path} · ` : ''}${o.diff}` : `${o.path}${o.commit ? ` @ ${o.commit.slice(0, 7)}` : ''}`;
        return {
          type: 'open',
          i,
          label: `${where}${anchorLabel(o)}`,
          diff: !!o.diff,
          noteHtml: o.note ? ri(o.note) : undefined,
          meta: e.meta && { ...e.meta },
        };
      }
      case 'highlight':
      case 'spotlight': {
        if (step.do[e.top] && kindOf(step.do[e.top]) !== e.kind) {
          return undefined; // part of a trace/history: its header chip says it all
        }
        const h = c[e.kind];
        const color = e.kind === 'spotlight' ? 'area' : (h.color ?? 'focus');
        return { type: 'highlight', i, color, label: `${h.path ? h.path : ''}${anchorLabel(h)}` || 'code', noteHtml: h.note ? ri(h.note) : undefined };
      }
      case 'say':
        return { type: 'say', i, html: ri(c.show ?? c.say) };
      case 'pause':
        return { type: 'pause', i };
      case 'markdown':
        return { type: 'markdown', i, html: r(c.markdown) };
      case 'diagram': {
        const b = c.diagram;
        return { type: 'diagram', i, index, mermaid: b.mermaid, captionHtml: r(b.caption), links: Object.keys(b.links ?? {}) };
      }
      case 'run':
        return { type: 'run', i, index, label: c.run.label, command: c.run.command };
      case 'quiz': {
        const b = c.quiz;
        const p = s.quizProgress(step.id, index);
        return {
          type: 'quiz',
          i,
          index,
          kind: b.kind ?? 'single',
          questionHtml: r(b.question),
          options: (b.options ?? []).map((o: { text: string; explain?: string; correct?: boolean }) => ({
            html: ri(o.text),
            explainHtml: p ? r(o.explain) : undefined,
            correct: p ? !!o.correct : undefined, // don't leak answers before answering
          })),
          answerHtml: p?.status === 'graded' ? r(b.answer) : undefined,
          progress: p && { ...p, feedbackHtml: r(p.feedback) },
        };
      }
      case 'exercise': {
        const b = c.exercise;
        const p = s.exerciseProgress(step.id, index);
        const hints: string[] = b.hints ?? [];
        return {
          type: 'exercise',
          i,
          index,
          promptHtml: r(b.prompt),
          files: b.files ?? [],
          grading: b.grading ?? 'agent',
          hintsHtml: hints.slice(0, p.hintsShown).map((x) => r(x)),
          hasMoreHints: p.hintsShown < hints.length,
          canRevealSolution: !!b.solution && !p.solutionShown && (p.attempts > 0 || p.hintsShown >= hints.length),
          solutionHtml: p.solutionShown ? r(b.solution) : undefined,
          progress: { ...p, feedbackHtml: r(p.feedback) },
        };
      }
      case 'decision': {
        const b = c.decision;
        const a = s.task.decision(b.id);
        return {
          type: 'decision',
          i,
          index,
          id: b.id,
          questionHtml: r(b.question),
          options: b.options.map((o: { label: string; detail?: string; recommended?: boolean }) => ({ label: o.label, detailHtml: r(o.detail), recommended: !!o.recommended })),
          allowOther: b.allowOther !== false,
          answer: a && { choice: a.choice, comment: a.comment },
          locked: step.id === PLAN_STEP_ID && this.session.walkthrough?.task?.phase !== 'planning',
        };
      }
      default:
        return undefined; // clear, scroll, wait: nothing to show
    }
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
      case 'nav':
        return this.navigate(m.target);
      case 'seek':
        this.asidePlaying = false;
        return this.player.seek(m.i, true);
      case 'play':
        this.asidePlaying = false;
        return this.player.done ? this.player.seek(0, true) : this.player.play();
      case 'showAside': {
        const cmds = step?.discussion?.[m.entry]?.do;
        return cmds ? this.runAside(cmds) : undefined;
      }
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
      case 'speak':
        return this.player.replayBeat();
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
        const c = step.do[m.block];
        const files = kindOf(c) === 'exercise' ? (c as ExerciseCommand).exercise.files : undefined;
        const diff = await this.exercises.diff(`${step.id}/${m.block}`, files);
        s.submitExercise(step.id, m.block, diff, m.note);
        return;
      }
      case 'hint':
        return step && s.revealHint(step.id, m.block);
      case 'solution':
        return step && s.revealSolution(step.id, m.block);
      case 'runCommand': {
        const c = step?.do[m.block];
        if (c && kindOf(c) === 'run') {
          const r = (c as { run: { command: string; cwd?: string } }).run;
          this.runInTerminal(r.command, r.cwd);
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
      case 'toggleSpotlight':
        this.toggleSpotlight();
        return;
      case 'diagramNode': {
        const c = step?.do[m.block];
        const loc = c && kindOf(c) === 'diagram' ? (c as { diagram: { links?: Record<string, Location> } }).diagram.links?.[m.node] : undefined;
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
      case 'stopToComment':
        this.stopSpeaking();
        return;
      case 'comment':
        this.comment(m.text, m.i);
        return;
      case 'removeComment':
        s.removeComment(m.id);
        return;
      case 'showComment':
        return this.showComment(m.id);
      case 'sendReview':
        s.sendReview(m.note);
        return;
      case 'copyReviewPrompt':
        await vscode.env.clipboard.writeText('I sent review comments on your Nautilus replay. Call the nautilus wait_for_event tool with timeoutSeconds 0 to get them, then go through every comment: make the changes I ask for in the code, and answer here where I ask a question or you disagree.');
        void vscode.window.showInformationMessage('Prompt copied. Paste it into your agent.');
        return;
      case 'openReplayDiff': {
        const r = s.walkthrough?.replay;
        if (r) {
          await vscode.commands.executeCommand('vscode.diff', checkpointUriOf(r.from, m.path), checkpointUriOf(r.to, m.path), `${m.path} (not in the replay)`, { preview: true, viewColumn: codeColumn() });
          this.stage.newStep();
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
      const what = step.do[block] && kindOf(step.do[block]) === 'exercise' ? 'exercise' : 'quiz answer';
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
    reg('nautilus.replayNarration', () => this.session.walkthrough && this.player.replayBeat());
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
      const file = e && this.replayEditor.fileOf(e.document.uri);
      const lines = e && (file ? this.selectionInReplay(file, e.selection).lines : [e.selection.start.line + 1, e.selection.end.line + 1]);
      const where = e && !e.selection.isEmpty ? ` (about ${file?.path ?? toRelative(e.document.uri)}${lines ? `:${lines[0]}-${lines[1]}` : ''}${file ? ', as replayed' : ''})` : '';
      const text = await vscode.window.showInputBox({ prompt: `Ask your agent${where}` });
      if (text) {
        this.session.ensureLive();
        this.session.ask(text + where);
        this.panel.reveal();
      }
    });
    reg('nautilus.commentOnSelection', () => this.commentOnSelection());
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
        { label: 'nautilus-replay', description: 'replays: watch a finished change being rebuilt, with the reasoning', picked: true },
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

/** A quote short enough for a message. */
function clipCode(code: string): string {
  const l = code.split('\n');
  return l.length > 30 ? [...l.slice(0, 30), `… (${l.length - 30} more lines)`].join('\n') : code;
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

/** " › symbol", " "match"", ":3-9" or "". */
function anchorLabel(a: { symbol?: string; match?: string; lines?: [number, number] }): string {
  return a.symbol ? ` › ${a.symbol}` : a.match ? ` “${a.match.length > 40 ? `${a.match.slice(0, 40)}…` : a.match}”` : a.lines ? `:${a.lines[0]}-${a.lines[1]}` : '';
}
