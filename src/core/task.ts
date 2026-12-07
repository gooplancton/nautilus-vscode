/**
 * Guided tasks: writing new code as a walkthrough, one reviewed step at a time.
 *
 *   plan (decisions, authors) ──approve──▶ step 1 ▶ step 2 ▶ … ▶ wrap-up
 *
 * Each build step is written by the agent (the learner reviews the change),
 * by the learner (the agent reviews), or both (agent skeleton, learner fills
 * in). Pure state transitions; checkpoints/diffs are passed in by callers.
 */
import { SessionEvent } from './events';
import {
  ChangedFile,
  Command,
  Decision,
  NormalizedStep,
  NormalizedWalkthrough,
  StepTask,
  TaskAuthor,
  TaskStatus,
  WalkthroughValidationError,
  kindOf,
  parseCommands,
} from './schema';

/** The decision commands of a step. */
function decisionsOf(step: NormalizedStep | undefined): Decision[] {
  return (step?.do ?? []).flatMap((c) => (kindOf(c) === 'decision' ? [(c as { decision: Decision }).decision] : []));
}

export const PLAN_STEP_ID = 'plan';
export const WRAPUP_STEP_ID = 'wrap-up';

export interface PlanInput {
  title: string;
  brief: string;
  acceptance?: string[];
  steps: { id: string; title: string; author?: TaskAuthor; summary: string; files?: string[] }[];
  decisions?: unknown[];
  /** Commands presenting the approach: highlights of the places that will change, and says. */
  do?: unknown[];
  /** The plan was settled with the learner in chat: start building right away (no approval in VS Code). */
  agreed?: boolean;
  /** Choices already made in chat, recorded on the plan step. */
  decided?: { question: string; choice: string }[];
}

export interface Change {
  from: string;
  to?: string;
  files: ChangedFile[];
}

/** What the task logic needs from the Session. */
export interface TaskContext {
  wt(): NormalizedWalkthrough | undefined;
  /** Replace the walkthrough with a fresh one (new task). */
  start(wt: NormalizedWalkthrough): void;
  /** Navigate to a step (re-runs its side effects). */
  show(stepId: string): void;
  emit(kind: 'activate' | 'render'): void;
  push(event: SessionEvent): void;
  currentStepId(): string | undefined;
}

export interface DecisionAnswer {
  choice: string;
  comment?: string;
}

export class TaskOps {
  /** Decisions answered in walkthroughs that aren't tasks (not persisted). */
  private loose = new Map<string, { question: string; choice: string; comment?: string }>();

  constructor(private readonly c: TaskContext) {}

  /** The learner's answer to a decision, if any. */
  decision(decisionId: string): { question: string; choice: string; comment?: string } | undefined {
    return this.c.wt()?.task?.decisions?.[decisionId] ?? this.loose.get(decisionId);
  }

  /** The current walkthrough, if it is a guided task. */
  get task(): NormalizedWalkthrough['task'] {
    return this.c.wt()?.task;
  }

  buildSteps(): NormalizedStep[] {
    return (this.c.wt()?.steps ?? []).filter((s) => s.task?.role === 'build');
  }

  // ------------------------------------------------------------------- plan

