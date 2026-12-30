/**
 * Transport-neutral tool definitions. The same tools are served
 *  - over Streamable HTTP (src/core/mcpServer.ts) for any MCP client, and
 *  - straight into opencode v2 via its client-MCP WebSocket (src/opencode/bridge.ts),
 *    where every call carries the calling opencode session id.
 */
import { z } from 'zod';
import { AGENT_PROTOCOL } from './guide';
import {
  CommandSchema,
  DecisionSchema,
  Location,
  LocationSchema,
  ChangedFile,
  NormalizedWalkthrough,
  StepSchema,
  TASK_AUTHORS,
  WalkthroughSchema,
  parseWalkthrough,
  walkthroughJsonSchema,
} from './schema';
import type { Remaining, ReplayCheck } from './replay';
import { Session } from './session';

export interface McpHost {
  readonly session: Session;
  /** Load a walkthrough file (workspace-relative or absolute). */
  loadFromPath(path: string): Promise<NormalizedWalkthrough>;
  /** Workspace-relative paths of walkthrough files. */
  listWalkthroughs(): Promise<string[]>;
  /** Save the current walkthrough; returns the path written. */
  /** `repin`: record the current HEAD as the walkthrough's commit. */
  save(path?: string, opts?: { repin?: boolean }): Promise<string>;
  /** What the learner is looking at right now (active file, selection…). */
  editorContext(): unknown;
  /**
   * An agent identified by an opencode session id called a tool. `claim` is true
   * for calls that take ownership of the walkthrough (loading / presenting).
   */
  agentCalled?(sessionID: string, claim: boolean): void;
  /** Extra state merged into get_state (e.g. the opencode link). */
  extraState?(): Record<string, unknown>;
  /** Guided-task support; tasks are unavailable without it. */
  task?: TaskHost;
  /** Replays of finished changes; unavailable without git. */
  replay?: ReplayHost;
  /** Line history of a snippet (for writing history commands), oldest first. */
  snippetHistory?(at: Location): Promise<unknown>;
  /** Call hierarchy from the language server (for building traces). */
  callTree?(at: Location, direction: 'outgoing' | 'incoming', depth: number): Promise<CallNode>;
  log(message: string): void;
}

/** Checkpoints and persistence for guided tasks (git in the extension). */
export interface TaskHost {
  /** Snapshot the working tree; returns a checkpoint id. */
  checkpoint(label: string): Promise<string>;
  /** Changes since a checkpoint, until now. */
  diff(from: string): Promise<{ files: ChangedFile[]; patch: string }>;
  /** Changes between two checkpoints. */
  diffBetween(from: string, to: string): Promise<{ files: ChangedFile[]; patch: string }>;
  /** Save the task walkthrough (choosing a file for a new task); returns the path. */
  saveTask(): Promise<string | undefined>;
}

/** Freezes changes and dry-runs replays of them (git in the extension). */
export interface ReplayHost {
  prepare(diff: string): Promise<PreparedReplay>;
  check(wt: NormalizedWalkthrough): Promise<ReplayCheck>;
}

export interface PreparedReplay {
  /** Goes into the walkthrough, with `reasons` added. */
  replay: { from: string; to: string; label: string };
  commits: { sha: string; subject: string; author: string }[];
  files: (Pick<ChangedFile, 'path' | 'status' | 'added' | 'removed'> & { patch?: string })[];
}

export interface CallNode {
  name: string;
  detail?: string;
  /** Ready to use as a trace hop location. */
  at: { path: string; symbol?: string; lines: [number, number] };
  calls?: CallNode[];
  /** More calls were cut off. */
  truncated?: boolean;
}

export interface ToolContext {
  /** opencode session that issued the call, when known. */
  sessionID?: string;
  signal?: AbortSignal;
}

export interface ToolDef {
  name: string;
  title?: string;
  description: string;
  input: z.ZodRawShape;
  annotations?: { readOnlyHint?: boolean; destructiveHint?: boolean };
  /** Takes ownership of the walkthrough for the calling session. */
  claims?: boolean;
  /** Not offered where learner events are pushed to the agent (opencode). */
  pollOnly?: boolean;
  run(args: any, ctx: ToolContext): Promise<unknown>;
}

