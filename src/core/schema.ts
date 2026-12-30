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

const HASH = z.string().regex(/^[0-9a-f]{7,40}$/i, 'a commit hash (7–40 hex characters)');

const markdown = (what: string) => z.string().describe(`${what} (Markdown).`);

/** A place in the current target: like a location, but `path` defaults to the file the last `open` showed. */
export const AnchorSchema = LocationSchema.extend({
  path: z.string().optional().describe('Defaults to the file of the last `open`.'),
}).describe('Code in the current file (or another one with `path`): symbol, match/endMatch or lines.');

export type Anchor = z.infer<typeof AnchorSchema>;

export const SIDES = ['old', 'new'] as const;
const side = z
  .enum(SIDES)
  .optional()
  .describe('When a diff is open: "new" (default, after the change) or "old" (before it: for deleted or rewritten code).');

export const COLORS = ['focus', 'added', 'removed', 'warning', 'info'] as const;
export type HighlightColor = (typeof COLORS)[number];

// ------------------------------------------------------------- scene

export const OpenSchema = LocationSchema.extend({
  path: z.string().optional().describe('Workspace-relative file. Required unless `diff` is given.'),
  commit: HASH.optional().describe('Show the file as it was at this commit (read-only).'),
  diff: z
    .string()
    .optional()
    .describe('Open a diff instead: a commit ("abc123"), a range ("A..B"), a PR-style range ("main...feature"), or "worktree". With `path`, that file\'s diff; without, the first changed file.'),
  dim: z.number().min(0.05).max(1).optional().describe('Dim the rest of the file to this opacity. Default 0.3 when an anchor is given, else no dimming.'),
  note: z.string().optional().describe('Inline annotation on the anchored code.'),
})
  .refine((o) => !!o.path || !!o.diff, { message: '`open` needs a `path` or a `diff`.' })
  .describe('Open a file, a file at a commit, or a diff, and make it the current target. With an anchor, it is revealed and spotlighted.');

export const HighlightSchema = AnchorSchema.extend({
  side,
  color: z.enum(COLORS).optional().describe('focus (default), added, removed, warning or info. Theme-aware.'),
  note: z.string().optional().describe('Inline annotation at the end of the first highlighted line.'),
  id: z
    .string()
    .optional()
    .describe('Name it to keep it on screen until `clear`ed (several can coexist). Without an id it lasts until the next highlight or open.'),
  dim: z.number().min(0.05).max(1).optional().describe('Also dim the rest of the file to this opacity.'),
}).describe('Light up code in the current target.');

export const SpotlightSchema = AnchorSchema.extend({
  side,
  note: z.string().optional().describe('Inline annotation at the end of the first line.'),
  dim: z.number().min(0.05).max(1).optional().describe('Opacity of the rest of the file (default 0.3).'),
}).describe('The area under discussion: kept bright, the rest dimmed, while highlights move inside it.');

export const FocusSchema = AnchorSchema.extend({ side }).describe('Code highlighted only while this sentence is spoken.');
export type Focus = z.infer<typeof FocusSchema>;

export const WriteSchema = z
  .strictObject({
    path: z.string().min(1).describe('Workspace-relative file, one of the changed files.'),
    match: z.string().optional().describe('Literal text in the finished file (with side "old": in the file before the change). Alone, it covers the lines it is on.'),
    endMatch: z.string().optional().describe('Literal text after `match` where the block ends.'),
    lines: z.tuple([z.number().int().min(1), z.number().int().min(1)]).optional().describe('1-based inclusive lines of the finished file (with side "old": of the file before the change).'),
    side: z.enum(SIDES).optional().describe('"old": remove these old lines, without writing anything new. Default "new".'),
    note: z.string().optional().describe('Inline annotation on the block once it is written.'),
  })
  .describe(
    'Replays only: type a block of the change into the editor. Names lines of the finished file; Nautilus types the changed lines among them from the real diff, and removes the old code they replace. Without match or lines: everything left in the file.',
  );
export type Write = z.infer<typeof WriteSchema>;

// ------------------------------------------------------------- content

