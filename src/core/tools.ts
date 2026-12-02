/**
 * Transport-neutral tool definitions. The same tools are served
 *  - over Streamable HTTP (src/core/mcpServer.ts) for any MCP client, and
 *  - straight into opencode v2 via its client-MCP WebSocket (src/opencode/bridge.ts),
 *    where every call carries the calling opencode session id.
 */
import { z } from 'zod';
import { AGENT_PROTOCOL } from './guide';
import { BlockSchema, NormalizedWalkthrough, StepSchema, WalkthroughSchema, parseWalkthrough, walkthroughJsonSchema } from './schema';
import { Session } from './session';

export interface McpHost {
  readonly session: Session;
  /** Load a walkthrough file (workspace-relative or absolute). */
  loadFromPath(path: string): Promise<NormalizedWalkthrough>;
  /** Workspace-relative paths of walkthrough files. */
  listWalkthroughs(): Promise<string[]>;
  /** Save the current walkthrough; returns the path written. */
  save(path?: string): Promise<string>;
  /** What the learner is looking at right now (active file, selection…). */
  editorContext(): unknown;
  /**
   * An agent identified by an opencode session id called a tool. `claim` is true
   * for calls that take ownership of the walkthrough (loading / presenting).
   */
  agentCalled?(sessionID: string, claim: boolean): void;
  /** Extra state merged into get_state (e.g. the opencode link). */
  extraState?(): Record<string, unknown>;
  log(message: string): void;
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
          s.load(parseWalkthrough(walkthrough), { origin: 'agent' });
          if (savePath) {
            await host.save(savePath);
          }
        } else {
          throw new Error('Provide either `path` or `walkthrough`.');
        }
        if (startAt !== undefined) {
          s.goto(startAt, 'agent');
        }
        return s.snapshot();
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
      description: 'Move the learner to a step. Runs its spotlight / narration.',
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
        'Show blocks to the learner IMMEDIATELY as a one-step temporary detour off the current step (they return with Next; not saved). For a quick "look here". To elaborate a question without interrupting, prefer add_detour (offered, can span several steps). Works even with no walkthrough loaded.',
      input: {
        blocks: z.array(BlockSchema).min(1),
        title: z.string().optional(),
      },
      claims: true,
      run: async ({ blocks, title }) => {
        const st = s.present(blocks, title);
        return { id: st.id, index: s.index };
      },
    },
    {
      name: 'add_detour',
      description:
        "Deviate from the walkthrough to elaborate something: insert a detour (one or more steps) that branches off a main-path step, typically to answer a learner's question that needs more than a sentence or two, or code shown. It is inserted after the step where the question was asked (even if the learner has moved on) and OFFERED to the learner (\"Your agent prepared a detour… [Take it]\"), who returns to where they were when it ends. Use navigate: \"now\" only if they asked to be shown right away. Agent-made detours are temporary unless keep: true (or the learner keeps them), in which case save_walkthrough stores them as optional side trips for future learners.",
      input: {
        title: z.string().describe('Short title of the detour, e.g. "Why the cart is validated twice".'),
        steps: z.array(StepSchema).min(1).describe('The detour\'s steps (spotlight + narration, a quiz to check understanding…). Usually 1-3.'),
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
    {
      name: 'save_walkthrough',
      description: 'Write the current walkthrough to disk (ephemeral live steps are dropped).',
      input: {
        path: z.string().optional().describe('Workspace-relative path. Defaults to the file it was loaded from.'),
      },
      run: async ({ path }) => ({ saved: await host.save(path) }),
    },
    {
      name: 'wait_for_event',
      description:
        'Long-poll for learner activity: quiz_answered, exercise_submitted, user_question, step_changed, walkthrough_loaded, walkthrough_finished. Returns all queued events, or an empty list on timeout. While the learner is in a walkthrough, call this in a loop and react (grade_exercise, grade_quiz, answer_question, present, upsert_step). The panel shows the learner whether you are listening.',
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
        blockIndex: z.number().int().min(0),
        passed: z.boolean(),
        feedback: z.string().describe('Markdown feedback: what is good, what is wrong, a nudge (not the full answer) if failed.'),
      },
      run: async ({ stepId, blockIndex, passed, feedback }) => {
        s.gradeExercise(stepId, blockIndex, passed, feedback);
        return { ok: true };
      },
    },
    {
      name: 'grade_quiz',
      description: 'Grade a free-text quiz answer (from a quiz_answered event with needsGrading: true). Can also override choice quizzes.',
      input: {
        stepId: z.string(),
        blockIndex: z.number().int().min(0),
        correct: z.boolean(),
        feedback: z.string().optional().describe('Markdown feedback.'),
      },
      run: async ({ stepId, blockIndex, correct, feedback }) => {
        s.gradeQuiz(stepId, blockIndex, correct, feedback);
        return { ok: true };
      },
    },
    {
      name: 'answer_question',
      description:
        'Answer a question the learner typed in the panel (user_question event) in a few sentences; shown under the question. If the answer needs code shown or more depth (or wantsDetour is true), build a detour with add_detour (questionId, answer) instead.',
      input: {
        questionId: z.string(),
        answer: z.string().describe('Markdown answer.'),
      },
      run: async ({ questionId, answer }) => {
        s.answerQuestion(questionId, answer);
        return { ok: true };
      },
    },
  ];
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
