/**
 * MCP server embedded in the extension. Lets a coding agent (opencode, Claude
 * Code, Copilot, …) load, drive, edit and extend the walkthrough live, and
 * react to the learner (quiz answers, exercise submissions, questions).
 *
 * Transport: Streamable HTTP, stateless, bound to 127.0.0.1.
 * This module is vscode-free; VS Code specifics come in through `McpHost`.
 */
import * as http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { BlockSchema, NormalizedWalkthrough, StepSchema, WalkthroughSchema, parseWalkthrough, walkthroughJsonSchema } from './schema';
import { Session } from './session';
import { AGENT_PROTOCOL } from './guide';

export const SERVER_NAME = 'nautilus';
export const SERVER_VERSION = '0.1.0';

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
  log(message: string): void;
}

export interface McpServerOptions {
  port: number;
  host?: string;
  /** If set, clients must send `Authorization: Bearer <token>`. */
  token?: string;
}

export interface RunningMcpServer {
  url: string;
  port: number;
  close(): Promise<void>;
}

const MAX_WAIT_SECONDS = 300;

export function createMcp(host: McpHost): McpServer {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    { instructions: AGENT_PROTOCOL, capabilities: { tools: {} } },
  );
  const s = host.session;

  const stepTarget = z
    .union([z.number().int(), z.string()])
    .describe('0-based index, a step id, or one of "next", "prev", "first", "last".');

  server.registerTool(
    'get_authoring_guide',
    {
      title: 'Walkthrough authoring guide',
      description:
        'Returns the walkthrough JSON Schema and the agent protocol (how to drive the session, grade, answer questions). Call this once before authoring or editing walkthroughs.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ok({ protocol: AGENT_PROTOCOL, schema: walkthroughJsonSchema() }),
  );

  server.registerTool(
    'list_walkthroughs',
    {
      description: 'List walkthrough files (*.walkthrough.json) in the workspace.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ok({ files: await host.listWalkthroughs() }),
  );

  server.registerTool(
    'load_walkthrough',
    {
      description:
        'Open a walkthrough in the learner\'s VS Code, either from a file or from an inline object. Replaces any walkthrough currently loaded.',
      inputSchema: {
        path: z.string().optional().describe('Workspace-relative path of a .walkthrough.json file.'),
        walkthrough: WalkthroughSchema.optional().describe('Inline walkthrough (alternative to path).'),
        savePath: z
          .string()
          .optional()
          .describe('With an inline walkthrough: workspace-relative file to save it to (should end in .walkthrough.json).'),
        startAt: stepTarget.optional(),
      },
    },
    async ({ path, walkthrough, savePath, startAt }) =>
      guard(async () => {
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
      }),
  );

  server.registerTool(
    'get_state',
    {
      description:
        'Current session state: loaded walkthrough, current step (full content), step list with completion, quiz/exercise progress, unanswered learner questions, and what the learner has open in the editor.',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => ok({ session: s.snapshot(), editor: host.editorContext(), agentListening: s.events.agentListening }),
  );

  server.registerTool(
    'get_walkthrough',
    {
      description: 'Return the full walkthrough JSON currently loaded (including ephemeral live steps, flagged).',
      inputSchema: {},
      annotations: { readOnlyHint: true },
    },
    async () => guard(async () => s.walkthrough ?? { loaded: false }),
  );

  server.registerTool(
    'goto_step',
    {
      description: 'Move the learner to a step. Runs its spotlight / narration.',
      inputSchema: { step: stepTarget },
    },
    async ({ step }) => guard(async () => {
      const st = s.goto(step, 'agent');
      return { index: s.index, id: st.id, title: st.title };
    }),
  );

  server.registerTool(
    'upsert_step',
    {
      description:
        'Add a step, or replace the existing step with the same id. Use to tweak a step the learner is confused by, or to extend the walkthrough. Changes are in-memory until save_walkthrough.',
      inputSchema: {
        step: StepSchema,
        position: z
          .union([z.enum(['end', 'after_current', 'before_current']), z.number().int().min(0)])
          .optional()
          .describe('Where to insert a new step (ignored when replacing). Default "end".'),
        go: z.boolean().optional().describe('Navigate the learner to this step now. Default false.'),
      },
    },
    async ({ step, position, go }) => guard(async () => {
      const r = s.upsertStep(step, position ?? 'end', go ?? false);
      return { index: r.index, id: r.step.id, replaced: r.replaced, currentIndex: s.index };
    }),
  );

  server.registerTool(
    'remove_step',
    {
      description: 'Remove a step by id.',
      inputSchema: { id: z.string() },
      annotations: { destructiveHint: true },
    },
    async ({ id }) => guard(async () => {
      s.removeStep(id);
      return { removed: id, currentIndex: s.index, stepCount: s.walkthrough?.steps.length };
    }),
  );

  server.registerTool(
    'present',
    {
      description:
        'Show blocks to the learner immediately, as a temporary "live" step inserted after the current one (not saved to the file). Ideal for answering a question with a spotlight + narration, or a quick follow-up quiz. Works even with no walkthrough loaded.',
      inputSchema: {
        blocks: z.array(BlockSchema).min(1),
        title: z.string().optional(),
      },
    },
    async ({ blocks, title }) => guard(async () => {
      const st = s.present(blocks, title);
      return { id: st.id, index: s.index };
    }),
  );

  server.registerTool(
    'save_walkthrough',
    {
      description: 'Write the current walkthrough to disk (ephemeral live steps are dropped).',
      inputSchema: {
        path: z.string().optional().describe('Workspace-relative path. Defaults to the file it was loaded from.'),
      },
    },
    async ({ path }) => guard(async () => ({ saved: await host.save(path) })),
  );

  server.registerTool(
    'wait_for_event',
    {
      description:
        'Long-poll for learner activity: quiz_answered, exercise_submitted, user_question, step_changed, walkthrough_loaded, walkthrough_finished. Returns all queued events, or an empty list on timeout. While the learner is in a walkthrough, call this in a loop and react (grade_exercise, grade_quiz, answer_question, present, upsert_step). The panel shows the learner whether you are listening.',
      inputSchema: {
        timeoutSeconds: z
          .number()
          .int()
          .min(0)
          .max(MAX_WAIT_SECONDS)
          .optional()
          .describe(`Max seconds to wait (default 50, max ${MAX_WAIT_SECONDS}). 0 = return immediately.`),
      },
      annotations: { readOnlyHint: true },
    },
    async ({ timeoutSeconds }, extra) => {
      const events = await s.events.wait((timeoutSeconds ?? 50) * 1000, extra.signal);
      return ok({ events, hint: events.length === 0 ? 'No activity yet; call wait_for_event again.' : undefined });
    },
  );

  server.registerTool(
    'grade_exercise',
    {
      description: 'Give the learner feedback on an exercise submission (from an exercise_submitted event).',
      inputSchema: {
        stepId: z.string(),
        blockIndex: z.number().int().min(0),
        passed: z.boolean(),
        feedback: z.string().describe('Markdown feedback: what is good, what is wrong, a nudge (not the full answer) if failed.'),
      },
    },
    async ({ stepId, blockIndex, passed, feedback }) => guard(async () => {
      s.gradeExercise(stepId, blockIndex, passed, feedback);
      return { ok: true };
    }),
  );

  server.registerTool(
    'grade_quiz',
    {
      description: 'Grade a free-text quiz answer (from a quiz_answered event with needsGrading: true). Can also override choice quizzes.',
      inputSchema: {
        stepId: z.string(),
        blockIndex: z.number().int().min(0),
        correct: z.boolean(),
        feedback: z.string().optional().describe('Markdown feedback.'),
      },
    },
    async ({ stepId, blockIndex, correct, feedback }) => guard(async () => {
      s.gradeQuiz(stepId, blockIndex, correct, feedback);
      return { ok: true };
    }),
  );

  server.registerTool(
    'answer_question',
    {
      description:
        'Answer a question the learner typed in the panel (user_question event). The answer is shown under the question. To also point at code, call present with a spotlight afterwards.',
      inputSchema: {
        questionId: z.string(),
        answer: z.string().describe('Markdown answer.'),
      },
    },
    async ({ questionId, answer }) => guard(async () => {
      s.answerQuestion(questionId, answer);
      return { ok: true };
    }),
  );

  return server;
}

export async function startMcpServer(host: McpHost, opts: McpServerOptions): Promise<RunningMcpServer> {
  const bind = opts.host ?? '127.0.0.1';

  const httpServer = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      if (url.pathname === '/health') {
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ name: SERVER_NAME, version: SERVER_VERSION, loaded: !!host.session.walkthrough }));
        return;
      }
      if (url.pathname !== '/mcp') {
        res.writeHead(404).end();
        return;
      }
      if (opts.token && req.headers.authorization !== `Bearer ${opts.token}`) {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      // Stateless: a fresh server + transport per request. All state lives in the Session.
      const mcp = createMcp(host);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
        enableJsonResponse: true,
        enableDnsRebindingProtection: true,
        allowedHosts: [`127.0.0.1:${port()}`, `localhost:${port()}`, '127.0.0.1', 'localhost'],
      });
      res.on('close', () => {
        void transport.close();
        void mcp.close();
      });
      await mcp.connect(transport);
      await transport.handleRequest(req, res);
    } catch (err) {
      host.log(`MCP request failed: ${String(err)}`);
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: String(err) }));
      }
    }
  });
  // Long-polls must not be cut by Node's default request timeouts.
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 60_000;

  const port = () => (httpServer.address() as { port: number } | null)?.port ?? opts.port;

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(opts.port, bind, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  return {
    port: port(),
    url: `http://${bind}:${port()}/mcp`,
    close: () =>
      new Promise<void>((resolve) => {
        httpServer.closeAllConnections?.();
        httpServer.close(() => resolve());
      }),
  };
}

function ok(value: unknown) {
  return { content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }] };
}

async function guard(fn: () => Promise<unknown>) {
  try {
    return ok(await fn());
  } catch (err) {
    return {
      isError: true,
      content: [{ type: 'text' as const, text: err instanceof Error ? err.message : String(err) }],
    };
  }
}
