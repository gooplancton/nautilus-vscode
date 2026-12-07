/**
 * Walkthrough schema — the single source of truth.
 *
 * Everything else derives from these zod schemas: TypeScript types, the JSON
 * Schema shipped for editor validation (schema/walkthrough.schema.json), and
 * the input schemas of the MCP tools the agent calls.
 *
 * NOTE: this module must not import `vscode` — it is shared with the MCP
 * server and unit tests that run under plain Node.
 */
import { z } from 'zod';

/**
 * A place in the code. Anchors are resolved in priority order
 * `symbol` → `match` → `lines`, so walkthroughs survive code drifting around
 * (which happens a lot in fast-moving, AI-generated codebases).
 */
export const LocationSchema = z
  .object({
    path: z
      .string()
      .min(1)
      .describe('File path relative to the workspace root, e.g. "src/server/router.ts".'),
    symbol: z
      .string()
      .optional()
      .describe(
        'Dotted symbol path resolved via the language server, e.g. "OrderService.submit" or "handleRequest". Most robust anchor; preferred.',
      ),
    match: z
      .string()
      .optional()
      .describe(
        'Literal text to search for (first occurrence). The anchor starts at the line containing it. Use a distinctive snippet.',
      ),
    endMatch: z
      .string()
      .optional()
      .describe('Literal text marking the end of the range; searched for after `match`. The range ends on its line.'),
    lines: z
      .tuple([z.number().int().min(1), z.number().int().min(1)])
      .optional()
      .describe('1-based inclusive [start, end] line range. Fallback when symbol/match are absent or fail.'),
  })
  .describe('A code location. Provide at least one of symbol, match or lines (otherwise the whole file).');

export type Location = z.infer<typeof LocationSchema>;

/** A spot inside the spotlighted code: like a location, but the path defaults to the spotlighted file. */
export const FocusSchema = LocationSchema.extend({
  path: z.string().optional().describe('Defaults to the file of the step\'s spotlight.'),
  side: z
    .enum(['old', 'new'])
    .optional()
    .describe('In a diff step: which side of the diff the line numbers / text refer to. Defaults to the side of the diff\'s first focus.'),
}).describe('Where the narration is pointing right now. `match` is searched inside the spotlighted section first, so a short distinctive snippet is enough.');

export type Focus = z.infer<typeof FocusSchema>;

const markdown = (what: string) => z.string().describe(`${what} (Markdown).`);

export const NarrationLineSchema = z
  .object({
    say: z
      .string()
      .min(1)
      .describe(
        'Exactly what the voice pronounces: plain words, no Markdown or symbols. Spell acronyms with hyphens ("A-P-I", "H-T-T-P"), split identifiers into words ("the Order Service A-P-I"), write file names and versions as spoken ("the checkout T-S file", "version two").',
      ),
    show: z
      .string()
      .optional()
      .describe('The subtitle / panel text for this line (inline Markdown), with real identifiers: "The `OrderServiceAPI` validates the cart." Defaults to `say`.'),
    paragraph: z.boolean().optional().describe('Start a new paragraph in the panel before this line.'),
    nodes: z
      .array(z.string())
      .optional()
      .describe('Diagram node ids to emphasize while this line is spoken (with a diagram block in the same step).'),
    at: FocusSchema.optional().describe(
      'The code this line talks about, highlighted inside the spotlight while it is spoken (e.g. { "match": "return withRetry(" }). Lets the learner follow the explanation in the code.',
    ),
  })
  .describe('One sentence of narration: what is said, and what is shown as its subtitle.');

export type NarrationLine = z.infer<typeof NarrationLineSchema>;

export const NarrateBlockSchema = z
  .object({
    type: z.literal('narrate'),
    lines: z
      .array(NarrationLineSchema)
      .min(1)
      .optional()
      .describe(
        'Preferred: narration as aligned lines, one sentence each. `say` is spoken, `show` is the subtitle, so each can be written for its medium and the subtitles stay in sync.',
      ),
    text: z
      .string()
      .optional()
      .describe('Simple form (Markdown): shown and spoken. Identifiers in backticks are converted for speech automatically. Use `lines` for control.'),
    speech: z
      .string()
      .optional()
      .describe('With `text` only: plain-text override for what is spoken (subtitles then show this too). Prefer `lines`.'),
  })
  .refine((b) => !!b.lines?.length || !!b.text?.trim(), { message: 'A narrate block needs `lines` or `text`.' })
  .describe('Narration: read aloud (text-to-speech) with synchronized subtitles, and shown in the panel.');

