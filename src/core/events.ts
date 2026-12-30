/**
 * Queue of learner-originated events that the agent consumes via the
 * `wait_for_event` MCP tool (long-poll). MCP is client-initiated, so this is
 * how the learner's actions (answers, submissions, questions) reach the agent.
 */

export type SessionEvent =
  | { type: 'step_changed'; stepId: string; index: number; title: string; /** Title of the detour the step belongs to. */ detour?: string }
  | { type: 'walkthrough_loaded'; title: string; path?: string }
  | { type: 'walkthrough_finished'; title: string; /** Set when it was a replay. */ replay?: { commentsSent: number } }
  | {
      type: 'quiz_answered';
      stepId: string;
      /** Index of the command in the step's `do`. */
      command: number;
      question: string;
      kind: 'single' | 'multiple' | 'free';
      /** For choice quizzes: selected option texts. */
      selected?: string[];
      /** For free-text quizzes. */
      text?: string;
      /** Set for choice quizzes (graded locally). Free-text needs `grade_quiz`. */
      correct?: boolean;
      referenceAnswer?: string;
      needsGrading: boolean;
    }
  | {
      type: 'exercise_submitted';
      stepId: string;
      /** Index of the command in the step's `do`. */
      command: number;
      prompt: string;
      rubric?: string;
      solution?: string;
      files?: string[];
      diff: string;
      note?: string;
      attempt: number;
      needsGrading: boolean;
    }
  // ---- replays
  | {
      type: 'replay_reviewed';
      title: string;
      /** Commit the comments' line numbers refer to (the replayed version). */
      version: string;
      reasons: 'author' | 'inferred';
      comments: { id: string; stepId: string; step: string; path?: string; lines?: [number, number]; code?: string; text: string }[];
      note?: string;
    }
  // ---- guided tasks
  | {
      type: 'plan_approved';
      decisions: { id: string; question: string; choice: string; comment?: string }[];
      steps: { id: string; title: string; author: string }[];
      comment?: string;
    }
  | { type: 'plan_changes_requested'; comment: string }
  | { type: 'decision_made'; stepId: string; decisionId: string; question: string; choice: string; comment?: string }
  | { type: 'change_approved'; stepId: string; title: string; next?: { id: string; title: string; author: string } }
  | { type: 'changes_requested'; stepId: string; title: string; comment: string; files: string[] }
  | { type: 'step_reverted'; stepId: string; title: string; comment?: string; files: string[] }
  | { type: 'your_change_submitted'; stepId: string; title: string; author: string; note?: string; files: string[]; patch: string }
  | {
      type: 'user_question';
      questionId: string;
      stepId?: string;
      text: string;
      /** The learner explicitly asked for the answer as a detour. */
      wantsDetour?: boolean;
      /** Title of the detour the learner is in, if any. */
      inDetour?: string;
    };

export type StampedEvent = SessionEvent & { seq: number; at: string };

type Waiter = { resolve: (events: StampedEvent[]) => void; timer: ReturnType<typeof setTimeout> };

const MAX_QUEUE = 200;

export class EventQueue {
  private queue: StampedEvent[] = [];
  private waiters = new Set<Waiter>();
  private seq = 0;
  private listenerChange?: (listening: boolean) => void;
  private sink?: (event: StampedEvent) => boolean;

  onListeningChange(fn: (listening: boolean) => void): void {
    this.listenerChange = fn;
  }

  get agentListening(): boolean {
    return this.waiters.size > 0;
  }

  get pending(): number {
    return this.queue.length;
  }

  /**
   * A sink takes ownership of events it returns true for (e.g. the opencode
   * bridge pushing them into the agent's session) so they are not also queued
   * for wait_for_event. If delivery later fails, it calls `requeue`.
   */
  setSink(sink: ((event: StampedEvent) => boolean) | undefined): void {
    this.sink = sink;
  }

  push(event: SessionEvent): void {
    const stamped = { ...event, seq: ++this.seq, at: new Date().toISOString() } as StampedEvent;
    if (this.sink?.(stamped)) {
      return;
    }
    this.enqueue(stamped);
  }

  /** Put back an event a sink failed to deliver. */
  requeue(event: StampedEvent): void {
    this.enqueue(event);
  }

  private enqueue(stamped: StampedEvent): void {
    this.queue.push(stamped);
    if (this.queue.length > MAX_QUEUE) {
      this.queue.splice(0, this.queue.length - MAX_QUEUE);
    }
    // Hand everything queued to the first waiter.
    const first = this.waiters.values().next();
    if (!first.done) {
      this.settle(first.value, this.drain());
    }
  }

  /** Drain queued events, waiting up to `timeoutMs` for at least one. */
  wait(timeoutMs: number, signal?: AbortSignal): Promise<StampedEvent[]> {
    if (this.queue.length > 0) {
      return Promise.resolve(this.drain());
    }
    return new Promise((resolve) => {
      const waiter: Waiter = {
        resolve,
        timer: setTimeout(() => this.settle(waiter, []), timeoutMs),
      };
      signal?.addEventListener('abort', () => this.settle(waiter, []), { once: true });
      this.waiters.add(waiter);
      if (this.waiters.size === 1) {
        this.listenerChange?.(true);
      }
    });
  }

  clear(): void {
    this.queue = [];
  }

  private drain(): StampedEvent[] {
    const out = this.queue;
    this.queue = [];
    return out;
  }

  private settle(waiter: Waiter, events: StampedEvent[]): void {
    if (!this.waiters.delete(waiter)) {
      return;
    }
    clearTimeout(waiter.timer);
    waiter.resolve(events);
    if (this.waiters.size === 0) {
      this.listenerChange?.(false);
    }
  }
}
