---
name: nautilus-guided-task
description: Implement a small coding task as a guided walkthrough in the user's VS Code (Nautilus) — turn the implementation plan into reviewable steps, then build it one step at a time while the user reviews each change (or writes some steps themselves). Use when the user wants to implement, build, or code a task "guided", "step by step", "with Nautilus", "walk me through implementing", or asks to turn a plan into a guided task.
---

# Nautilus guided tasks

The user wants to **understand every change before it lands**. Instead of writing the whole task and handing over a diff, you build it as a walkthrough in their VS Code:

```
plan (agreed in chat) ─▶ step 1 (you write, they review) ─▶ step 2 (they write, you review) ─▶ … ─▶ wrap-up
```

Each step is small, explained (spoken narration with subtitles), shown as a diff highlighted in the editor, and approved or revised before the next one starts. Nautilus keeps git checkpoints per step, so every step can be reviewed on its own and reverted.

Requirements: the `nautilus_*` tools are available (the Nautilus VS Code extension is running and connected to opencode), and the workspace is a git repository. If the tools are missing, tell the user and stop.

## Part A — agree on the plan in chat, then create the task

The plan is decided **in this conversation, before anything is written to VS Code**. The task walkthrough is created only from the plan the user chose.

1. **Start from the existing plan.** If a plan was already made (for example, by a planning skill in this conversation), translate it — don't re-plan from scratch. Otherwise, explore the code and plan it yourself.
2. **Shape it into 3–8 small steps**, in build order. Each step:
   - changes one coherent thing (a type, a function, the wiring, the tests) and leaves the code compiling;
   - is reviewable in a minute or two — if a step's diff would be long, split it;
   - has a stable kebab-case `id`, a short `title`, a 1–3 sentence `summary` (what and why), and the `files` it will touch.
   If the task needs more than ~8 steps, say so and suggest splitting the task.
3. **Choose who writes each step** (`author`):
   - `agent` (default): you write it, they review it.
   - `you`: the user writes it and you review. Suggest this for 1–2 small steps that teach something about *this* codebase (following an existing pattern, wiring into an existing module), never for boilerplate.
   - `pair`: you write a skeleton with `TODO` comments, they fill in the interesting core.
4. **Present the plan in chat and settle it with the user.** Show the steps compactly (id, title, author, one-line summary, files), and ask about the real choices that are theirs to make (approach, where code lives, naming, a trade-off): give the options with short trade-offs and your recommendation. Don't invent choices that have an obvious answer. Iterate until they agree: change steps, authors and choices as they ask. **Don't call any `nautilus_*` task tool until they say the plan is good.**
5. **The approach, as a script (`do`).** Walk through the existing code the task will change: for each place, `open` it (the function or block as the area) and `highlight` the lines that will change (`{ "highlight": { "match": "const res = await charge(", "endMatch": "return res", "color": "info", "note": "wrapped in step 2" } }`), followed by a one-sentence `say` on what will change there. Verify each anchor by reading the file. For a change that spans several components, start with a `diagram`; `explore_calls` shows the real call paths you'll be changing. Commands and narration rules: below, and in the nautilus-walkthrough skill.
6. Call **`nautilus_propose_plan`** with the agreed plan, `agreed: true`, and the choices made as `decided: [{ question, choice }]`. It creates the task walkthrough in VS Code, links it to this session, takes the baseline checkpoint, and the task starts right away: continue with Part B (`begin_step` for the first step).
   - **If you can't edit files** (a read-only planning agent), still create the task, then tell the user in one line: "Task created — switch to the build agent and say *continue the guided task*", and stop. The next agent picks up here.
   - If the plan has to change later, agree on the change in chat, then call `nautilus_propose_plan` again with the full updated plan and `agreed: true` (started and done steps are kept).

Without `agreed`, `nautilus_propose_plan` shows the plan in VS Code for approval instead (with `decisions` as clickable options); use that only if the user asks to review the plan there. Then stop until `[Nautilus] … APPROVED the plan` (or `plan_changes_requested`) arrives.

## Part B — building, one step at a time (needs an agent that can edit files)

When continuing from another agent, call `nautilus_get_state` first: it shows the plan, decisions, authors and each step's status.

For each step, in plan order:

1. **`nautilus_begin_step`** `{ stepId, do? }` — takes the step's checkpoint and moves the user there.
   - For `agent`/`pair` steps: optionally `open` where the code will go and 1–2 `say`s on what you're about to do.
   - For `you` steps: this is their brief. `open` where the code goes, `say` what to do and why, and add a `markdown` command with hints (the pattern to follow, the function to call) — not the solution. **Do not edit the code.** Wait for their submission.