export const MarkdownBlockSchema = z
  .object({
    type: z.literal('markdown'),
    text: markdown('Content shown in the panel, not spoken'),
  })
  .describe('Silent rich text: tables, lists, code snippets, links.');

export const SpotlightBlockSchema = z
  .object({
    type: z.literal('spotlight'),
    at: z.union([LocationSchema, z.array(LocationSchema).min(1)]).describe(
      'Location(s) to keep bright. Everything else in those files is dimmed. The first one is revealed.',
    ),
    note: z.string().optional().describe('Short inline annotation rendered at the end of the first focused line.'),
    dim: z
      .number()
      .min(0.05)
      .max(1)
      .optional()
      .describe('Opacity of dimmed code, 0.05–1 (default 0.3).'),
  })
  .describe('Spotlight: opens the file, dims everything except the focused code.');

export const HighlightBlockSchema = z
  .object({
    type: z.literal('highlight'),
    targets: z
      .array(
        z.object({
          at: LocationSchema,
          note: z.string().optional().describe('Inline annotation for this target.'),
        }),
      )
      .min(1),
    reveal: z.boolean().optional().describe('Open/reveal the first target (default true).'),
    dim: z.number().min(0.05).max(1).optional().describe('Also dim the code around the targets, like a spotlight (opacity of the rest, e.g. 0.3). Default: no dimming.'),
  })
  .describe('Highlight several ranges (possibly across files) without dimming, each with an optional note.');

export const QuizOptionSchema = z.object({
  text: z.string().describe('Option text (Markdown).'),
  correct: z.boolean().optional().describe('Whether this option is correct.'),
  explain: z.string().optional().describe('Explanation shown after answering (Markdown).'),
});

export const QuizBlockSchema = z
  .object({
    type: z.literal('quiz'),
    question: markdown('The question'),
    kind: z
      .enum(['single', 'multiple', 'free'])
      .optional()
      .describe('single = one correct option, multiple = select all that apply, free = free-text answer graded by the agent. Default single.'),
    options: z.array(QuizOptionSchema).optional().describe('Required for single/multiple.'),
    answer: z
      .string()
      .optional()
      .describe('Reference answer for free-text questions; given to the grading agent, revealed after grading.'),
  })
  .describe('Quiz: multiple choice is graded locally, free-text is graded by the agent over MCP.');

export const ExerciseBlockSchema = z
  .object({
    type: z.literal('exercise'),
    prompt: markdown('What the learner should implement or change'),
    files: z
      .array(z.string())
      .optional()
      .describe('Workspace-relative files the learner is expected to edit. Snapshotted when the step starts so a diff can be sent for grading. If omitted, `git diff` is used.'),
    hints: z.array(z.string()).optional().describe('Progressive hints revealed one at a time (Markdown).'),
    solution: z.string().optional().describe('Reference solution / explanation, revealable after a first attempt (Markdown).'),
    grading: z
      .enum(['agent', 'self'])
      .optional()
      .describe('agent (default): submission diff is sent to the agent via MCP for review. self: learner marks it done.'),
    rubric: z.string().optional().describe('Hidden grading criteria for the agent. Not shown to the learner.'),
  })
  .describe('Hands-on exercise. The learner edits real code and submits; the agent reviews the diff.');

export const CommandBlockSchema = z
  .object({
    type: z.literal('command'),
    label: z.string().describe('Button label, e.g. "Run the router tests".'),
    command: z.string().describe('Shell command, run in a VS Code terminal only after the learner clicks.'),
    cwd: z.string().optional().describe('Working directory relative to the workspace root.'),
  })
  .describe('A button that runs a shell command in the integrated terminal (always user-initiated).');

export const DiagramBlockSchema = z
  .object({
    type: z.literal('diagram'),
    mermaid: z
      .string()
      .describe('Mermaid source (flowchart, sequenceDiagram, classDiagram, stateDiagram, erDiagram…). Use short node ids, e.g. "flowchart LR\n  api[HTTP API] --> svc[OrderService]".'),
    caption: z.string().optional().describe('Caption under the diagram (Markdown).'),
    links: z
      .record(z.string(), LocationSchema)
      .optional()
      .describe('Node id → code location: clicking the node spotlights that code.'),
  })
  .describe('Architecture / flow diagram (Mermaid). Narration lines can emphasize nodes via `nodes`.');