export const QuizSchema = z
  .object({
    question: markdown('The question'),
    kind: z
      .enum(['single', 'multiple', 'free'])
      .optional()
      .describe('single = one correct option, multiple = select all that apply, free = free-text answer graded by the agent. Default single.'),
    options: z
      .array(
        z.object({
          text: z.string().describe('Option text (Markdown).'),
          correct: z.boolean().optional(),
          explain: z.string().optional().describe('Explanation shown after answering (Markdown).'),
        }),
      )
      .optional()
      .describe('Required for single/multiple.'),
    answer: z.string().optional().describe('Reference answer for free-text questions; given to the grading agent, revealed after grading.'),
  })
  .describe('Quiz: multiple choice is graded locally, free-text by the agent.');

export const ExerciseSchema = z
  .object({
    prompt: markdown('What the learner should implement or change'),
    files: z.array(z.string()).optional().describe('Workspace-relative files the learner will edit (snapshotted when the step starts, to diff the submission).'),
    hints: z.array(z.string()).optional().describe('Progressive hints revealed one at a time (Markdown).'),
    solution: z.string().optional().describe('Reference solution, revealable after a first attempt (Markdown).'),
    grading: z.enum(['agent', 'self']).optional().describe('agent (default): you review the diff. self: the learner marks it done.'),
    rubric: z.string().optional().describe('Hidden grading criteria for you.'),
  })
  .describe('Hands-on exercise: the learner edits real code and submits; you review the diff.');

export const DecisionSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9_.-]+$/).describe('Stable id, used to report the choice.'),
    question: markdown('The decision to make'),
    options: z
      .array(
        z.object({
          label: z.string(),
          detail: z.string().optional().describe('Trade-offs (Markdown).'),
          recommended: z.boolean().optional(),
        }),
      )
      .min(2),
    allowOther: z.boolean().optional().describe('Let the learner describe another option. Default true.'),
  })
  .describe('A choice for the learner; the answer is sent to the agent.');

export const DiagramSchema = z
  .object({
    mermaid: z.string().describe('Mermaid source. Use short node ids, e.g. "flowchart LR\n  api[HTTP API] --> svc[OrderService]".'),
    caption: z.string().optional().describe('Caption (Markdown).'),
    links: z.record(z.string(), LocationSchema).optional().describe('Node id → code location: clicking the node spotlights that code.'),
  })
  .describe('Architecture / flow diagram. Later `say`s can emphasize nodes with `nodes`.');

export const RunSchema = z
  .object({
    label: z.string().describe('Button label, e.g. "Run the router tests".'),
    command: z.string().describe('Shell command, run in a terminal only when the learner clicks.'),
    cwd: z.string().optional().describe('Working directory relative to the workspace root.'),
  })
  .describe('A button that runs a shell command (always learner-initiated).');

// ------------------------------------------------------------- shorthands

export const TraceSchema = z
  .object({
    title: z.string().optional().describe('e.g. "From the HTTP handler to the database".'),
    hops: z
      .array(
        z.object({
          at: LocationSchema,
          say: z.string().optional().describe('Spoken while this hop is shown (one or two sentences).'),
          show: z.string().optional().describe('Subtitle (Markdown). Defaults to `say`.'),
        }),
      )
      .min(2),
    autoplay: z.boolean().optional().describe('No pause between hops. Default false (Next hop ›).'),
  })
  .describe('Shorthand: per hop, open it spotlighted, say its line, pause.');

export const HistorySchema = z
  .object({
    at: LocationSchema.describe('The snippet, as it is today (call `snippet_history` on it while writing).'),
    title: z.string().optional(),
    revisions: z
      .array(
        z.object({
          commit: HASH.optional().describe('A commit that changed the snippet. Omit for the code today (normally the last revision).'),
          say: z.string().optional().describe('Spoken while this revision is shown (one or two sentences).'),
          show: z.string().optional().describe('Subtitle (Markdown). Defaults to `say`.'),
        }),
      )
      .min(1)
      .optional()
      .describe('The story, oldest first. Default: every commit that touched the snippet.'),
    autoplay: z.boolean().optional().describe('No pause between revisions. Default false (Next revision ›).'),
  })
  .describe("Shorthand: per revision, open that commit's diff of the snippet, highlight it, say its line, pause.");

// ------------------------------------------------------------- commands

