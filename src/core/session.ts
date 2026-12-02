/**
 * Walkthrough session: the pure (vscode-free) state machine shared by the
 * player UI and the MCP server. The VS Code layer subscribes to `onChange`
 * and performs side effects (spotlight, narration, panel rendering).
 */
import { EventQueue } from './events';
import {
  Block,
  ExerciseBlock,
  NormalizedStep,
  NormalizedWalkthrough,
  QuizBlock,
  WalkthroughValidationError,
  parseBlocks,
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
  answer?: string;
}

/**
 * `activate`: the current step changed (or its content was replaced) — re-run
 * side effects. `render`: only progress/UI state changed.
 */
export type ChangeKind = 'activate' | 'render';

export type StepTarget = number | string | 'next' | 'prev' | 'first' | 'last';

export type InsertPosition = 'end' | 'after_current' | 'before_current' | number;

export class Session {
  readonly events = new EventQueue();

  private wt: NormalizedWalkthrough | undefined;
  private _filePath: string | undefined;
  private _index = 0;
  private quiz = new Map<string, QuizProgress>();
  private exercise = new Map<string, ExerciseProgress>();
  private _questions: Question[] = [];
  private questionSeq = 0;
  private listeners = new Set<(kind: ChangeKind) => void>();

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

  quizProgress(stepId: string, blockIndex: number): QuizProgress | undefined {
    return this.quiz.get(key(stepId, blockIndex));
  }

  exerciseProgress(stepId: string, blockIndex: number): ExerciseProgress {
    const k = key(stepId, blockIndex);
    let p = this.exercise.get(k);
    if (!p) {
      p = { status: 'todo', attempts: 0, hintsShown: 0, solutionShown: false };
      this.exercise.set(k, p);
    }
    return p;
  }

  /** True when every quiz/exercise of the step has been completed. */
  isStepComplete(step: NormalizedStep): boolean {
    return step.blocks.every((b, i) => {
      if (b.type === 'quiz') {
        const p = this.quizProgress(step.id, i);
        return !!p && p.status !== 'awaiting-grade';
      }
      if (b.type === 'exercise') {
        const s = this.exerciseProgress(step.id, i).status;
        return s === 'passed' || s === 'done';
      }
      return true;
    });
  }

  // -------------------------------------------------------------- lifecycle

  load(wt: NormalizedWalkthrough, opts: { filePath?: string; startAt?: StepTarget; origin: Origin }): void {
    this.wt = wt;
    this._filePath = opts.filePath;
    this._index = 0;
    this.quiz.clear();
    this.exercise.clear();
    this._questions = [];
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
    this.emit('activate');
  }

  /** Ensure a walkthrough exists (used when the agent presents content with nothing loaded). */
  ensureLive(): NormalizedWalkthrough {
    if (!this.wt) {
      this.wt = { version: 1, title: 'Live session', steps: [] };
      this._filePath = undefined;
      this._index = 0;
    }
    return this.wt;
  }

  // ------------------------------------------------------------- navigation

  resolveTarget(target: StepTarget): number {
    const wt = this.require();
    const last = wt.steps.length - 1;
    let idx: number;
    if (typeof target === 'number') {
      idx = target;
    } else if (target === 'next') {
      idx = this._index + 1;
    } else if (target === 'prev') {
      idx = this._index - 1;
    } else if (target === 'first') {
      idx = 0;
    } else if (target === 'last') {
      idx = last;
    } else {
      idx = wt.steps.findIndex((s) => s.id === target);
      if (idx < 0) {
        throw new WalkthroughValidationError(`No step with id "${target}". Known ids: ${wt.steps.map((s) => s.id).join(', ')}`);
      }
    }
    if (idx < 0 || idx > last) {
      throw new WalkthroughValidationError(`Step index ${idx} out of range (0..${last}).`);
    }
    return idx;
  }

  goto(target: StepTarget, origin: Origin): NormalizedStep {
    const wt = this.require();
    if (target === 'next' && this._index >= wt.steps.length - 1) {
      if (origin === 'user') {
        this.events.push({ type: 'walkthrough_finished', title: wt.title });
      }
      this.emit('render');
      return wt.steps[this._index];
    }
    this._index = this.resolveTarget(target);
    const step = wt.steps[this._index];
    if (origin === 'user') {
      this.events.push({ type: 'step_changed', stepId: step.id, index: this._index, title: step.title });
    }
    this.emit('activate');
    return step;
  }

  // ---------------------------------------------------------------- editing