export const DiffFocusSchema = LocationSchema.extend({
  side: z
    .enum(['old', 'new'])
    .optional()
    .describe('Which side `lines` / `match` refer to: "new" (default, the code after the change) or "old" (before it: use this for deleted or rewritten code).'),
  note: z.string().optional().describe('Inline annotation on the focused code.'),
}).describe('A part of a diff: a file, and a range on one side. The matching range on the other side is lit too.');

export const DiffBlockSchema = z
  .object({
    type: z.literal('diff'),
    range: z
      .string()
      .describe('What to show: a commit ("abc123", "HEAD"), a range ("A..B"), a PR-style range ("main...feature": changes on feature since it branched), or "worktree" (uncommitted changes).'),
    files: z.array(z.string()).optional().describe('Only these files (workspace-relative). Default: all files in the range.'),
    focus: z
      .union([DiffFocusSchema, z.array(DiffFocusSchema).min(1)])
      .optional()
      .describe('The part(s) of the change this step is about. The diff editor opens on the first one, scrolled to it, with everything else dimmed on both sides.'),
    open: z.boolean().optional().describe('Open the first file in the diff editor when the step starts (default true).'),
    note: z.string().optional().describe('Short note shown above the file list (Markdown).'),
  })
  .describe('Walk through a commit or PR: the changed files with a hunk preview, opening in the VS Code diff editor (on `focus` when given).');

export const HistoryBlockSchema = z
  .object({
    type: z.literal('history'),
    at: LocationSchema.describe('The snippet, as it is today. Its line history comes from `git log -L` (call `snippet_history` to see it while writing).'),
    title: z.string().optional().describe('e.g. "How the retry budget came to be".'),
    revisions: z
      .array(
        z.object({
          commit: z
            .string()
            .regex(/^[0-9a-f]{7,40}$/i, 'a commit hash (7–40 hex characters)')
            .optional()
            .describe('A commit that changed the snippet (from `snippet_history`). Omit for the snippet as it is today (normally the last entry).'),
          say: z.string().optional().describe('Spoken while this revision is shown (same rules as narration `say`).'),
          show: z.string().optional().describe('Subtitle / label for this revision (Markdown). Defaults to `say`, then the commit subject.'),
        }),
      )
      .min(1)
      .optional()
      .describe('The story, oldest first: where the snippet came from and why, each meaningful change, then today. Default: every commit that touched it, with their subjects.'),
    autoplay: z.boolean().optional().describe('Play all revisions in one go when the step opens. Default false (revision by revision, like a trace).'),
  })
  .describe('The history of a snippet: revision by revision from its original purpose to today, each shown as that commit\'s diff of the snippet.');

export const TraceBlockSchema = z
  .object({
    type: z.literal('trace'),
    title: z.string().optional().describe('e.g. "From the HTTP handler to the database".'),
    hops: z
      .array(
        z.object({
          at: LocationSchema,
          say: z.string().optional().describe('Spoken while this hop is spotlighted (same rules as narration `say`).'),
          show: z.string().optional().describe('Subtitle / label for this hop (Markdown). Defaults to `say`, then the symbol.'),
        }),
      )
      .min(2)
      .describe('The call chain, in call order. The learner steps through it hop by hop (Next hop); each hop is narrated when shown.'),
    autoplay: z.boolean().optional().describe('Play all hops in one go when the step opens, instead of hop by hop on click. Default false.'),
  })
  .describe('Animated tour through a call chain: hop by hop, the spotlight follows the calls while each hop is narrated.');

export const DecisionBlockSchema = z
  .object({
    type: z.literal('decision'),
    id: z.string().regex(/^[A-Za-z0-9_.-]+$/).describe('Stable id, used to report the choice.'),
    question: markdown('The decision to make, e.g. "Where should the retry policy live?"'),
    options: z
      .array(
        z.object({
          label: z.string().describe('Short option name.'),
          detail: z.string().optional().describe('Trade-offs of this option (Markdown).'),
          recommended: z.boolean().optional().describe("The agent's recommendation."),
        }),
      )
      .min(2),
    allowOther: z.boolean().optional().describe('Let the learner describe another option. Default true.'),
  })
  .describe('A choice for the learner (approach, naming, trade-off). The answer is sent to the agent.');