const SayFields = {
  say: z
    .string()
    .min(1)
    .describe(
      'One or two sentences, exactly as the voice pronounces them: plain words, no Markdown or symbols. Spell acronyms with hyphens ("A-P-I"), split identifiers into words ("the Order Service A-P-I").',
    ),
  show: z.string().optional().describe('The subtitle / transcript text (inline Markdown), with real identifiers. Defaults to `say`.'),
  at: FocusSchema.optional().describe('Highlight this only while the sentence is spoken (follow-along within the sentence).'),
  nodes: z.array(z.string()).optional().describe('Diagram node ids to emphasize while it is spoken.'),
};

/** Each command is an object with exactly one command key (plus that command's fields, for `say`). */
export const COMMAND_SCHEMAS = {
  open: z.object({ open: OpenSchema }).strict().describe('Open a file, a file at a commit, or a diff.'),
  highlight: z.object({ highlight: HighlightSchema }).strict().describe('Light up code in the current target.'),
  spotlight: z
    .object({ spotlight: SpotlightSchema })
    .strict()
    .describe('Change the area under discussion (kept bright, the rest dimmed) without reopening; drops the moving highlight.'),
  write: z
    .object({ write: WriteSchema })
    .strict()
    .describe('Replays only: type a block of the change. The next says are spoken while it is being typed.'),
  clear: z
    .object({ clear: z.union([z.literal(true), z.string()]).describe('true: every highlight and the dimming; a string: the highlight with that id.') })
    .strict()
    .describe('Remove highlights.'),
  scroll: z.object({ scroll: AnchorSchema }).strict().describe('Scroll to code without highlighting it.'),
  say: z.object(SayFields).strict().describe('Speak one or two sentences and add them to the transcript.'),
  wait: z.object({ wait: z.number().int().min(0).max(10000).describe('Milliseconds.') }).strict().describe('Pause playback briefly (pacing).'),
  pause: z
    .object({ pause: z.union([z.literal(true), z.string()]).describe('true, or the Next button label (e.g. "Show me the tests ›").') })
    .strict()
    .describe('Stop until the learner presses Next.'),
  markdown: z.object({ markdown: markdown('Text shown in the transcript, not spoken') }).strict(),
  diagram: z.object({ diagram: DiagramSchema }).strict(),
  run: z.object({ run: RunSchema }).strict(),
  quiz: z.object({ quiz: QuizSchema }).strict().describe('Show a quiz and stop until it is answered or skipped.'),
  exercise: z.object({ exercise: ExerciseSchema }).strict().describe('Show an exercise and stop.'),
  decision: z.object({ decision: DecisionSchema }).strict().describe('Ask the learner to choose, and stop.'),
  trace: z.object({ trace: TraceSchema }).strict(),
  history: z.object({ history: HistorySchema }).strict(),
} as const;

export type CommandKind = keyof typeof COMMAND_SCHEMAS;
export const COMMAND_KINDS = Object.keys(COMMAND_SCHEMAS) as CommandKind[];
/** Commands that wait for the learner (and so end a beat). */
export const INTERACTIVE: ReadonlySet<CommandKind> = new Set(['pause', 'quiz', 'exercise', 'decision']);
/** Commands allowed in a discussion entry. */
export const DISCUSSION_KINDS: ReadonlySet<CommandKind> = new Set(['open', 'spotlight', 'highlight', 'clear', 'scroll', 'say', 'wait', 'markdown']);

export const CommandSchema = z.union(Object.values(COMMAND_SCHEMAS) as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]]);

type Cmd<K extends CommandKind> = z.infer<(typeof COMMAND_SCHEMAS)[K]>;
export type OpenCommand = Cmd<'open'>;
export type HighlightCommand = Cmd<'highlight'>;
export type SpotlightCommand = Cmd<'spotlight'>;
export type SayCommand = Cmd<'say'>;
export type WriteCommand = Cmd<'write'>;
export type QuizCommand = Cmd<'quiz'>;
export type ExerciseCommand = Cmd<'exercise'>;
export type DecisionCommand = Cmd<'decision'>;
export type TraceCommand = Cmd<'trace'>;
export type HistoryCommand = Cmd<'history'>;
export type Command = { [K in CommandKind]: Cmd<K> }[CommandKind];
export type Quiz = z.infer<typeof QuizSchema>;
export type Exercise = z.infer<typeof ExerciseSchema>;
export type Decision = z.infer<typeof DecisionSchema>;