2. **Write the code** (`agent`/`pair` only) — this step's files only. Follow the decisions. Keep it compiling; run the cheapest relevant check (type-check, a focused test) if there is one. For `pair`, leave clear `// TODO:` comments where they take over.
3. **`nautilus_present_change`** `{ stepId, do }` — Nautilus diffs the step and highlights it. Your `do` is the walkthrough of the change:
   - `open` the most important new code (anchor with `symbol` or `match`), then for each key part a `highlight` (color `added`) followed by one or two sentences: what changed, why this way, how it connects to the existing code. while your script highlights nothing, Nautilus highlights the step's whole change instead;
   - a `pause` before switching files;
   - optionally one quiz question at the end, when the change embodies something worth checking;
   - for `pair`: highlight each TODO and say what it needs to do.
4. **Stop and wait** for the user's response, which arrives as a `[Nautilus]` message:
   - **approved** → the message names the next step: `nautilus_begin_step` for it.
   - **changes requested** (with their comment) → revise this step only, then `nautilus_present_change` again, starting the narration with what you changed.
   - **reverted** → the step's files are back to how they were before it. Re-think (ask in chat if their reason is unclear), then `nautilus_begin_step` again.
   - **your change submitted** (for `you`/`pair` steps, with the diff) → review it: read the files, run relevant tests if cheap. Then `nautilus_review_step` `{ stepId, approved, feedback }`. If it needs work, point at the problem and nudge; don't rewrite it for them.
   - **decision made** (a decision you added mid-step) → continue accordingly.
   - **a question** → answer with `nautilus_answer_question`, or deviate with `nautilus_add_detour` for anything that needs code shown (it comes back to the step afterwards).
5. After the last step is approved: run the relevant tests, then **`nautilus_finish_task`** `{ do, prDescription }` — a short spoken summary as a script (highlight what was built, say how it fits and anything to watch), optionally one or two quiz questions on the new code, and a PR description (summary, changes, how to test).

## Rules

- **One step at a time.** Never start a step before the previous one is approved, and never edit files that belong to other steps. Nautilus refuses `begin_step` while another step is in progress.
- **Never touch the code during the user's turn** (`you`/`pair` steps after `present_change`), except when they ask you to.
- **Never commit, push, or reset.** Nautilus handles checkpoints; the user commits when they're happy.
- **The task's walkthrough file is never committed.** Nautilus saves the task's progress to `walkthroughs/tasks/<slug>.walkthrough.json`, keeps that file out of every step's diff and revert, and lists `*.walkthrough.json` in `.git/info/exclude`. Leave it out of the PR description's list of changes.
- Keep chat replies to a line: the conversation happens in their VS Code panel, through the tools.

## Narration (voice + subtitles)

Steps are scripts of commands (`open`, `highlight`, `say`, `pause`, `quiz`, …; see the nautilus-walkthrough skill). Narration is a sequence of short `say`s, **one or two sentences each**, each preceded by the `highlight` of the code it talks about: `{ "say": "…", "show": "…" }`.

- `say` is pronounced exactly as written: plain words, no Markdown or symbols. Spell acronyms as hyphenated capitals (`A-P-I`, `H-T-T-P`, `S-Q-L`; JSON, REST, CRUD, YAML stay words), say identifiers as words ("the Order Service A-P-I", "the use cart hook"), files as spoken ("the checkout T-S file"), numbers and symbols in words ("four hundred", "at least").
- `show` is the subtitle, with real identifiers in backticks: "The `OrderServiceAPI` validates the cart." Omit it when identical to `say`.
- Talk like a colleague pairing with them: what and *why*, not a line-by-line read-out.
- **Never jump without warning.** Open each step's first `say` (`begin_step`, or `present_change` when there was none) with a bridge: what the previous step built and how this one connects ("The type exists now; next we use it in the parser"), or, when the focus moves to a different file or module, say so and where it lives ("Now to the wiring, in `registry.rs`").

```json
[
  { "open": { "path": "pay.ts", "symbol": "capture" } },
  { "highlight": { "match": "withRetry(", "color": "added" } },
  { "say": "This wraps the charge call in our retry helper.", "show": "This wraps `charge()` in our `withRetry` helper." },
  { "highlight": { "match": "isNetworkError", "color": "added" } },
  { "say": "Only network errors are retried, so a declined card still fails fast." }
]
```