  /**
   * Create the task walkthrough from a plan, or revise the plan of the current
   * task (started/done steps are kept; planned ones are replaced).
   */
  proposePlan(input: PlanInput, baseline?: string): { created: boolean; stepIds: string[]; approved: boolean } {
    if (!input.steps.length) {
      throw new WalkthroughValidationError('A plan needs at least one step.');
    }
    if (input.agreed && input.decisions?.length) {
      throw new WalkthroughValidationError('An agreed plan has no open decisions: settle them in chat and pass them as `decided`.');
    }
    if (input.agreed && !baseline) {
      throw new WalkthroughValidationError('An agreed plan needs a baseline checkpoint.');
    }
    const ids = new Set<string>();
    for (const st of input.steps) {
      if (!/^[A-Za-z0-9_.-]+$/.test(st.id) || st.id === PLAN_STEP_ID || st.id === WRAPUP_STEP_ID || ids.has(st.id)) {
        throw new WalkthroughValidationError(`Invalid or duplicate step id "${st.id}" (letters, digits, - _ .; not "plan" / "wrap-up").`);
      }
      ids.add(st.id);
    }
    const existing = this.c.wt();
    const keep = existing?.task ? existing.steps.filter((s) => s.task?.role === 'build' && s.task.status !== 'planned') : [];
    const keptIds = new Set(keep.map((s) => s.id));

    const planStep: NormalizedStep = {
      id: PLAN_STEP_ID,
      title: 'Plan',
      task: { role: 'plan' },
      do: this.planCommands(input),
    };
    const newSteps: NormalizedStep[] = input.steps
      .filter((st) => !keptIds.has(st.id))
      .map((st) => ({
        id: st.id,
        title: st.title,
        task: { role: 'build', author: st.author ?? 'agent', status: 'planned', summary: st.summary, files: st.files },
        do: [{ markdown: st.summary }],
      }));
    // Keep the order of the input; started steps stay where the plan puts them (or first if dropped from it).
    const byId = new Map([...keep, ...newSteps].map((s) => [s.id, s]));
    const ordered = [
      ...keep.filter((s) => !ids.has(s.id)),
      ...input.steps.map((st) => byId.get(st.id)!).filter(Boolean),
    ];

    if (existing?.task) {
      const wrap = existing.steps.filter((s) => s.task?.role === 'wrapup');
      existing.title = input.title;
      existing.task.brief = input.brief;
      existing.task.acceptance = input.acceptance;
      existing.task.phase = 'planning';
      existing.steps = [planStep, ...ordered, ...wrap];
      this.agree(input, baseline);
      this.c.show(PLAN_STEP_ID);
      return { created: false, stepIds: ordered.map((s) => s.id), approved: (existing.task.phase as string) === 'building' };
    }
    this.c.start({
      version: 2,
      title: input.title,
      task: { brief: input.brief, acceptance: input.acceptance, phase: 'planning', decisions: {} },
      steps: [planStep, ...ordered],
    });
    this.agree(input, baseline);
    return { created: true, stepIds: ordered.map((s) => s.id), approved: !!input.agreed };
  }

  /** A plan agreed in chat skips the approval: record the choices and start building. */
  private agree(input: PlanInput, baseline?: string): void {
    const t = this.task;
    if (!input.agreed || !t || !baseline) {
      return;
    }
    t.phase = 'building';
    t.baseline ??= baseline;
    for (const [i, d] of (input.decided ?? []).entries()) {
      (t.decisions ??= {})[`decided-${i + 1}`] = { question: d.question, choice: d.choice };
    }
    this.c.emit('render');
  }

  private planCommands(input: PlanInput): Command[] {
    return parseCommands([
      {
        markdown: [
          input.brief,
          input.acceptance?.length ? `**Done when**\n${input.acceptance.map((a) => `- ${a}`).join('\n')}` : '',
          input.decided?.length ? `**Decided**\n${input.decided.map((d) => `- ${d.question} **${d.choice}**`).join('\n')}` : '',
        ]
          .filter(Boolean)
          .join('\n\n'),
      },
      ...(input.do ?? []),
      ...(input.decisions ?? []).map((d) => ({ decision: d })),
    ]);
  }

  setAuthor(stepId: string, author: TaskAuthor): void {
    const st = this.buildStep(stepId);
    if (st.task!.status !== 'planned') {
      throw new WalkthroughValidationError('Only planned steps can change author.');
    }
    st.task!.author = author;
    this.c.emit('render');
  }

  /** Decisions of the plan step that are still unanswered. */
  openDecisions(): Decision[] {
    const plan = this.c.wt()?.steps.find((s) => s.id === PLAN_STEP_ID);
    const answers = this.task?.decisions ?? {};
    return decisionsOf(plan).filter((d) => !answers[d.id]);
  }

  /** Record a decision (any step). Outside the plan, the agent is told right away. */
  answerDecision(stepId: string, decisionId: string, answer: DecisionAnswer): void {
    const wt = this.require();
    const step = wt.steps.find((s) => s.id === stepId);
    const block = decisionsOf(step).find((d) => d.id === decisionId);
    if (!step || !block) {
      throw new WalkthroughValidationError(`No decision "${decisionId}" on step "${stepId}".`);
    }
    const choice = answer.choice.trim();
    if (!choice) {
      throw new WalkthroughValidationError('Empty choice.');
    }
    const record = { question: block.question, choice, comment: answer.comment?.trim() || undefined };
    if (wt.task) {
      (wt.task.decisions ??= {})[decisionId] = record;
    } else {
      this.loose.set(decisionId, record);
    }
    if (step.id !== PLAN_STEP_ID || wt.task?.phase !== 'planning') {
      this.c.push({ type: 'decision_made', stepId, decisionId, question: block.question, choice, comment: answer.comment?.trim() || undefined });
    }
    this.c.emit('render');
  }

