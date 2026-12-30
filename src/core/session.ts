/**
 * Walkthrough session: the pure (vscode-free) state machine shared by the
 * player UI and the MCP server. The VS Code layer subscribes to `onChange`
 * and performs side effects (spotlight, narration, panel rendering).
 *
 * Main path vs detours: steps carrying `detour` are optional side trips
 * placed right after the main-path step they branch from. Next/Back on the
 * main path skip them; taking one walks through it and returns the learner
 * to where they were.
 */
import { EventQueue } from './events';
import { TaskOps } from './task';
import {
  CommandKind,
  DISCUSSION_KINDS,
  DiscussionEntry,
  Exercise,
  NormalizedStep,
  NormalizedWalkthrough,
  Quiz,
  Reached,
  ReplayComment,
  WalkthroughValidationError,
  kindOf,
  parseCommands,
  parseStep,
} from './schema';

export type Origin = 'user' | 'agent';

export interface QuizProgress {
  status: 'answered' | 'awaiting-grade' | 'graded';
  selected?: number[];
  text?: string;
  correct?: boolean;
  feedback?: string;
}

export interface ExerciseProgress {
  status: 'todo' | 'submitted' | 'passed' | 'failed' | 'done';
  attempts: number;
  hintsShown: number;
  solutionShown: boolean;
  feedback?: string;
}

export interface Question {
  id: string;
  stepId?: string;
  text: string;
  /** The learner asked for the answer as a detour. */
  wantsDetour?: boolean;
  answer?: string;
  /** Detour built to answer it. */
  detourId?: string;
}

/** Something the agent did that the learner should notice. */
export interface Notice {
  id: string;
  kind: 'detour' | 'updated' | 'added';
  text: string;
  detourId?: string;
  stepId?: string;
}

export interface DetourSummary {
  id: string;
  title: string;
  from: string;
  question?: string;
  stepIds: string[];
  /** Saved with the walkthrough (otherwise dropped on save). */
  kept: boolean;
}

export interface AddDetourInput {
  title: string;
  steps: unknown[];
  /** Main-path step to branch from. Defaults to where the question was asked, else the current step. */
  afterStep?: string;
  questionId?: string;
  /** Short answer shown under the question. */
  answer?: string;
  /** Keep it in the walkthrough file for future learners. Default false. */
  keep?: boolean;
  /** offer (default): the learner decides; now: take them there immediately. */
  navigate?: 'offer' | 'now';
}

/**
 * `activate`: the current step changed (or its content was replaced) — re-run
 * side effects. `render`: only progress/UI state changed.
 */
export type ChangeKind = 'activate' | 'render';

export type StepTarget = number | string | 'next' | 'prev' | 'first' | 'last';

export type InsertPosition = 'end' | 'after_current' | 'before_current' | number;

const MAX_NOTICES = 5;

export class Session {
  readonly events = new EventQueue();

  /** Guided-task operations (writing new code step by step). */
  readonly task: TaskOps = new TaskOps({
    wt: () => this.wt,
    start: (wt) => this.load(wt, { origin: 'agent' }),
    show: (id) => {
      this.detourReturn = undefined;
      this.moveTo(this.indexOf(id), 'agent');
    },
    emit: (k) => this.emit(k),
    push: (e) => this.events.push(e),
    currentStepId: () => this.currentStep?.id,
  });

  private wt: NormalizedWalkthrough | undefined;
  private _filePath: string | undefined;
  private _index = 0;
  /** Step id to return to when leaving the current detour. */
  private detourReturn: string | undefined;
  private quiz = new Map<string, QuizProgress>();
  private exercise = new Map<string, ExerciseProgress>();
  private _questions: Question[] = [];
  private _notices: Notice[] = [];
  private seq = 0;
  private listeners = new Set<(kind: ChangeKind) => void>();
  private progressListeners = new Set<() => void>();
  private discussionListeners = new Set<(stepId: string, entry: DiscussionEntry) => void>();
  /** Steps played to their end this session. */
  private seenAll = new Set<string>();
  /** How far detour steps were played (not persisted). */
  private detourRevealed = new Map<string, number>();

  /** `reached` or a discussion changed: worth writing to the walkthrough file. */
  onProgress(fn: () => void): () => void {
    this.progressListeners.add(fn);
    return () => this.progressListeners.delete(fn);
  }