/** The command key of a command. */
export function kindOf(c: object): CommandKind {
  if ('say' in c) {
    return 'say';
  }
  const k = Object.keys(c).find((x): x is CommandKind => x in COMMAND_SCHEMAS);
  if (!k) {
    throw new WalkthroughValidationError(`Unknown command ${JSON.stringify(c).slice(0, 80)}.`);
  }
  return k;
}

export const DiscussionEntrySchema = z
  .object({
    from: z.enum(['you', 'agent']),
    text: z.string().describe('The question, or the answer (Markdown).'),
    questionId: z.string().optional().describe('Set on questions (and the answers to them).'),
    do: z.array(CommandSchema).optional().describe('Agent answers: commands run when the answer arrives (scene commands, say, markdown).'),
  })
  .describe("One message in a step's discussion.");

export type DiscussionEntry = Omit<z.infer<typeof DiscussionEntrySchema>, 'do'> & { do?: Command[] };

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
      .describe('Stable identifier (letters, digits, - _ .). Auto-assigned if omitted.'),
    title: z.string().describe('Short step title.'),
    part: z
      .string()
      .min(1)
      .optional()
      .describe('Name of the part (chapter) this step belongs to. A part is a run of consecutive main-path steps with the same value.'),
    do: z.array(CommandSchema).describe('The step as a script: commands executed in order. The transcript reveals as they play.'),
    discussion: z.array(DiscussionEntrySchema).optional().describe('Questions about this step and their answers (managed by Nautilus and the agent).'),
    detour: DetourRefSchema.optional().describe('Marks this step as part of a detour (an optional side trip). Normally set by add_detour.'),
    task: StepTaskSchema.optional(),
  })
  .describe('One step of the walkthrough.');

type StepParsed = z.infer<typeof StepSchema>;
export type Step = Omit<StepParsed, 'do' | 'discussion'> & { do: Command[]; discussion?: DiscussionEntry[] };

export const ReachedSchema = z
  .object({
    step: z.string().describe('Id of the furthest main-path step played.'),
    command: z.number().int().min(0).describe('How many of its (expanded) commands have played.'),
  })
  .describe('How far the learner has got (managed by Nautilus). Earlier content stays revealed; later content is hidden.');

export type Reached = z.infer<typeof ReachedSchema>;

export const ReplayCommentSchema = z.object({
  id: z.string(),
  step: z.string().describe('Step id.'),
  path: z.string().optional(),
  lines: z.tuple([z.number(), z.number()]).optional().describe('Lines of the replayed (finished) file.'),
  code: z.string().optional().describe('The code commented on.'),
  text: z.string(),
  sent: z.boolean().optional(),
});

export type ReplayComment = z.infer<typeof ReplayCommentSchema>;

export const ReplaySchema = z
  .object({
    from: HASH.describe('Version before the change (from prepare_replay).'),
    to: HASH.describe('Version after the change (from prepare_replay).'),
    label: z.string().optional().describe('What is replayed, e.g. "uncommitted changes" or "main...feature".'),
    reasons: z
      .enum(['author', 'inferred'])
      .describe('author: you wrote this code in this session, so the reasons you give are the real ones. inferred: you did not; the reasons are read from the code and its history, and the panel says so.'),
    comments: z.array(ReplayCommentSchema).optional().describe("The learner's review comments (managed by Nautilus)."),
  })
  .describe('Makes this walkthrough a replay: a finished change, rebuilt block by block with `write` commands.');