  approvePlan(baseline: string, comment?: string): void {
    const t = this.requireTask();
    if (t.phase !== 'planning') {
      throw new WalkthroughValidationError('The plan is already approved.');
    }
    const open = this.openDecisions();
    if (open.length) {
      throw new WalkthroughValidationError(`Answer the open decisions first: ${open.map((d) => d.id).join(', ')}`);
    }
    t.phase = 'building';
    t.baseline ??= baseline;
    const planIds = new Set(decisionsOf(this.c.wt()!.steps.find((s) => s.id === PLAN_STEP_ID)).map((d) => d.id));
    this.c.push({
      type: 'plan_approved',
      decisions: Object.entries(t.decisions ?? {})
        .filter(([id]) => planIds.has(id))
        .map(([id, d]) => ({ id, ...d })),
      steps: this.buildSteps().map((s) => ({ id: s.id, title: s.title, author: s.task!.author ?? 'agent' })),
      comment: comment?.trim() || undefined,
    });
    this.c.emit('render');
  }

  requestPlanChanges(comment: string): void {
    this.requireTask();
    if (!comment.trim()) {
      throw new WalkthroughValidationError('Say what should change.');
    }
    this.c.push({ type: 'plan_changes_requested', comment: comment.trim() });
    this.c.emit('render');
  }

  // ------------------------------------------------------------------ build

  /** Agent starts a step: checkpoint taken by the caller, learner is taken there. */
  beginStep(stepId: string, checkpoint: string, commands?: unknown[]): StepTask {
    const t = this.requireTask();
    if (t.phase === 'planning') {
      throw new WalkthroughValidationError('The plan has not been approved yet; wait for the plan_approved message.');
    }
    const st = this.buildStep(stepId);
    const busy = this.buildSteps().find((s) => s.id !== stepId && ['agent_working', 'awaiting_review', 'agent_reviewing'].includes(s.task!.status!));
    if (busy) {
      throw new WalkthroughValidationError(`Step "${busy.id}" is still in progress (${busy.task!.status}). Work one step at a time.`);
    }
    const task = st.task!;
    task.checkpoint = checkpoint;
    task.change = undefined;
    task.status = task.author === 'you' ? 'your_turn' : 'agent_working';
    if (commands) {
      st.do = [{ markdown: task.summary ?? '' }, ...parseCommands(commands)];
    }
    this.c.show(stepId);
    return task;
  }

  /** Agent finished writing: the step now shows the change for review (or for the learner to complete). */
  presentChange(stepId: string, change: Change, commands?: unknown[]): StepTask {
    const st = this.buildStep(stepId);
    const task = st.task!;
    if (task.status !== 'agent_working') {
      throw new WalkthroughValidationError(`Step "${stepId}" is ${task.status}; call begin_step first.`);
    }
    task.change = change;
    task.status = task.author === 'pair' ? 'your_turn' : 'awaiting_review';
    if (commands) {
      st.do = [{ markdown: task.summary ?? '' }, ...parseCommands(commands)];
    }
    this.c.show(stepId);
    return task;
  }

  /** `final`: the step's exact change (checkpoint → end checkpoint), recorded for later viewing. */
  approveStep(stepId: string, final?: Change): void {
    const st = this.buildStep(stepId);
    if (st.task!.status !== 'awaiting_review') {
      throw new WalkthroughValidationError('Nothing to approve on this step.');
    }
    st.task!.status = 'done';
    if (final) {
      st.task!.change = final;
    }
    const next = this.nextPlanned();
    this.c.push({
      type: 'change_approved',
      stepId,
      title: st.title,
      next: next && { id: next.id, title: next.title, author: next.task!.author ?? 'agent' },
    });
    this.c.emit('render');
  }

  requestChanges(stepId: string, comment: string): void {
    const st = this.buildStep(stepId);
    if (st.task!.status !== 'awaiting_review') {
      throw new WalkthroughValidationError('There is no change to comment on.');
    }
    if (!comment.trim()) {
      throw new WalkthroughValidationError('Say what should change.');
    }
    st.task!.status = 'agent_working';
    this.addThread(st, 'you', comment);
    this.c.push({ type: 'changes_requested', stepId, title: st.title, comment: comment.trim(), files: (st.task!.change?.files ?? []).map((f) => f.path) });
    this.c.emit('render');
  }