export const BlockSchema = z.discriminatedUnion('type', [
  NarrateBlockSchema,
  MarkdownBlockSchema,
  SpotlightBlockSchema,
  HighlightBlockSchema,
  QuizBlockSchema,
  ExerciseBlockSchema,
  CommandBlockSchema,
  DecisionBlockSchema,
  DiagramBlockSchema,
  DiffBlockSchema,
  TraceBlockSchema,
  HistoryBlockSchema,
]);

export type Block = z.infer<typeof BlockSchema>;
export type NarrateBlock = z.infer<typeof NarrateBlockSchema>;
export type SpotlightBlock = z.infer<typeof SpotlightBlockSchema>;
export type HighlightBlock = z.infer<typeof HighlightBlockSchema>;
export type QuizBlock = z.infer<typeof QuizBlockSchema>;
export type ExerciseBlock = z.infer<typeof ExerciseBlockSchema>;
export type CommandBlock = z.infer<typeof CommandBlockSchema>;
export type DecisionBlock = z.infer<typeof DecisionBlockSchema>;
export type DiagramBlock = z.infer<typeof DiagramBlockSchema>;
export type DiffBlock = z.infer<typeof DiffBlockSchema>;
export type TraceBlock = z.infer<typeof TraceBlockSchema>;
export type HistoryBlock = z.infer<typeof HistoryBlockSchema>;
export type DiffFocus = z.infer<typeof DiffFocusSchema>;

/**
 * Detours are optional side trips hanging off a main-path step: consecutive
 * steps sharing a detour id, placed right after their anchor step. Main-path
 * navigation skips them; taking one walks through it and returns.
 */
export const DetourRefSchema = z.object({
  id: z.string().regex(/^[A-Za-z0-9_.-]+$/).describe('Detour group id, shared by all steps of the detour.'),
  title: z.string().describe('Short title of the side trip, e.g. "Why the cart is validated twice".'),
  from: z.string().describe('Id of the main-path step this detour branches off.'),
  question: z.string().optional().describe('The learner question that prompted it, if any.'),
});

export type DetourRef = z.infer<typeof DetourRefSchema>;

export const TASK_AUTHORS = ['agent', 'you', 'pair'] as const;
export type TaskAuthor = (typeof TASK_AUTHORS)[number];

/**
 * planned → (agent: begin_step) → agent_working → (present_change) → awaiting_review → approved: done
 *                                                                   ↘ changes requested: agent_working
 * you:  begin_step → your_turn → (learner submits) → agent_reviewing → (review_step) → done | your_turn
 * pair: begin_step → agent_working → present_change (skeleton) → your_turn → … as "you"
 */