export const MAX_WAIT_SECONDS = 300;

export function defineTools(host: McpHost): ToolDef[] {
  const s = host.session;
  const stepTarget = z
    .union([z.number().int(), z.string()])
    .describe('0-based index, a step id, or one of "next", "prev", "first", "last".');

  return [
    {
      name: 'get_authoring_guide',
      title: 'Walkthrough authoring guide',
      description:
        'Returns the walkthrough JSON Schema and the agent protocol (how to drive the session, grade, answer questions). Call this once before authoring or editing walkthroughs.',
      input: {},
      annotations: { readOnlyHint: true },
      run: async () => ({ protocol: AGENT_PROTOCOL, schema: walkthroughJsonSchema() }),
    },
    {
      name: 'link_session',
      description:
        "Link the walkthrough open in the learner's VS Code to THIS opencode session, so their answers, submissions and questions arrive here as [Nautilus] messages. Call it when the user asks to connect/link to Nautilus. (Loading or presenting a walkthrough also links automatically.)",
      input: {},
      claims: true,
      run: async (_args, ctx) => {
        if (!ctx.sessionID) {
          throw new Error('Only available from opencode (the call carries the session id).');
        }
        return { linked: ctx.sessionID, walkthrough: s.walkthrough?.title ?? null };
      },
    },
    {
      name: 'list_walkthroughs',
      description: 'List walkthrough files (*.walkthrough.json) in the workspace.',
      input: {},
      annotations: { readOnlyHint: true },
      run: async () => ({ files: await host.listWalkthroughs() }),
    },
    {
      name: 'load_walkthrough',
      description:
        "Open a walkthrough in the learner's VS Code, either from a file or from an inline object. Replaces any walkthrough currently loaded. In opencode, this also links the walkthrough to your session so the learner's answers, submissions and questions are sent to you as messages.",
      input: {
        path: z.string().optional().describe('Workspace-relative path of a .walkthrough.json file.'),
        walkthrough: WalkthroughSchema.optional().describe('Inline walkthrough (alternative to path).'),
        savePath: z
          .string()
          .optional()
          .describe('With an inline walkthrough: workspace-relative file to save it to (should end in .walkthrough.json).'),
        startAt: stepTarget.optional(),
      },
      claims: true,
      run: async ({ path, walkthrough, savePath, startAt }) => {
        if (path) {
          await host.loadFromPath(path);
        } else if (walkthrough) {
          const wt = parseWalkthrough(walkthrough);
          await requireWorkingReplay(host, wt);
          s.load(wt, { origin: 'agent' });
          if (savePath) {
            await host.save(savePath);
          }
        } else {
          throw new Error('Provide either `path` or `walkthrough`.');
        }
        if (startAt !== undefined) {
          s.goto(startAt, 'agent');
        }
        const notShown = await requireWorkingReplay(host, s.walkthrough!);
        return {
          ...(s.snapshot() as object),
          ...(notShown?.length && {
            notShown,
            warning: 'No `write` covers these changes. The user is told so at the end of the replay. Add writes for whatever matters, and mention the rest (lockfiles, generated files) in a say.',
          }),
        };
      },
    },
    {
      name: 'prepare_replay',
      description:
        'Replays (watching a finished change being rebuilt block by block, with narration): freeze the change to replay and return its diff. Call it before writing a replay, then put the returned `replay` in the walkthrough and build the steps with `write` commands (see the nautilus-replay skill). The frozen version does not follow later edits, so the code can keep changing while the user watches.',
      input: {
        diff: z
          .string()
          .optional()
          .describe('"worktree" (default: uncommitted changes, new files included), a commit ("abc123"), "A..B", "main...feature" (PR-style), or "main...worktree" (everything on this branch, committed or not).'),
      },
      run: async ({ diff }) => {
        if (!host.replay) {
          throw new Error('Replays need a git repository in the VS Code workspace.');
        }
        return host.replay.prepare(diff ?? 'worktree');
      },
    },
    {
      name: 'explore_calls',
      description:
        'Call hierarchy from the language server, to build a trace block (a hop-by-hop tour of a call chain) from real calls instead of guesses. Give the starting function; returns a tree of outgoing calls (what it calls) or incoming calls (who calls it) with locations usable directly as hop `at`s. Pick the path that matters, then write the trace with a say/show per hop.',
      input: {
        at: LocationSchema.describe('The function/method to start from (prefer `symbol`).'),
        direction: z.enum(['outgoing', 'incoming']).optional().describe('Default outgoing.'),
        depth: z.number().int().min(1).max(4).optional().describe('Levels to expand (default 2).'),
      },
      annotations: { readOnlyHint: true },
      run: async ({ at, direction, depth }) => {
        if (!host.callTree) {
          throw new Error('Call hierarchy is not available here.');
        }
        return host.callTree(at, direction ?? 'outgoing', depth ?? 2);
      },
    },
    {
      name: 'snippet_history',
      description:
        'The line history of a snippet (`git log -L`), oldest first: every commit that changed those lines, with its full message, author, date and the diff of just the snippet. Use it to write a history block: read why the code was introduced and why each change was made, pick the revisions that tell the story, and write a say/show for each.',
      input: {
        at: LocationSchema.describe('The snippet as it is today (symbol, match or lines).'),
      },
      annotations: { readOnlyHint: true },
      run: async ({ at }) => {
        if (!host.snippetHistory) {
          throw new Error('Snippet history needs a git repository.');
        }
        return host.snippetHistory(at);
      },
    },
    {
      name: 'get_state',
      description:
        'Current session state: loaded walkthrough, current step (full content), step list with completion, quiz/exercise progress, unanswered learner questions, and what the learner has open in the editor.',
      input: {},
      annotations: { readOnlyHint: true },
      run: async () => ({
        session: s.snapshot(),
        editor: host.editorContext(),
        agentListening: s.events.agentListening,
        ...host.extraState?.(),
      }),
    },
    {
      name: 'get_walkthrough',
      description: 'Return the full walkthrough JSON currently loaded (including ephemeral live steps, flagged).',
      input: {},
      annotations: { readOnlyHint: true },
      run: async () => s.walkthrough ?? { loaded: false },
    },
    {
      name: 'goto_step',
      description: 'Move the learner to a step and play it.',
      input: { step: stepTarget },
      run: async ({ step }) => {
        const st = s.goto(step, 'agent');
        return { index: s.index, id: st.id, title: st.title };
      },
    },
    {
      name: 'upsert_step',
      description:
        'Add a step to the main path, or replace the existing step with the same id (e.g. rewrite a step the learner found confusing; they see a notice). For side explanations use add_detour instead. Changes are in-memory until save_walkthrough.',
      input: {
        step: StepSchema,
        position: z
          .union([z.enum(['end', 'after_current', 'before_current']), z.number().int().min(0)])
          .optional()
          .describe('Where to insert a new step (ignored when replacing). Default "end".'),
        go: z.boolean().optional().describe('Navigate the learner to this step now. Default false.'),
      },
      run: async ({ step, position, go }) => {
        const r = s.upsertStep(step, position ?? 'end', go ?? false);
        return { index: r.index, id: r.step.id, replaced: r.replaced, currentIndex: s.index };
      },
    },
    {
      name: 'remove_step',
      description: 'Remove a step by id.',
      input: { id: z.string() },
      annotations: { destructiveHint: true },
      run: async ({ id }) => {
        s.removeStep(id);
        return { removed: id, currentIndex: s.index, stepCount: s.walkthrough?.steps.length };
      },
    },
    {
      name: 'present',
      description:
        "Say or show something to the learner RIGHT NOW, as an aside in the current step's discussion: `text`, and `do` commands that run immediately (open, highlight, clear, scroll, say, wait, markdown). For a quick \"look here\". For a quiz or anything longer, use add_detour. Works even with no walkthrough loaded.",
      input: {
        text: z.string().optional().describe('Shown in the discussion (Markdown).'),
        do: z.array(CommandSchema).optional().describe('Run now, e.g. [{ "open": { "path": "src/a.ts", "symbol": "f" } }, { "say": "This is where it happens." }].'),
      },
      claims: true,
      run: async ({ text, do: commands }) => {
        s.present(text, commands);
        return { ok: true, step: s.currentStep?.id };
      },
    },
    {
      name: 'add_detour',
      description:
        "Deviate from the walkthrough to elaborate something: insert a detour (one or more steps) that branches off a main-path step, typically to answer a learner's question that needs more than a sentence or two, or code shown. It is inserted after the step where the question was asked (even if the learner has moved on) and OFFERED to the learner (\"Your agent prepared a detour… [Take it]\"), who returns to where they were when it ends. Use navigate: \"now\" only if they asked to be shown right away. Agent-made detours are temporary unless keep: true (or the learner keeps them), in which case save_walkthrough stores them as optional side trips for future learners.",
      input: {
        title: z.string().describe('Short title of the detour, e.g. "Why the cart is validated twice".'),
        steps: z.array(StepSchema).min(1).describe('The detour\'s steps (scripts: open, highlight, say, maybe a quiz to check understanding). Usually 1-3.'),
        questionId: z.string().optional().describe('The learner question this answers (from a user_question event). Links the detour to it in the panel.'),
        answer: z.string().optional().describe('Optional one- or two-sentence answer shown under the question, next to the offer.'),
        afterStep: z.string().optional().describe('Main-path step id to branch from. Default: where the question was asked, else the current step.'),
        keep: z.boolean().optional().describe('Save it with the walkthrough as a permanent side trip. Default false.'),
        navigate: z.enum(['offer', 'now']).optional().describe('offer (default): the learner chooses when. now: take them there immediately.'),
      },
      run: async (args) => s.addDetour(args),
    },
    {
      name: 'manage_detour',
      description:
        'Act on an existing detour: take (move the learner into it), return (bring them back to where they left the main path), keep (save it with the walkthrough for future learners), drop (remove it).',
      input: {
        detourId: z.string().optional().describe('Detour id (required except for return).'),
        action: z.enum(['take', 'return', 'keep', 'drop']),
      },
      run: async ({ detourId, action }) => {
        if (action === 'return') {
          s.returnFromDetour('agent');
        } else if (!detourId) {
          throw new Error('detourId is required for ' + action);
        } else if (action === 'take') {
          s.takeDetour(detourId, 'agent');
        } else if (action === 'keep') {
          s.keepDetour(detourId);
        } else {
          s.dropDetour(detourId);
        }
        return { currentStep: s.currentStep?.id, detours: s.detours() };
      },
    },
    // ------------------------------------------------------------ guided tasks
    {
      name: 'propose_plan',
      description:
        'Guided task (writing new code step by step with the learner): create the task walkthrough from the plan (or revise the plan of the current one; started/done steps are kept) and link it to your session. Normally the plan is settled with the learner in chat FIRST: pass agreed: true and the choices made as `decided`, and the task starts right away (call begin_step next). Without agreed, the plan is shown in VS Code for approval: STOP until a plan_approved message arrives (decisions and step authors may have changed).',
      input: {
        title: z.string().describe('Task title, e.g. "Add retry to payment capture".'),
        brief: z.string().describe('The task as given, and the approach in a few sentences (Markdown).'),
        acceptance: z.array(z.string()).optional().describe('What "done" means, as checkable statements.'),
        steps: z
          .array(
            z.object({
              id: z.string().describe('Stable kebab-case id, e.g. "retry-policy".'),
              title: z.string(),
              author: z.enum(TASK_AUTHORS).optional().describe('agent (default): you write, they review. you: the learner writes, you review. pair: you write a skeleton with TODOs, they complete it.'),
              summary: z.string().describe('What this step changes and why (Markdown, 1-3 sentences).'),
              files: z.array(z.string()).optional().describe('Files it will touch.'),
            }),
          )
          .min(1)
          .describe('3-8 small, reviewable steps in the order they will be built. Each should leave the code compiling.'),
        decisions: z
          .array(DecisionSchema)
          .optional()
          .describe('Real choices for the learner to make before you start (approach, naming, where code lives). Mark your recommendation.'),
        do: z
          .array(CommandSchema)
          .optional()
          .describe('Present the approach as a short script: open/highlight each place that will change (named highlights, color "info"), each followed by a one-sentence say.'),
        agreed: z.boolean().optional().describe('The learner agreed to this plan in chat: skip the approval in VS Code and start building.'),
        decided: z
          .array(z.object({ question: z.string(), choice: z.string() }))
          .optional()
          .describe('With agreed: the choices made in chat (approach, naming…), recorded on the plan step.'),
      },
      claims: true,
      run: async (args) => {
        requireTaskHost(host);
        const baseline = args.agreed && !s.walkthrough?.task?.baseline ? await host.task!.checkpoint('baseline') : s.walkthrough?.task?.baseline;
        const r = s.task.proposePlan(args, baseline);
        const file = await host.task!.saveTask();
        const first = s.task.buildSteps().find((st) => st.task!.status === 'planned');
        return {
          ...r,
          file,
          next: r.approved
            ? first
              ? `The plan is in the learner's VS Code. Call begin_step for "${first.id}".`
              : 'All steps done: call finish_task.'
            : 'Wait for the learner: a plan_approved or plan_changes_requested message will arrive. Do not write code yet.',
        };
      },
    },
    {
      name: 'begin_step',
      description:
        "Guided task: start the next step. Takes a checkpoint (so the step's diff and revert are exact) and moves the learner to it. Optionally add `do`: open where the code will go, a few says, a decision. For agent/pair steps, then write the code and call present_change. For learner-written steps (author: you), do NOT write the code: give hints/spotlights here and wait for their submission.",
      input: {
        stepId: z.string(),
        do: z.array(CommandSchema).optional().describe("Played on the step after its summary (replaces the step's earlier commands)."),
      },
      run: async ({ stepId, do: blocks }) => {
        requireTaskHost(host);
        const checkpoint = await host.task!.checkpoint(`${stepId}-${Date.now()}`);
        const t = s.task.beginStep(stepId, checkpoint, blocks);
        await host.task!.saveTask();
        return {
          status: t.status,
          next:
            t.author === 'you'
              ? 'The learner writes this step. Do not edit the code; wait for a your_change_submitted message, then review_step.'
              : 'Write the code for this step only, then call present_change.',
        };
      },
    },
    {
      name: 'present_change',
      description:
        "Guided task: show the step's change to the learner. Nautilus computes the diff since begin_step and highlights it in the editor. Pass `do` explaining it: highlight each key part of the new code (color added; side old for removed code in a diff), each followed by a one- or two-sentence say on what changed and why; optionally a quick quiz at the end. For pair steps, explain the TODOs the learner must complete. Then STOP and wait for change_approved / changes_requested / step_reverted (or your_change_submitted for pair steps).",
      input: {
        stepId: z.string(),
        do: z.array(CommandSchema).optional().describe("The explanation as a script (replaces the step's earlier commands)."),
      },
      run: async ({ stepId, do: blocks }) => {
        requireTaskHost(host);
        const step = s.walkthrough?.steps.find((x) => x.id === stepId);
        const from = step?.task?.checkpoint;
        if (!from) {
          throw new Error(`Step "${stepId}" has no checkpoint; call begin_step first.`);
        }
        const d = await host.task!.diff(from);
        const t = s.task.presentChange(stepId, { from, files: d.files }, blocks);
        await host.task!.saveTask();
        return {
          status: t.status,
          files: d.files.map((f) => `${f.status} ${f.path} (+${f.added} -${f.removed})`),
          warning: d.files.length ? undefined : 'No files changed since begin_step. Is that intended?',
          next: 'Stop here and wait for the learner.',
        };
      },
    },
    {
      name: 'review_step',
      description: "Guided task: your verdict on the learner's submitted change (after your_change_submitted). Approved → the step is done; otherwise it goes back to them with your feedback.",
      input: {
        stepId: z.string(),
        approved: z.boolean(),
        feedback: z.string().describe('Markdown: what is good, what to fix (nudge, don\'t rewrite it for them).'),
      },
      run: async ({ stepId, approved, feedback }) => {
        requireTaskHost(host);
        s.task.reviewStep(stepId, approved, feedback, approved ? await finalChange(host, stepId) : undefined);
        await host.task!.saveTask();
        const next = s.task.nextPlanned();
        return {
          status: s.task.status(stepId),
          next: approved ? (next ? `Call begin_step for "${next.id}".` : 'All steps done: call finish_task.') : 'Wait for their next submission.',
        };
      },
    },
    {
      name: 'finish_task',
      description:
        'Guided task: all steps are done. Adds a wrap-up step with the whole change since the plan was approved, your short spoken summary as `do` (what was built, how it fits, what to watch), optionally a 1-2 question quiz on the new code, and a PR description the learner can copy.',
      input: {
        do: z.array(CommandSchema).optional().describe('The wrap-up script: highlights + says summarizing the work, e.g. a quiz on the new code, a run button for the tests.'),
        prDescription: z.string().describe('PR description in Markdown: summary, changes, how to test.'),
      },
      run: async ({ do: commands, prDescription }) => {
        requireTaskHost(host);
        const baseline = s.walkthrough?.task?.baseline;
        const d = baseline ? await host.task!.diff(baseline) : undefined;
        s.task.finish({ do: commands, prDescription }, d && baseline ? { from: baseline, files: d.files } : undefined);
        const file = await host.task!.saveTask();
        return { file, files: d?.files.map((f) => f.path) };
      },
    },
    {
      name: 'save_walkthrough',
      description:
        'Write the current walkthrough to disk (ephemeral live steps are dropped). A walkthrough without a `commit` is pinned to the current HEAD on save; pass repin: true after updating an existing walkthrough to newer code.',
      input: {
        path: z.string().optional().describe('Workspace-relative path. Defaults to the file it was loaded from.'),
        repin: z.boolean().optional().describe("Record the learner's current HEAD as the commit the walkthrough is written against (after you've checked its anchors and narration against the current code)."),
      },
      run: async ({ path, repin }) => ({ saved: await host.save(path, { repin }) }),
    },
    {
      name: 'wait_for_event',
      description:
        'Long-poll for learner activity: quiz_answered, exercise_submitted, user_question, replay_reviewed (review comments on a replay), step_changed, walkthrough_loaded, walkthrough_finished. Returns all queued events, or an empty list on timeout. While the learner is in a walkthrough, call this in a loop and react (grade_exercise, grade_quiz, answer_question, present, upsert_step). The panel shows the learner whether you are listening.',
      input: {
        timeoutSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(`Max seconds to wait (default 50, max ${MAX_WAIT_SECONDS}). 0 = return immediately.`),
      },
      annotations: { readOnlyHint: true },
      pollOnly: true,
      run: async ({ timeoutSeconds }, ctx) => {
        const events = await s.events.wait((timeoutSeconds ?? 50) * 1000, ctx.signal);
        return { events, hint: events.length === 0 ? 'No activity yet; call wait_for_event again.' : undefined };
      },
    },
    {
      name: 'grade_exercise',
      description: 'Give the learner feedback on an exercise submission (from an exercise_submitted event).',
      input: {
        stepId: z.string(),
        command: z.number().int().min(0).describe('`command` from the event: the index in the step\'s `do`.'),
        passed: z.boolean(),
        feedback: z.string().describe('Markdown feedback: what is good, what is wrong, a nudge (not the full answer) if failed.'),
      },
      run: async ({ stepId, command, passed, feedback }) => {
        s.gradeExercise(stepId, command, passed, feedback);
        return { ok: true };
      },
    },
    {
      name: 'grade_quiz',
      description: 'Grade a free-text quiz answer (from a quiz_answered event with needsGrading: true). Can also override choice quizzes.',
      input: {
        stepId: z.string(),
        command: z.number().int().min(0).describe('`command` from the event: the index in the step\'s `do`.'),
        correct: z.boolean(),
        feedback: z.string().optional().describe('Markdown feedback.'),
      },
      run: async ({ stepId, command, correct, feedback }) => {
        s.gradeQuiz(stepId, command, correct, feedback);
        return { ok: true };
      },
    },
    {
      name: 'answer_question',
      description:
        "Answer a question the learner typed (user_question event). The answer goes into the step's discussion under the question, and `do` commands run right away, so you can point at code while answering: [{ \"highlight\": { \"path\": \"src/a.ts\", \"match\": \"retry(\" } }, { \"say\": \"This is the retry.\" }]. If it needs more depth or a quiz (or wantsDetour is true), build a detour with add_detour (questionId, answer) instead.",
      input: {
        questionId: z.string(),
        answer: z.string().describe('Markdown answer, a few sentences.'),
        do: z.array(CommandSchema).optional().describe('Commands run as the answer arrives: open, highlight, clear, scroll, say, wait, markdown.'),
      },
      run: async ({ questionId, answer, do: commands }) => {
        s.answerQuestion(questionId, answer, commands);
        return { ok: true };
      },
    },
  ];
}