  /** Files were restored to the step's checkpoint by the caller. */
  reverted(stepId: string, files: string[], comment?: string): void {
    const st = this.buildStep(stepId);
    const task = st.task!;
    task.status = 'planned';
    task.change = undefined;
    if (comment?.trim()) {
      this.addThread(st, 'you', comment);
    }
    this.c.push({ type: 'step_reverted', stepId, title: st.title, comment: comment?.trim() || undefined, files });
    this.c.emit('render');
  }

  /** The learner finished their part (you / pair). */
  submitYourChange(stepId: string, change: Change, patch: string, note?: string): void {
    const st = this.buildStep(stepId);
    const task = st.task!;
    if (task.status !== 'your_turn') {
      throw new WalkthroughValidationError("It's not your turn on this step.");
    }
    task.change = change;
    task.status = 'agent_reviewing';
    if (note?.trim()) {
      this.addThread(st, 'you', note);
    }
    this.c.push({
      type: 'your_change_submitted',
      stepId,
      title: st.title,
      author: task.author ?? 'you',
      note: note?.trim() || undefined,
      files: change.files.map((f) => f.path),
      patch,
    });
    this.c.emit('render');
  }

  /** Agent's verdict on the learner's change. */
  reviewStep(stepId: string, approved: boolean, feedback: string, final?: Change): void {
    const st = this.buildStep(stepId);
    const task = st.task!;
    if (task.status !== 'agent_reviewing') {
      throw new WalkthroughValidationError(`Step "${stepId}" is not waiting for your review (${task.status}).`);
    }
    task.status = approved ? 'done' : 'your_turn';
    if (approved && final) {
      task.change = final;
    }
    this.addThread(st, 'agent', feedback);
    this.c.emit('render');
  }

  /** Wrap-up: summary, whole-task change, PR description. */
  finish(input: { do?: unknown[]; prDescription?: string }, change?: Change): NormalizedStep {
    const wt = this.require();
    const t = this.requireTask();
    const open = this.buildSteps().filter((s) => s.task!.status !== 'done');
    if (open.length) {
      throw new WalkthroughValidationError(`Steps not done yet: ${open.map((s) => `${s.id} (${s.task!.status})`).join(', ')}`);
    }
    t.phase = 'done';
    t.prDescription = input.prDescription;
    const step: NormalizedStep = { id: WRAPUP_STEP_ID, title: 'Wrap-up', task: { role: 'wrapup', change }, do: parseCommands(input.do ?? []) };
    const i = wt.steps.findIndex((s) => s.id === WRAPUP_STEP_ID);
    if (i >= 0) {
      wt.steps[i] = step;
    } else {
      wt.steps.push(step);
    }
    this.c.show(WRAPUP_STEP_ID);
    return step;
  }

  nextPlanned(): NormalizedStep | undefined {
    return this.buildSteps().find((s) => s.task!.status === 'planned');
  }

  status(stepId: string): TaskStatus | undefined {
    return this.c.wt()?.steps.find((s) => s.id === stepId)?.task?.status;
  }

  // ---------------------------------------------------------------- helpers

  private addThread(st: NormalizedStep, from: 'you' | 'agent', text: string): void {
    (st.task!.thread ??= []).push({ from, text: text.trim() });
  }

  private require(): NormalizedWalkthrough {
    const wt = this.c.wt();
    if (!wt) {
      throw new WalkthroughValidationError('No walkthrough is loaded.');
    }
    return wt;
  }

  private requireTask(): NonNullable<NormalizedWalkthrough['task']> {
    const t = this.require().task;
    if (!t) {
      throw new WalkthroughValidationError('The loaded walkthrough is not a guided task (create one with propose_plan).');
    }
    return t;
  }

  private buildStep(stepId: string): NormalizedStep {
    this.requireTask();
    const st = this.c.wt()!.steps.find((s) => s.id === stepId);
    if (!st || st.task?.role !== 'build') {
      throw new WalkthroughValidationError(`No build step "${stepId}". Steps: ${this.buildSteps().map((s) => s.id).join(', ')}`);
    }
    return st;
  }
}