  /**
   * Insert a step, or replace the step with the same id.
   * Returns the resulting index.
   */
  upsertStep(input: unknown, position: InsertPosition = 'end', go = false): { index: number; replaced: boolean; step: NormalizedStep } {
    const wt = this.ensureLive();
    const step = parseStep(input, wt.steps.map((s) => s.id));
    const existing = wt.steps.findIndex((s) => s.id === step.id);
    let index: number;
    let replaced = false;
    if (existing >= 0) {
      wt.steps[existing] = step;
      index = existing;
      replaced = true;
    } else {
      index = this.insertIndex(position);
      wt.steps.splice(index, 0, step);
      if (wt.steps.length > 1 && index <= this._index && !go) {
        this._index++; // keep the learner on the same step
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
    const [removed] = wt.steps.splice(idx, 1);
    const wasCurrent = idx === this._index;
    // Dismissing a live step returns to where the learner was; otherwise the next step takes its place.
    if (idx < this._index || this._index >= wt.steps.length || (wasCurrent && removed.ephemeral)) {
      this._index = Math.max(0, this._index - 1);
    }
    this.emit(wasCurrent ? 'activate' : 'render');
  }

  /** Show ad-hoc blocks right now as an ephemeral step after the current one (not saved). */
  present(blocksInput: unknown, title?: string): NormalizedStep {
    const blocks: Block[] = parseBlocks(blocksInput);
    const wt = this.ensureLive();
    const ids = new Set(wt.steps.map((s) => s.id));
    let n = 1;
    while (ids.has(`live-${n}`)) {
      n++;
    }
    const step: NormalizedStep = { id: `live-${n}`, title: title ?? 'From your agent', blocks, ephemeral: true };
    const index = wt.steps.length === 0 ? 0 : this._index + 1;
    wt.steps.splice(index, 0, step);
    this._index = index;
    this.emit('activate');
    return step;
  }

  private insertIndex(position: InsertPosition): number {
    const len = this.wt!.steps.length;
    if (len === 0) {
      return 0;
    }
    if (position === 'end') {
      return len;
    }
    if (position === 'after_current') {
      return this._index + 1;
    }
    if (position === 'before_current') {
      return this._index;
    }
    return Math.max(0, Math.min(len, position));
  }

  // ------------------------------------------------------------ interaction

  answerQuiz(stepId: string, blockIndex: number, answer: { selected?: number[]; text?: string }): QuizProgress {
    const block = this.block<QuizBlock>(stepId, blockIndex, 'quiz');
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
    this.quiz.set(key(stepId, blockIndex), progress);
    this.events.push({
      type: 'quiz_answered',
      stepId,
      blockIndex,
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

  gradeQuiz(stepId: string, blockIndex: number, correct: boolean, feedback?: string): void {
    this.block<QuizBlock>(stepId, blockIndex, 'quiz');
    const p = this.quiz.get(key(stepId, blockIndex));
    if (!p) {
      throw new WalkthroughValidationError('The learner has not answered this quiz yet.');
    }
    p.status = 'graded';
    p.correct = correct;
    p.feedback = feedback;
    this.emit('render');
  }

  submitExercise(stepId: string, blockIndex: number, diff: string, note?: string): ExerciseProgress {
    const block = this.block<ExerciseBlock>(stepId, blockIndex, 'exercise');
    const p = this.exerciseProgress(stepId, blockIndex);
    const self = block.grading === 'self';
    p.attempts++;
    p.status = self ? 'done' : 'submitted';
    p.feedback = undefined;
    this.events.push({
      type: 'exercise_submitted',
      stepId,
      blockIndex,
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

  gradeExercise(stepId: string, blockIndex: number, passed: boolean, feedback: string): void {
    this.block<ExerciseBlock>(stepId, blockIndex, 'exercise');
    const p = this.exerciseProgress(stepId, blockIndex);
    p.status = passed ? 'passed' : 'failed';
    p.feedback = feedback;
    this.emit('render');
  }

  revealHint(stepId: string, blockIndex: number): void {
    const block = this.block<ExerciseBlock>(stepId, blockIndex, 'exercise');
    const p = this.exerciseProgress(stepId, blockIndex);
    p.hintsShown = Math.min((block.hints ?? []).length, p.hintsShown + 1);
    this.emit('render');
  }

  revealSolution(stepId: string, blockIndex: number): void {
    this.block<ExerciseBlock>(stepId, blockIndex, 'exercise');
    this.exerciseProgress(stepId, blockIndex).solutionShown = true;
    this.emit('render');
  }

  ask(text: string): Question {
    const q: Question = { id: `q${++this.questionSeq}`, stepId: this.currentStep?.id, text: text.trim() };
    this._questions.push(q);
    this.events.push({ type: 'user_question', questionId: q.id, stepId: q.stepId, text: q.text });
    this.emit('render');
    return q;
  }

  answerQuestion(questionId: string, answer: string): Question {
    const q = this._questions.find((x) => x.id === questionId);
    if (!q) {
      throw new WalkthroughValidationError(`No question with id "${questionId}".`);
    }
    q.answer = answer;
    this.emit('render');
    return q;
  }

  // ------------------------------------------------------------------ state

  /** Compact JSON-able state for the agent. */
  snapshot(): unknown {
    const wt = this.wt;
    if (!wt) {
      return { loaded: false };
    }
    const step = this.currentStep;
    return {
      loaded: true,
      title: wt.title,
      file: this._filePath,
      stepCount: wt.steps.length,
      currentIndex: this._index,
      currentStep: step,
      steps: wt.steps.map((s, i) => ({
        index: i,
        id: s.id,
        title: s.title,
        ephemeral: s.ephemeral || undefined,
        complete: this.isStepComplete(s),
      })),
      progress: {
        quizzes: [...this.quiz.entries()].map(([k, v]) => ({ key: k, ...v })),
        exercises: [...this.exercise.entries()]
          .filter(([, v]) => v.attempts > 0)
          .map(([k, v]) => ({ key: k, status: v.status, attempts: v.attempts, feedback: v.feedback })),
      },
      openQuestions: this._questions.filter((q) => q.answer === undefined),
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

  private block<T extends Block>(stepId: string, blockIndex: number, type: T['type']): T {
    const step = this.require().steps.find((s) => s.id === stepId);
    if (!step) {
      throw new WalkthroughValidationError(`No step with id "${stepId}".`);
    }
    const block = step.blocks[blockIndex];
    if (!block || block.type !== type) {
      const found = step.blocks.map((b, i) => `${i}:${b.type}`).join(', ');
      throw new WalkthroughValidationError(`Block ${blockIndex} of step "${stepId}" is not a ${type} (blocks: ${found}).`);
    }
    return block as T;
  }
}

function key(stepId: string, blockIndex: number): string {
  return `${stepId}/${blockIndex}`;
}