/** Exact change of a finished step: its checkpoint → a new end checkpoint. */
export async function finalChange(host: McpHost, stepId: string): Promise<{ from: string; to: string; files: ChangedFile[] } | undefined> {
  const from = host.session.walkthrough?.steps.find((x) => x.id === stepId)?.task?.checkpoint;
  if (!from || !host.task) {
    return undefined;
  }
  const to = await host.task.checkpoint(`${stepId}-end-${Date.now()}`);
  const d = await host.task.diffBetween(from, to);
  return { from, to, files: d.files };
}

function requireTaskHost(host: McpHost): void {
  if (!host.task) {
    throw new Error('Guided tasks are not available here (they need a git repository in the VS Code workspace).');
  }
}

/** Refuse a replay whose blocks can't be found in its change; returns what it leaves out. */
export async function requireWorkingReplay(host: Pick<McpHost, 'replay'>, wt: NormalizedWalkthrough): Promise<Remaining[] | undefined> {
  if (!wt.replay) {
    return undefined;
  }
  if (!host.replay) {
    throw new Error('Replays need a git repository in the VS Code workspace.');
  }
  const { problems, notShown } = await host.replay.check(wt);
  if (problems.length) {
    throw new Error(`The replay was not loaded: some commands don't fit the change.\n${problems.join('\n')}`);
  }
  return notShown;
}

export type ToolResult = { content: { type: 'text'; text: string }[]; isError?: boolean };

/** Validate args, track the caller, run, and wrap the result / error as MCP content. */
export async function invokeTool(host: McpHost, tool: ToolDef, rawArgs: unknown, ctx: ToolContext): Promise<ToolResult> {
  try {
    const parsed = z.object(tool.input).safeParse(rawArgs ?? {});
    if (!parsed.success) {
      throw new Error(`Invalid arguments for ${tool.name}:\n${z.prettifyError(parsed.error)}`);
    }
    const value = await tool.run(parsed.data, ctx);
    if (ctx.sessionID) {
      host.agentCalled?.(ctx.sessionID, !!tool.claims);
    }
    return { content: [{ type: 'text', text: JSON.stringify(value, null, 2) }] };
  } catch (err) {
    return { isError: true, content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }] };
  }
}

/** JSON Schema for a tool's arguments (used by the opencode client-MCP transport). */
export function toolJsonSchema(tool: ToolDef): Record<string, unknown> {
  const { $schema: _s, ...schema } = z.toJSONSchema(z.object(tool.input), { target: 'draft-7', io: 'input' }) as Record<string, unknown>;
  return schema;
}