export const WalkthroughSchema = z
  .object({
    $schema: z.string().optional(),
    version: z.literal(2).optional().describe('Schema version (2).'),
    title: z.string(),
    description: z.string().optional().describe('What the learner will understand by the end (Markdown).'),
    commit: HASH.optional().describe(
      'Full hash of the commit the walkthrough was written against (`git rev-parse HEAD`). The extension compares it with what the learner has checked out and offers a detached checkout of it when they differ. Stamped automatically on save when missing.',
    ),
    branch: z.string().optional().describe('Branch the commit was on when written, for display ("written on main").'),
    reached: ReachedSchema.optional(),
    replay: ReplaySchema.optional(),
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

export type Walkthrough = Omit<z.infer<typeof WalkthroughSchema>, 'steps'> & { steps: Step[] };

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

/** Precise errors for command lists (a plain union only says "invalid input"). */
function checkCommands(list: unknown, where: string, allowed?: ReadonlySet<CommandKind>): string[] {
  if (!Array.isArray(list)) {
    return [];
  }
  const errors: string[] = [];
  list.forEach((c, i) => {
    const at = `${where}, command ${i + 1}`;
    if (!c || typeof c !== 'object' || Array.isArray(c)) {
      errors.push(`${at}: a command is an object like { "say": "…" } or { "open": { … } }.`);
      return;
    }
    const keys = Object.keys(c).filter((k) => k in COMMAND_SCHEMAS);
    const kind = 'say' in c ? 'say' : keys.length === 1 ? (keys[0] as CommandKind) : undefined;
    if (!kind) {
      errors.push(
        keys.length > 1
          ? `${at}: one command per object (found ${keys.join(', ')}).`
          : `${at}: unknown command (keys: ${Object.keys(c).join(', ') || 'none'}). Commands: ${COMMAND_KINDS.join(', ')}.`,
      );
      return;
    }
    if (allowed && !allowed.has(kind)) {
      errors.push(`${at}: "${kind}" isn't allowed here (only ${[...allowed].join(', ')}).`);
      return;
    }
    const r = COMMAND_SCHEMAS[kind].safeParse(c);
    if (!r.success) {
      errors.push(`${at} (${kind}):\n${z.prettifyError(r.error).replace(/^/gm, '  ')}`);
    }
  });
  return errors;
}

function checkStep(s: unknown, where: string): string[] {
  if (!s || typeof s !== 'object') {
    return [];
  }
  const st = s as Record<string, unknown>;
  if ('blocks' in st && !('do' in st)) {
    return [`${where}: \`blocks\` is the old format. Steps are now scripts: { "title", "do": [commands] }. Rewrite it with the nautilus-walkthrough skill.`];
  }
  const errors = checkCommands(st.do, where);
  if (Array.isArray(st.discussion)) {
    st.discussion.forEach((e, i) => errors.push(...checkCommands((e as { do?: unknown })?.do, `${where}, discussion ${i + 1}`, DISCUSSION_KINDS)));
  }
  return errors;
}

function fail(errors: string[], error?: z.ZodError): never {
  throw new WalkthroughValidationError(errors.length ? errors.join('\n') : z.prettifyError(error!));
}

/** Validate and normalise (assign missing step ids, de-duplicate). Throws WalkthroughValidationError. */
export function parseWalkthrough(input: unknown): NormalizedWalkthrough {
  const steps = (input as { steps?: unknown[] })?.steps;
  const errors = Array.isArray(steps) ? steps.flatMap((s, i) => checkStep(s, `Step ${i + 1}${(s as { id?: string })?.id ? ` ("${(s as { id: string }).id}")` : ''}`)) : [];
  const result = WalkthroughSchema.safeParse(input);
  if (errors.length || !result.success) {
    fail(errors, result.error);
  }
  const wt = result.data as Walkthrough;
  if (!wt.replay && wt.steps.some((s) => s.do.some((c) => kindOf(c) === 'write'))) {
    throw new WalkthroughValidationError('`write` only works in a replay: call prepare_replay and put the `replay` it returns in the walkthrough.');
  }
  const seen = new Set<string>();
  return { ...wt, steps: wt.steps.map((s) => ({ ...s, id: uniqueStepId(s.id, seen) })) };
}

export function parseStep(input: unknown, existingIds: Iterable<string>): NormalizedStep {
  const errors = checkStep(input, 'Step');
  const result = StepSchema.safeParse(input);
  if (errors.length || !result.success) {
    fail(errors, result.error);
  }
  const step = result.data as Step;
  return { ...step, id: step.id ?? uniqueStepId(undefined, new Set(existingIds)) };
}

export function parseCommands(input: unknown, allowed?: ReadonlySet<CommandKind>): Command[] {
  const errors = checkCommands(input, 'Commands', allowed);
  const result = z.array(CommandSchema).safeParse(input);
  if (errors.length || !result.success) {
    fail(errors, result.error);
  }
  return result.data as Command[];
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
    version: 2,
    steps: steps.filter((s) => !s.ephemeral).map(({ ephemeral: _e, ...s }) => s),
  };
}

export function walkthroughJsonSchema(): unknown {
  return z.toJSONSchema(WalkthroughSchema, { target: 'draft-7' });
}