export const TASK_STATUSES = ['planned', 'agent_working', 'awaiting_review', 'your_turn', 'agent_reviewing', 'done'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

export const ChangedFileSchema = z.object({
  path: z.string(),
  status: z.enum(['added', 'modified', 'deleted']),
  added: z.number(),
  removed: z.number(),
  addedRanges: z.array(z.tuple([z.number(), z.number()])).optional(),
});

export type ChangedFile = z.infer<typeof ChangedFileSchema>;

export const StepTaskSchema = z
  .object({
    role: z.enum(['plan', 'build', 'wrapup']),
    author: z.enum(TASK_AUTHORS).optional().describe('Who writes this step: agent (you review), you (the learner writes), pair (agent skeleton, learner fills in).'),
    status: z.enum(TASK_STATUSES).optional(),
    summary: z.string().optional().describe('What this step changes and why (Markdown).'),
    files: z.array(z.string()).optional().describe('Files this step is expected to touch.'),
    /** Managed by Nautilus: */
    checkpoint: z.string().optional(),
    change: z.object({ files: z.array(ChangedFileSchema), from: z.string(), to: z.string().optional() }).optional(),
    thread: z.array(z.object({ from: z.enum(['you', 'agent']), text: z.string() })).optional(),
  })
  .describe('Guided-task metadata of a step.');

export type StepTask = z.infer<typeof StepTaskSchema>;

export const StepSchema = z
  .object({
    id: z
      .string()
      .regex(/^[A-Za-z0-9_.-]+$/)
      .optional()
      .describe('Stable identifier (letters, digits, - _ .). Auto-assigned if omitted. Used by MCP tools to address steps.'),
    title: z.string().describe('Short step title.'),
    part: z
      .string()
      .min(1)
      .optional()
      .describe(
        'Name of the part (chapter) this step belongs to, e.g. "Book building". A part is a run of consecutive main-path steps with the same value; detour steps belong to the part of the step they branch from.',
      ),
    blocks: z.array(BlockSchema).describe('Building blocks, executed/rendered together in order.'),
    detour: DetourRefSchema.optional().describe(
      'Marks this step as part of a detour (an optional side trip) instead of the main path. Normally set by add_detour.',
    ),
    task: StepTaskSchema.optional(),
  })
  .describe('One step of the walkthrough.');

export type Step = z.infer<typeof StepSchema>;

export const WalkthroughSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(1).optional().describe('Schema version (1).'),
    title: z.string(),
    description: z.string().optional().describe('What the learner will understand by the end (Markdown).'),
    commit: z
      .string()
      .regex(/^[0-9a-f]{7,40}$/i, 'a commit hash (7–40 hex characters)')
      .optional()
      .describe('Full hash of the commit the walkthrough was written against (`git rev-parse HEAD`). The extension compares it with what the learner has checked out and offers a detached checkout of it when they differ. Stamped automatically on save when missing.'),
    branch: z.string().optional().describe('Branch the commit was on when written, for display ("written on main").'),
    task: z
      .object({
        brief: z.string().describe('The task, as given (Markdown).'),
        acceptance: z.array(z.string()).optional().describe('What "done" means.'),
        phase: z.enum(['planning', 'building', 'done']),
        /** Checkpoint taken when the plan was approved (the whole task's diff base). */
        baseline: z.string().optional(),
        decisions: z.record(z.string(), z.object({ question: z.string(), choice: z.string(), comment: z.string().optional() })).optional(),
        prDescription: z.string().optional(),
      })
      .optional()
      .describe('Present on guided-task walkthroughs (writing new code step by step).'),
    steps: z.array(StepSchema),
  })
  .describe('A Nautilus interactive code walkthrough.');

export type Walkthrough = z.infer<typeof WalkthroughSchema>;

/** Steps after normalisation always carry an id. */
export type NormalizedStep = Step & {
  id: string;
  /** Added live by the agent and not (yet) kept: dropped when saving. */
  ephemeral?: boolean;
};
export type NormalizedWalkthrough = Omit<Walkthrough, 'steps'> & { steps: NormalizedStep[] };

export class WalkthroughValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'WalkthroughValidationError';
  }
}

/** Validate and normalise (assign missing step ids, de-duplicate). Throws WalkthroughValidationError. */
export function parseWalkthrough(input: unknown): NormalizedWalkthrough {
  const result = WalkthroughSchema.safeParse(input);
  if (!result.success) {
    throw new WalkthroughValidationError(z.prettifyError(result.error));
  }
  const wt = result.data;
  const seen = new Set<string>();
  const steps = wt.steps.map((s) => ({ ...s, id: uniqueStepId(s.id, seen) }));
  return { ...wt, steps };
}

export function parseStep(input: unknown, existingIds: Iterable<string>): NormalizedStep {
  const result = StepSchema.safeParse(input);
  if (!result.success) {
    throw new WalkthroughValidationError(z.prettifyError(result.error));
  }
  return { ...result.data, id: result.data.id ?? uniqueStepId(undefined, new Set(existingIds)) };
}

export function parseBlocks(input: unknown): Block[] {
  const result = z.array(BlockSchema).safeParse(input);
  if (!result.success) {
    throw new WalkthroughValidationError(z.prettifyError(result.error));
  }
  return result.data;
}

function uniqueStepId(wanted: string | undefined, seen: Set<string>): string {
  let id = wanted;
  if (!id || seen.has(id)) {
    let n = seen.size + 1;
    const base = wanted ?? 'step';
    do {
      id = `${base}-${n++}`;
    } while (seen.has(id));
  }
  seen.add(id);
  return id;
}

/** Serialise for saving: drops ephemeral steps. */
export function serializeWalkthrough(wt: NormalizedWalkthrough): Walkthrough {
  const { steps, ...rest } = wt;
  return {
    ...rest,
    steps: steps.filter((s) => !s.ephemeral).map(({ ephemeral: _e, ...s }) => s),
  };
}

export function walkthroughJsonSchema(): unknown {
  return z.toJSONSchema(WalkthroughSchema, { target: 'draft-7' });
}