  /** An agent entry with commands was added to a discussion: run them. */
  onDiscussion(fn: (stepId: string, entry: DiscussionEntry) => void): () => void {
    this.discussionListeners.add(fn);
    return () => this.discussionListeners.delete(fn);
  }

  private progressed(): void {
    for (const fn of this.progressListeners) {
      fn();
    }
  }

  onChange(fn: (kind: ChangeKind) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  private emit(kind: ChangeKind): void {
    for (const fn of this.listeners) {
      fn(kind);
    }
  }

  // ---------------------------------------------------------------- getters

  get walkthrough(): NormalizedWalkthrough | undefined {
    return this.wt;
  }
  get filePath(): string | undefined {
    return this._filePath;
  }
  set filePath(p: string | undefined) {
    this._filePath = p;
    this.emit('render');
  }
  get index(): number {
    return this._index;
  }
  get currentStep(): NormalizedStep | undefined {
    return this.wt?.steps[this._index];
  }
  get questions(): readonly Question[] {
    return this._questions;
  }
  get notices(): readonly Notice[] {
    return this._notices;
  }

  quizProgress(stepId: string, command: number): QuizProgress | undefined {
    return this.quiz.get(key(stepId, command));
  }

  exerciseProgress(stepId: string, command: number): ExerciseProgress {
    const k = key(stepId, command);
    let p = this.exercise.get(k);
    if (!p) {
      p = { status: 'todo', attempts: 0, hintsShown: 0, solutionShown: false };
      this.exercise.set(k, p);
    }
    return p;
  }

  /** True when every quiz/exercise of the step has been completed. */
  isStepComplete(step: NormalizedStep): boolean {
    if (step.task?.role === 'build') {
      return step.task.status === 'done';
    }
    if (step.task?.role === 'plan') {
      return !!this.wt?.task && this.wt.task.phase !== 'planning';
    }
    const seen = this.seenAll.has(step.id) || this.revealedIn(step) === Infinity;
    return (
      seen &&
      step.do.every((c, i) => {
        const kind = kindOf(c);
        if (kind === 'quiz') {
          const p = this.quizProgress(step.id, i);
          return !!p && p.status !== 'awaiting-grade';
        }
        if (kind === 'exercise') {
          const s = this.exerciseProgress(step.id, i).status;
          return s === 'passed' || s === 'done';
        }
        return true;
      })
    );
  }

  // ---------------------------------------------------------------- reached

  get reached(): Reached | undefined {
    return this.wt?.reached;
  }

  /** Index (in steps) of the furthest main-path step reached. */
  private reachedIndex(): number {
    const r = this.wt?.reached;
    const i = r ? this.indexOfOrUndefined(r.step) : undefined;
    return i ?? this.mainPath()[0] ?? 0;
  }

  /**
   * How many (expanded) commands of a step the learner has seen: Infinity for
   * steps before the reached one, 0 for steps after it.
   */
  revealedIn(step: NormalizedStep): number {
    if (step.detour) {
      return this.detourRevealed.get(step.id) ?? 0;
    }
    const idx = this.indexOfOrUndefined(step.id) ?? 0;
    const at = this.reachedIndex();
    if (idx < at) {
      return Infinity;
    }
    if (idx > at) {
      return 0;
    }
    return this.wt?.reached?.step === step.id ? this.wt.reached.command : 0;
  }

  /** Main-path steps after the reached one are hidden from the learner. */
  isHidden(index: number): boolean {
    const step = this.wt?.steps[index];
    if (!step) {
      return true;
    }
    if (step.detour) {
      return false;
    }
    return index > this.reachedIndex();
  }

  /** The learner has seen `command` commands of `step` (`done`: all of them). Only ever grows. */
  markRevealed(step: NormalizedStep, command: number, done: boolean): void {
    if (done) {
      this.seenAll.add(step.id);
    }
    if (!this.wt) {
      return;
    }
    if (step.detour) {
      this.detourRevealed.set(step.id, Math.max(command, this.detourRevealed.get(step.id) ?? 0));
      return;
    }
    const idx = this.indexOfOrUndefined(step.id);
    const at = this.reachedIndex();
    if (idx === undefined || idx < at) {
      return;
    }
    const before = this.wt.reached;
    if (idx > at || !before || before.step !== step.id || command > before.command) {
      this.wt.reached = { step: step.id, command: idx > at || before?.step !== step.id ? command : Math.max(command, before.command) };
      this.progressed();
    }
  }

  // ---------------------------------------------------------------- detours

  /** Indices of main-path steps. */
  mainPath(): number[] {
    return (this.wt?.steps ?? []).flatMap((s, i) => (s.detour ? [] : [i]));
  }

  /** All detour groups, in walkthrough order. */
  detours(): DetourSummary[] {
    const out = new Map<string, DetourSummary>();
    for (const s of this.wt?.steps ?? []) {
      if (!s.detour) {
        continue;
      }
      let d = out.get(s.detour.id);
      if (!d) {
        d = { id: s.detour.id, title: s.detour.title, from: s.detour.from, question: s.detour.question, stepIds: [], kept: true };
        out.set(d.id, d);
      }
      d.stepIds.push(s.id);
      d.kept &&= !s.ephemeral;
    }
    return [...out.values()];
  }

  detour(id: string): DetourSummary | undefined {
    return this.detours().find((d) => d.id === id);
  }

  /** Where the current detour returns to (step id), when in one. */
  get returnStepId(): string | undefined {
    return this.currentStep?.detour ? this.detourReturn ?? this.currentStep.detour.from : undefined;
  }

  /**
   * Insert a detour after a main-path step: the agent's elaboration of a
   * learner question (or any side trip). Offered to the learner unless
   * `navigate: 'now'`.
   */
  addDetour(input: AddDetourInput): { detourId: string; stepIds: string[]; from: string; navigated: boolean } {
    const wt = this.ensureLive();
    if (!input.steps.length) {
      throw new WalkthroughValidationError('A detour needs at least one step.');
    }
    const question = input.questionId ? this.findQuestion(input.questionId) : undefined;
    const ids = new Set(wt.steps.map((s) => s.id));
    const parsed = input.steps.map((raw) => parseStep(raw, ids));

    if (wt.steps.length === 0) {
      // Nothing to branch from: these simply become the walkthrough.
      parsed.forEach((s) => (s.ephemeral = !input.keep));
      wt.steps.push(...parsed);
      this._index = 0;
      this.emit('activate');
      return { detourId: '', stepIds: parsed.map((s) => s.id), from: '', navigated: true };
    }

    // Anchor on the main path: explicit, else where the question was asked, else here.
    let anchorId = input.afterStep ?? question?.stepId ?? this.currentStep!.id;
    let anchor = wt.steps.find((s) => s.id === anchorId);
    if (!anchor) {
      throw new WalkthroughValidationError(`No step with id "${anchorId}".`);
    }
    if (anchor.detour) {
      anchorId = anchor.detour.from; // no nesting: hang it off the same main step
      anchor = wt.steps.find((s) => s.id === anchorId)!;
    }

    const existing = new Set(this.detours().map((d) => d.id));
    let n = existing.size + 1;
    while (existing.has(`detour-${n}`)) {
      n++;
    }
    const detourId = `detour-${n}`;
    const ref = { id: detourId, title: input.title, from: anchorId, question: question?.text };
    parsed.forEach((s, k) => {
      // Give generated ids a readable, collision-free name.
      const given = (input.steps[k] as { id?: unknown } | null)?.id;
      if (typeof given !== 'string' || ids.has(given)) {
        let id = `${detourId}-${k + 1}`;
        while (ids.has(id)) {
          id += '_';
        }
        s.id = id;
      }
      ids.add(s.id);
      s.detour = ref;
      s.ephemeral = !input.keep;
    });

    // After the anchor and any detours already hanging off it.
    let at = wt.steps.indexOf(anchor) + 1;
    while (at < wt.steps.length && wt.steps[at].detour?.from === anchorId) {
      at++;
    }
    wt.steps.splice(at, 0, ...parsed);
    if (at <= this._index) {
      this._index += parsed.length;
    }

    if (question) {
      question.detourId = detourId;
      if (input.answer) {
        question.answer = input.answer;
      }
      const qStep = wt.steps.find((s) => s.id === question.stepId);
      if (qStep) {
        (qStep.discussion ??= []).push({ from: 'agent', text: input.answer ?? '', questionId: question.id });
        this.progressed();
      }
    }

    const navigated = input.navigate === 'now';
    if (navigated) {
      this.takeDetour(detourId, 'agent');
    } else {
      this.notify({ kind: 'detour', text: `Your agent prepared a detour: "${input.title}"`, detourId });
      this.emit('render');
    }
    return { detourId, stepIds: parsed.map((s) => s.id), from: anchorId, navigated };
  }

  takeDetour(detourId: string, origin: Origin): NormalizedStep {
    const d = this.requireDetour(detourId);
    const cur = this.currentStep;
    if (cur?.detour?.id !== detourId) {
      // Return to where the learner is now (or to the return point of the detour they're in).
      this.detourReturn = cur?.detour ? this.returnStepId : cur?.id;
    }
    this._notices = this._notices.filter((n) => n.detourId !== detourId);
    return this.moveTo(this.indexOf(d.stepIds[0]), origin);
  }

  returnFromDetour(origin: Origin): NormalizedStep | undefined {
    const cur = this.currentStep;
    if (!cur?.detour) {
      return cur;
    }
    const target = [this.detourReturn, cur.detour.from].map((id) => (id ? this.indexOfOrUndefined(id) : undefined)).find((i) => i !== undefined);
    this.detourReturn = undefined;
    return this.moveTo(target ?? this.mainPath()[0] ?? 0, origin);
  }

  /** Keep an agent-made detour in the walkthrough (saved with it). */
  keepDetour(detourId: string): void {
    const d = this.requireDetour(detourId);
    for (const id of d.stepIds) {
      this.wt!.steps[this.indexOf(id)].ephemeral = false;
    }
    this.emit('render');
  }

  dropDetour(detourId: string): void {
    this.requireDetour(detourId);
    if (this.currentStep?.detour?.id === detourId) {
      this.returnFromDetour('agent');
    }
    const currentId = this.currentStep?.id;
    this.wt!.steps = this.wt!.steps.filter((s) => s.detour?.id !== detourId);
    this._index = Math.max(0, currentId ? this.indexOf(currentId) : 0);
    for (const q of this._questions) {
      if (q.detourId === detourId) {
        q.detourId = undefined;
      }
    }
    this._notices = this._notices.filter((n) => n.detourId !== detourId);
    this.emit('render');
  }

  dismissNotice(id: string): void {
    this._notices = this._notices.filter((n) => n.id !== id);
    this.emit('render');
  }

  private notify(n: Omit<Notice, 'id'>): void {
    this._notices.push({ ...n, id: `n${++this.seq}` });
    if (this._notices.length > MAX_NOTICES) {
      this._notices.splice(0, this._notices.length - MAX_NOTICES);
    }
  }

  // -------------------------------------------------------------- lifecycle

  load(wt: NormalizedWalkthrough, opts: { filePath?: string; startAt?: StepTarget; origin: Origin }): void {
    this.wt = wt;
    this._filePath = opts.filePath;
    this._index = this.mainPath()[0] ?? 0;
    this.detourReturn = undefined;
    this.quiz.clear();
    this.exercise.clear();
    this.seenAll.clear();
    this.detourRevealed.clear();
    this._questions = [];
    this._notices = [];
    if (opts.origin === 'user') {
      this.events.push({ type: 'walkthrough_loaded', title: wt.title, path: opts.filePath });
    }
    if (opts.startAt !== undefined) {
      this._index = this.resolveTarget(opts.startAt);
    }
    this.emit('activate');
  }

  close(): void {
    this.wt = undefined;
    this._filePath = undefined;
    this._index = 0;
    this.detourReturn = undefined;
    this._notices = [];
    this.emit('activate');
  }

  /** Ensure a walkthrough exists (used when the agent presents content with nothing loaded). */
  ensureLive(): NormalizedWalkthrough {
    if (!this.wt) {
      this.wt = { version: 2, title: 'Live session', steps: [] };
      this._filePath = undefined;
      this._index = 0;
    }
    return this.wt;
  }

  // ------------------------------------------------------------- navigation

  /**
   * Resolve a target to a step index. next/prev follow the main path, or the
   * current detour; leaving a detour's end resolves to its return point.
   */
  resolveTarget(target: StepTarget): number {
    const wt = this.require();
    const steps = wt.steps;
    const last = steps.length - 1;
    const main = this.mainPath();
    const cur = steps[this._index];
    let idx: number;
    if (typeof target === 'number') {
      idx = target;
    } else if (target === 'first') {
      idx = main[0] ?? 0;
    } else if (target === 'last') {
      idx = main.at(-1) ?? last;
    } else if (target === 'next' || target === 'prev') {
      const dir = target === 'next' ? 1 : -1;
      if (cur?.detour) {
        const neighbour = steps[this._index + dir];
        idx = neighbour?.detour?.id === cur.detour.id ? this._index + dir : this.indexOfOrUndefined(this.returnStepId ?? '') ?? this._index;
      } else {
        const pos = dir > 0 ? main.find((i) => i > this._index) : [...main].reverse().find((i) => i < this._index);
        if (pos === undefined) {
          throw new WalkthroughValidationError(dir > 0 ? 'Already at the last step.' : 'Already at the first step.');
        }
        idx = pos;
      }
    } else {
      idx = steps.findIndex((s) => s.id === target);
      if (idx < 0) {
        throw new WalkthroughValidationError(`No step with id "${target}". Known ids: ${steps.map((s) => s.id).join(', ')}`);
      }
    }
    if (idx < 0 || idx > last) {
      throw new WalkthroughValidationError(`Step index ${idx} out of range (0..${last}).`);
    }
    return idx;
  }

  goto(target: StepTarget, origin: Origin): NormalizedStep {
    const wt = this.require();
    const cur = this.currentStep;
    const atMainEnd = !cur?.detour && this.mainPath().every((i) => i <= this._index);
    if (target === 'next' && atMainEnd) {
      if (origin === 'user') {
        const replay = wt.replay && { commentsSent: (wt.replay.comments ?? []).filter((c) => c.sent).length };
        this.events.push({ type: 'walkthrough_finished', title: wt.title, ...(replay && { replay }) });
      }
      this.emit('render');
      return cur!;
    }
    if (target === 'prev' && !cur?.detour && this.mainPath().every((i) => i >= this._index)) {
      return cur!; // already at the start
    }
    const idx = this.resolveTarget(target);
    const dest = wt.steps[idx];
    if (dest.detour && dest.detour.id !== cur?.detour?.id) {
      // Jumping into a detour (e.g. clicking its pip): remember where we came from.
      this.detourReturn = cur?.detour ? this.returnStepId : cur?.id;
      this._notices = this._notices.filter((n) => n.detourId !== dest.detour!.id);
    } else if (!dest.detour) {
      this.detourReturn = undefined;
    }
    return this.moveTo(idx, origin);
  }

  private moveTo(idx: number, origin: Origin): NormalizedStep {
    this._index = idx;
    const step = this.wt!.steps[idx];
    this.markRevealed(step, 0, false);
    if (origin === 'user') {
      this.events.push({
        type: 'step_changed',
        stepId: step.id,
        index: idx,
        title: step.title,
        detour: step.detour?.title,
      });
    }
    this.emit('activate');
    return step;
  }

  // ---------------------------------------------------------------- editing

  /**
   * Insert a step, or replace the step with the same id (keeping its detour
   * membership unless the new one says otherwise). Returns the resulting index.
   */
  upsertStep(input: unknown, position: InsertPosition = 'end', go = false): { index: number; replaced: boolean; step: NormalizedStep } {
    const wt = this.ensureLive();
    const step = parseStep(input, wt.steps.map((s) => s.id));
    const existing = wt.steps.findIndex((s) => s.id === step.id);
    let index: number;
    let replaced = false;
    if (existing >= 0) {
      const old = wt.steps[existing];
      step.detour ??= old.detour;
      step.ephemeral = old.ephemeral;
      wt.steps[existing] = step;
      index = existing;
      replaced = true;
      if (existing === this._index && !go) {
        this.notify({ kind: 'updated', text: 'Your agent updated this step.', stepId: step.id });
      }
    } else {
      index = this.insertIndex(position);
      wt.steps.splice(index, 0, step);
      if (wt.steps.length > 1 && index <= this._index && !go) {
        this._index++; // keep the learner on the same step
      }
      if (!go && wt.steps.length > 1) {
        this.notify({ kind: 'added', text: `Your agent added the step "${step.title}".`, stepId: step.id });
      }
    }
    if (go) {
      this._index = index;
      this.emit('activate');
    } else {
      this.emit(index === this._index ? 'activate' : 'render');
    }
    return { index, replaced, step };
  }

  removeStep(id: string): void {
    const wt = this.require();
    const idx = wt.steps.findIndex((s) => s.id === id);
    if (idx < 0) {
      throw new WalkthroughValidationError(`No step with id "${id}".`);
    }
    const wasCurrent = idx === this._index;
    if (wasCurrent && wt.steps[idx].detour) {
      // Removing the detour step the learner is on: send them back first.
      const ret = this.returnStepId;
      wt.steps.splice(idx, 1);
      const back = ret ? this.indexOfOrUndefined(ret) : undefined;
      this._index = back ?? Math.min(idx, wt.steps.length - 1);
      this.detourReturn = undefined;
      this.emit('activate');
      return;
    }
    wt.steps.splice(idx, 1);
    if (idx < this._index || this._index >= wt.steps.length) {
      this._index = Math.max(0, this._index - 1);
    }
    this.emit(wasCurrent ? 'activate' : 'render');
  }

  /** An agent aside in the current step's discussion: text, and commands run right away. */
  present(text: string | undefined, commands: unknown): DiscussionEntry {
    const cmds = commands === undefined ? [] : parseCommands(commands, DISCUSSION_KINDS);
    if (!text?.trim() && !cmds.length) {
      throw new WalkthroughValidationError('Give `text`, `do`, or both.');
    }
    const wt = this.ensureLive();
    if (!wt.steps.length) {
      wt.steps.push({ id: 'live', title: 'From your agent', do: [], ephemeral: true });
      this._index = 0;
      this.emit('activate');
    }
    return this.discuss(this.currentStep!, { from: 'agent', text: text?.trim() ?? '', ...(cmds.length ? { do: cmds } : {}) });
  }

  /** Append to a step's discussion. */
  private discuss(step: NormalizedStep, entry: DiscussionEntry): DiscussionEntry {
    (step.discussion ??= []).push(entry);
    this.emit('render');
    this.progressed();
    if (entry.do?.length) {
      for (const fn of this.discussionListeners) {
        fn(step.id, entry);
      }
    }
    return entry;
  }

  private insertIndex(position: InsertPosition): number {
    const steps = this.wt!.steps;
    const len = steps.length;
    if (len === 0) {
      return 0;
    }
    if (position === 'end') {
      return len;
    }
    if (position === 'after_current') {
      // After the current step and any detours hanging off it (or after the current detour).
      const cur = steps[this._index];
      const anchor = cur.detour?.from ?? cur.id;
      let at = (cur.detour ? this.indexOf(anchor) : this._index) + 1;
      while (at < len && steps[at].detour?.from === anchor) {
        at++;
      }
      return at;
    }
    if (position === 'before_current') {
      return this._index;
    }
    return Math.max(0, Math.min(len, position));
  }

  // ------------------------------------------------------------ interaction

  answerQuiz(stepId: string, command: number, answer: { selected?: number[]; text?: string }): QuizProgress {
    const block = this.command<Quiz>(stepId, command, 'quiz');
    const kind = block.kind ?? 'single';
    let progress: QuizProgress;
    if (kind === 'free') {
      const text = (answer.text ?? '').trim();
      if (!text) {
        throw new WalkthroughValidationError('Empty answer.');
      }
      progress = { status: 'awaiting-grade', text };
    } else {
      const selected = [...new Set(answer.selected ?? [])].sort((a, b) => a - b);
      const options = block.options ?? [];
      const correctSet = options.map((o, i) => (o.correct ? i : -1)).filter((i) => i >= 0);
      const correct = correctSet.length === selected.length && correctSet.every((i, j) => selected[j] === i);
      progress = { status: 'answered', selected, correct };
    }
    this.quiz.set(key(stepId, command), progress);
    this.events.push({
      type: 'quiz_answered',
      stepId,
      command,
      question: block.question,
      kind,
      selected: progress.selected?.map((i) => block.options?.[i]?.text ?? `#${i}`),
      text: progress.text,
      correct: progress.correct,
      referenceAnswer: block.answer,
      needsGrading: kind === 'free',
    });
    this.emit('render');
    return progress;
  }

  gradeQuiz(stepId: string, command: number, correct: boolean, feedback?: string): void {
    this.command<Quiz>(stepId, command, 'quiz');
    const p = this.quiz.get(key(stepId, command));
    if (!p) {
      throw new WalkthroughValidationError('The learner has not answered this quiz yet.');
    }
    p.status = 'graded';
    p.correct = correct;
    p.feedback = feedback;
    this.emit('render');
  }

  submitExercise(stepId: string, command: number, diff: string, note?: string): ExerciseProgress {
    const block = this.command<Exercise>(stepId, command, 'exercise');
    const p = this.exerciseProgress(stepId, command);
    const self = block.grading === 'self';
    p.attempts++;
    p.status = self ? 'done' : 'submitted';
    p.feedback = undefined;
    this.events.push({
      type: 'exercise_submitted',
      stepId,
      command,
      prompt: block.prompt,
      rubric: block.rubric,
      solution: block.solution,
      files: block.files,
      diff,
      note,
      attempt: p.attempts,
      needsGrading: !self,
    });
    this.emit('render');
    return p;
  }

  gradeExercise(stepId: string, command: number, passed: boolean, feedback: string): void {
    this.command<Exercise>(stepId, command, 'exercise');
    const p = this.exerciseProgress(stepId, command);
    p.status = passed ? 'passed' : 'failed';
    p.feedback = feedback;
    this.emit('render');
  }

  revealHint(stepId: string, command: number): void {
    const block = this.command<Exercise>(stepId, command, 'exercise');
    const p = this.exerciseProgress(stepId, command);
    p.hintsShown = Math.min((block.hints ?? []).length, p.hintsShown + 1);
    this.emit('render');
  }

  revealSolution(stepId: string, command: number): void {
    this.command<Exercise>(stepId, command, 'exercise');
    this.exerciseProgress(stepId, command).solutionShown = true;
    this.emit('render');
  }

  ask(text: string, opts: { detour?: boolean } = {}): Question {
    const q: Question = { id: `q${++this.seq}`, stepId: this.currentStep?.id, text: text.trim(), wantsDetour: opts.detour || undefined };
    this._questions.push(q);
    const step = this.currentStep;
    if (step) {
      (step.discussion ??= []).push({ from: 'you', text: q.text, questionId: q.id });
      this.progressed();
    }
    this.events.push({
      type: 'user_question',
      questionId: q.id,
      stepId: q.stepId,
      text: q.text,
      wantsDetour: q.wantsDetour,
      inDetour: step?.detour?.title,
    });
    this.emit('render');
    return q;
  }

  answerQuestion(questionId: string, answer: string, commands?: unknown): Question {
    const q = this.findQuestion(questionId);
    const cmds = commands === undefined ? [] : parseCommands(commands, DISCUSSION_KINDS);
    q.answer = answer;
    const step = (q.stepId && this.wt?.steps.find((s) => s.id === q.stepId)) || this.currentStep;
    if (step) {
      this.discuss(step, { from: 'agent', text: answer, questionId, ...(cmds.length ? { do: cmds } : {}) });
    } else {
      this.emit('render');
    }
    return q;
  }

  // --------------------------------------------------------------- replays

  /** Comments not sent to the agent yet. */
  get draftComments(): ReplayComment[] {
    return (this.wt?.replay?.comments ?? []).filter((c) => !c.sent);
  }

  /** Comment on the replayed change; kept until the review is sent. */
  addComment(c: Omit<ReplayComment, 'id' | 'sent'>): ReplayComment {
    const replay = this.requireReplay();
    if (!c.text.trim()) {
      throw new WalkthroughValidationError('The comment is empty.');
    }
    const list = (replay.comments ??= []);
    const id = `c${1 + Math.max(0, ...list.map((x) => Number(x.id.slice(1)) || 0))}`;
    const comment: ReplayComment = { ...c, id, text: c.text.trim() };
    list.push(comment);
    this.progressed();
    this.emit('render');
    return comment;
  }

  /** Delete a comment that wasn't sent yet. */
  removeComment(id: string): void {
    const replay = this.requireReplay();
    replay.comments = (replay.comments ?? []).filter((c) => c.id !== id || c.sent);
    this.progressed();
    this.emit('render');
  }

  /** Send every unsent comment to the agent, as one review. */
  sendReview(note?: string): number {
    const replay = this.requireReplay();
    const drafts = this.draftComments;
    if (!drafts.length && !note?.trim()) {
      throw new WalkthroughValidationError('Nothing to send: add a comment or a note first.');
    }
    this.events.push({
      type: 'replay_reviewed',
      title: this.wt!.title,
      version: replay.to,
      reasons: replay.reasons,
      comments: drafts.map(({ id, step, path, lines, code, text }) => ({
        id,
        stepId: step,
        step: this.wt!.steps.find((s) => s.id === step)?.title ?? step,
        path,
        lines,
        code,
        text,
      })),
      note: note?.trim() || undefined,
    });
    drafts.forEach((c) => (c.sent = true));
    this.progressed();
    this.emit('render');
    return drafts.length;
  }

  private requireReplay(): NonNullable<NormalizedWalkthrough['replay']> {
    const replay = this.require().replay;
    if (!replay) {
      throw new WalkthroughValidationError('This walkthrough is not a replay.');
    }
    return replay;
  }

  // ------------------------------------------------------------------ state

  /** Compact JSON-able state for the agent. */
  snapshot(): unknown {
    const wt = this.wt;
    if (!wt) {
      return { loaded: false };
    }
    const step = this.currentStep;
    const main = this.mainPath();
    return {
      loaded: true,
      title: wt.title,
      file: this._filePath,
      stepCount: wt.steps.length,
      mainPathLength: main.length,
      currentIndex: this._index,
      currentStep: step,
      reached: wt.reached,
      inDetour: step?.detour ? { ...step.detour, returnTo: this.returnStepId } : undefined,
      steps: wt.steps.map((s, i) => ({
        index: i,
        id: s.id,
        title: s.title,
        part: s.part ?? (s.detour ? this.wt!.steps.find((x) => x.id === s.detour!.from)?.part : undefined),
        detour: s.detour?.id,
        ephemeral: s.ephemeral || undefined,
        complete: this.isStepComplete(s),
        hidden: this.isHidden(i) || undefined,
      })),
      detours: this.detours(),
      replay: wt.replay,
      task: wt.task && {
        brief: wt.task.brief,
        acceptance: wt.task.acceptance,
        phase: wt.task.phase,
        decisions: wt.task.decisions,
        steps: this.task.buildSteps().map((st) => ({
          id: st.id,
          title: st.title,
          author: st.task!.author,
          status: st.task!.status,
          files: st.task!.change?.files.map((f) => `${f.path} (+${f.added} -${f.removed})`),
          lastComment: st.task!.thread?.at(-1),
        })),
        nextPlanned: this.task.nextPlanned()?.id,
      },
      progress: {
        quizzes: [...this.quiz.entries()].map(([k, v]) => ({ key: k, ...v })),
        exercises: [...this.exercise.entries()]
          .filter(([, v]) => v.attempts > 0)
          .map(([k, v]) => ({ key: k, status: v.status, attempts: v.attempts, feedback: v.feedback })),
      },
      openQuestions: this._questions.filter((q) => q.answer === undefined && !q.detourId),
      pendingEvents: this.events.pending,
    };
  }

  // ---------------------------------------------------------------- helpers

  private require(): NormalizedWalkthrough {
    if (!this.wt) {
      throw new WalkthroughValidationError('No walkthrough is loaded.');
    }
    return this.wt;
  }

  private requireDetour(id: string): DetourSummary {
    const d = this.detour(id);
    if (!d) {
      throw new WalkthroughValidationError(`No detour with id "${id}". Known: ${this.detours().map((x) => x.id).join(', ') || 'none'}`);
    }
    return d;
  }

  private findQuestion(id: string): Question {
    const q = this._questions.find((x) => x.id === id);
    if (!q) {
      throw new WalkthroughValidationError(`No question with id "${id}".`);
    }
    return q;
  }

  private indexOf(stepId: string): number {
    const i = this.indexOfOrUndefined(stepId);
    if (i === undefined) {
      throw new WalkthroughValidationError(`No step with id "${stepId}".`);
    }
    return i;
  }

  private indexOfOrUndefined(stepId: string): number | undefined {
    const i = this.wt?.steps.findIndex((s) => s.id === stepId) ?? -1;
    return i >= 0 ? i : undefined;
  }

  /** The fields of command `index` of a step, checking its kind. */
  private command<T>(stepId: string, index: number, kind: CommandKind): T {
    const step = this.require().steps.find((s) => s.id === stepId);
    if (!step) {
      throw new WalkthroughValidationError(`No step with id "${stepId}".`);
    }
    const cmd = step.do[index];
    if (!cmd || kindOf(cmd) !== kind) {
      const found = step.do.map((c, i) => `${i}:${kindOf(c)}`).join(', ');
      throw new WalkthroughValidationError(`Command ${index} of step "${stepId}" is not a ${kind} (commands: ${found}).`);
    }
    return (cmd as Record<string, unknown>)[kind] as T;
  }
}

function key(stepId: string, command: number): string {
  return `${stepId}/${command}`;
}
