# Design: steps as commands (schema v2)

Status: **proposal**, for review before implementation.

## Why

In v1 a step is a set of blocks that are all rendered at once. Their behavior in the editor is implicit, and the implicit rules have piled up:

- Narration `at` is really "highlight this, then say that", attached to a sentence.
- Traces and history blocks are little programs (open, highlight, say, wait for Next). Each has its own code for moving between hops, and history had to copy the trace code.
- A lot of code decides who opens the editor: spotlight vs. diff vs. history (`reveal ??=`, `diffOpened()`), "path defaults to the spotlighted file", and the reading cursor's "primary spot".
- The agent can't control order or timing: "show this file, say a sentence, now light up this part, now open that other file" isn't expressible.

In v2 a step's content is a **sequence of commands executed in order**. The panel **reveals content as it plays**. Trace, history and narrate stay as **shorthands** that expand into commands.

## Non-goals

- No branching, loops or variables. A step is a straight line of commands. Detours stay the way to branch.
- No change to walkthrough-level structure: an array of steps with `id`, `title`, `part`, `detour`, `task`. Pinned commits, parts, detours and guided tasks keep working as today.

## Format

```jsonc
{
  "version": 2,
  "title": "Upload retries",
  "commit": "…", "branch": "main",
  "steps": [
    {
      "id": "fixed-sleep", "title": "The fixed sleep goes", "part": "Retries",
      "do": [
        { "open": { "diff": "main...HEAD", "path": "src/upload.ts" } },
        { "highlight": { "match": "await sleep(1000)", "side": "old", "color": "removed", "note": "the fixed sleep" } },
        { "say": "The old code always waited one second before retrying." },
        { "highlight": { "match": "backoff(attempt)", "side": "new" } },
        { "say": "Now the wait grows with each attempt.", "show": "Now the wait grows with each attempt: `backoff(attempt)`." },
        { "pause": {} },
        { "open": { "path": "src/backoff.ts", "symbol": "backoff" }, "dim": 0.3 },
        { "say": "Here is the backoff itself." },
        { "quiz": { "question": "What happens on the fourth failure?", "options": [ … ] } }
      ]
    }
  ]
}
```

Each command is an object with exactly one **command key** (`open`, `say`, …), plus optional common fields: `id` (to reference it later) and `when` (reserved for later; not in v2.0).

## Commands

Commands fall into three kinds, which matters for playback (see "Execution"):

- **Scene** commands change what the editor shows. They're instant and can be replayed.
- **Timed** commands take time while playing live.
- **Interactive** commands wait for the learner, and also act as pauses.

### Scene

| Command | Fields | Effect |
|---|---|---|
| `open` | `path` + anchor (`symbol` / `match` / `endMatch` / `lines`), **or** `commit` + `path` (the file at that commit, read-only), **or** `diff` (a range, as in v1: `"abc123"`, `"A..B"`, `"main...feature"`, `"worktree"`) + `path?`; `dim?` | Opens the file (or diff) in the code column and makes it the **current target** (below). With an anchor, it reveals and spotlights that range: the shorthand for `open` followed by `highlight` with `dim`. With `dim`, the rest of the file is dimmed. Opening something else clears the previous file's highlights unless they have an `id`. |
| `highlight` | anchor (`path?` defaults to the current target), `side?` (`"old"`/`"new"`, in a diff), `color?`, `note?`, `id?`, `dim?` | Lights up a range. `color` is a named theme-aware color: `focus` (default), `added`, `removed`, `warning`, `info`. Without `id`, a highlight lasts until the next `highlight` or `open` (a moving spotlight). With `id`, it stays until `clear`ed or the step ends, so several can be on screen at once in different colors. `dim` dims everything else in the file. In a diff, the matching lines on the other side are lit too (as with v1 diff focus). |
| `clear` | `id?` | Removes one named highlight, or all highlights and dimming. |
| `scroll` | anchor | Scrolls to a range without highlighting it. |

**Current target.** The last `open` sets which file (and diff side) later commands default to, so a `highlight` usually needs only a `match`. This replaces v1's "path defaults to the spotlighted file". An explicit `path` is always allowed.

### Timed

| Command | Fields | Effect |
|---|---|---|
| `say` | `say`, `show?`, `at?` | Speaks one sentence (same rules as v1 narration lines) and appends its `show` text to the panel. `at` is shorthand for following along *within* the sentence: a temporary highlight while it's spoken, cleared after it. With the voice off, the text appears and playback continues after a reading-time delay (setting; default ~60 ms per character, 1.5 s minimum). |
| `wait` | `ms` | Waits, for pacing (rarely needed). |

### Interactive (each also pauses)

| Command | Fields | Effect |
|---|---|---|
| `pause` | `label?` | Stops until the learner presses **Next** (the button reads `label`, default "Continue ›"). This is what splits a step into **beats**. |
| `quiz` | as v1 quiz | Shows the quiz and stops. Answering it or pressing Next/Skip continues. |
| `exercise` | as v1 exercise | Shows the exercise and stops; it snapshots the files when reached. |
| `decision` | as v1 decision | Shows the decision and stops. |

### Panel content (instant, no pause)

`markdown` (`text`), `diagram` (as v1, incl. `links`; later `say` commands can take `nodes`), `run` (the v1 `command` block: a button that runs a shell command, renamed so it doesn't clash with "command").

### Shorthands (expanded when the step starts)

| Shorthand | Expands to |
|---|---|
| `narrate` (`lines` or `text`, as v1) | One `say` per line (with each line's `at` and `nodes`), and a paragraph break where `paragraph: true`. |
| `trace` (as v1) | For each hop: `open` the hop with `dim: 0.3` and a "2/5" note, then `say` its narration, then `pause` ("Next hop ›"), except after the last hop. With `autoplay: true`, no pauses. |
| `history` (as v1) | For each revision: `open` that commit's diff of the snippet, `highlight` the snippet on both sides with dimming, `say` the narration, then `pause` ("Next revision ›"). A revision without `commit` opens the file today. Needs git, so it expands when the step starts (asynchronously). |
| `spotlight` / `highlight` (v1 shapes) | `open` + `highlight` with `dim` / several `highlight`s with `id`s. Kept so v1 walkthroughs and agent habits keep working. |

The panel labels expanded commands with their shorthand ("Trace · From the handler to the DB", "Hop 2/5"), so they look as they do today.

## Execution

The player interprets one step at a time. Its state is `(step, position)`: the index of the next command to run, in the step's **expanded** command list.

**Playing.** From `position`, run commands in order. Scene commands apply instantly. `say` waits for the sentence (TTS). Interactive commands render and stop. Reaching the end of the step stops too: Next then goes to the next step, as today.

**Beats.** Pauses and interactive commands split a step into beats. **Next** plays the next beat; once the step is finished, it goes to the next step. **Back** goes to the start of the current beat if playback is partway through it; otherwise to the previous beat; at the first beat, to the previous step. The Next/Back buttons, `Ctrl/Cmd+Alt+]` and `[`, and "Next hop ›" labels all come from this one mechanism.

**Seeking replays, it doesn't undo.** To get to position *k* (Back, reopening a walkthrough, `goto_step`, clicking a past item in the panel), the player:

1. clears the editor state (highlights, dimming) and the panel transcript of this step;
2. **replays** commands 0…k-1 *silently*: scene commands apply, `say` appends its text without speaking, interactive commands render in their answered/unanswered state, and nothing waits;
3. plays from *k* normally.

Scene commands are deterministic, so replay rebuilds exactly the right editor state, with nothing to undo. Replaying `open` re-opens files (the last one wins), which is cheap. Only the final scene is shown, so replay doesn't flicker through intermediate files.

**Cancellation.** Every run carries the current activation token (as `activateStep` does today). Navigating cancels it: the speech stops, pending waits resolve, and stale async work (anchor resolution, git) is discarded.

**Prefetch.** The `say` commands of the current and next step are known up front, so TTS prefetch works as today, without the per-block special cases.

**Autoplay off** (`nautilus.tts.autoplay: false`): entering a step plays its scene commands up to the first `say`, then stops with **▶ Play**, as today.

## The panel: revealed as it plays

- The step body is a **transcript**: each `say` appends its sentence (in paragraphs), and markdown, diagrams, quizzes, exercises, decisions and run buttons appear when reached. The current sentence is highlighted while spoken (today's caption behavior).
- Scene commands don't print text. They show as small inline chips ("📂 upload.ts", "◎ highlight", "± diff main...HEAD"). Clicking a chip **seeks** there: the editor returns to that moment and playback continues from it.
- Past interactive commands stay in the transcript, in their answered state.
- **Coming back to a step** you've already seen (Back from the next step, the outline, or reopening the walkthrough): it opens **fully revealed at its end**, with a "↺ Replay step" button. Seeing it again with Back would otherwise mean replaying from the start. Entering a step forward starts it from the beginning.
- **Revealing is per session**: the furthest position reached in each step is kept in memory (and in workspaceState with the other progress), so a step you've finished stays revealed.
- Step completion (for "Next ›" vs "Skip ›", and progress pips): a step is complete when playback reached its end and its quizzes/exercises are done.

## Addressing and progress

Quiz and exercise progress is keyed today by `stepId/blockIndex`. In v2 it's keyed by **top-level command index** (`stepId/3`), or by `stepId/<id>` when the command has an `id`. Expansion happens inside a top-level command (a trace's hops, a history's revisions), so it never shifts these keys. Interactive commands can't appear inside shorthands, so they're always top-level.

Events (`quiz_answered`, `exercise_submitted`, …) rename `blockIndex` to `command` (the same top-level index). `get_state` reports `position: { step, command, beat, beats }`.

## MCP and agents

- `upsert_step`, `add_detour`, `begin_step`, `present_change`, `finish_task`: take `do` (commands) instead of `blocks`. During the transition both are accepted, and `blocks` is converted.
- `present`: becomes the live command channel. It takes commands and runs them **in the current step's context** without creating a detour: "highlight this, say that" while answering a question. Its output is appended to the transcript, marked as a live aside. If the commands include interactive ones, it still creates a one-step detour, as today.
- `goto_step` gains `command?` (seek inside a step).
- `snippet_history`, `explore_calls`: unchanged. They produce material for the shorthands.
- Skills: the walkthrough skill's "Blocks" section becomes "Commands", with a worked example of a step written as a script. The guidance on transitions, signposting, `say`/`show` and PR order carries over unchanged. The main new guidance: put a `pause` wherever the learner should look before moving on (usually every 2–4 sentences, and before switching files), and use `id`s only for highlights that must stay while you talk about something else.

## Guided tasks

The status flow (planned → agent working → awaiting review → done, etc.) remains step data in `task`. Only the content becomes commands:

- New interactive command **`review_change`**: opens the step's change, lights it up as today (the green change lines plus the auto-spotlight), and shows the approve / request changes / revert controls. `present_change` appends it automatically after the agent's commands.
- The plan step: `propose_plan` builds `narrate` + touchpoint `highlight`s (with `dim: 0.3`) + `decision`s, as today but as commands.
- The task panel parts (step list, thread, PR description) aren't step content and don't change.

## Converting v1

Walkthroughs without `version: 2` are converted at load time, so the player has a single engine. Saving writes v2. The converter is a pure function in `src/core` with unit tests, and every v1 test walkthrough goes through it.

| v1 block | v2 commands |
|---|---|
| `narrate` | `narrate` shorthand (unchanged) |
| `markdown`, `diagram`, `quiz`, `exercise`, `decision` | same, as commands |
| `command` | `run` |
| `spotlight` | `open` with the first location's anchor and `dim`; `highlight` with an `id` for the others; `note` on the first |
| `highlight` | one `highlight` with an `id` per target (+ `dim` if set); the first one is `open`ed if `reveal !== false` |
| `diff` | `open { diff, path: first focus or first file }` + `highlight` per focus (`side`, `note`, with `id`s). The file list and hunk previews become a panel item, as today |
| `trace`, `history` | unchanged (shorthands) |

**Ordering:** v1 applied every scene block before narration started, so the converter emits a step's scene commands first (spotlight, highlight, diff, in block order), then the rest in their original order. That reproduces today's behavior exactly. A v1 step has no pauses except inside traces and histories, which matches today too.

## What gets simpler

- `activateStep`'s per-block switch, `reveal ??=` priorities, `diffOpened()`, `primarySpot()`, and the separate trace/history hop state are all replaced by the interpreter plus the current target.
- One mechanism for Next/Back inside a step (beats) instead of `manualTrace()` special cases.
- The reading cursor stops guessing its scope: `say … at` resolves against the current target.

## Risks

- **Size.** This touches the player, panel, schema, MCP tools, both skills and most tests. It's the largest change so far. The converter keeps old walkthroughs working throughout.
- **Seeking in long steps** replays all earlier commands. That's cheap for scene commands, but each `open` resolves anchors. Mitigation: cache resolved anchors per step, which already happens for narration focus.
- **Async expansion** (`history` needs git) delays the start of a step slightly. Expansion is cached per step and done in prefetch for the next step.
- **Pauses are new for agents.** Too few and steps run on; too many and they feel choppy. The skill needs good guidance, and the review of agent-written walkthroughs should check pause placement.

## Implementation plan

1. **Schema v2 + converter** (`src/core/commands.ts`): zod schemas for commands, `expand(step, ctx)` for the shorthands, `fromV1(walkthrough)`. Unit tests: every v1 block shape, ordering, keys.
2. **Interpreter** (`src/core/player.ts`, vscode-free): the `(step, position)` state machine with beats, seek-by-replay and cancellation. It drives an `Effects` interface (open, highlight, clear, say, render), so it's testable with a fake. Tests: play, pause, Next/Back across beats and steps, seek, cancel mid-`say`, voice off.
3. **VS Code effects**: open/diff/highlight with named colors (theme-aware decoration types per color), current target, side mapping (reusing `mapRange`).
4. **Panel**: the transcript with reveal, chips with seek, fully-revealed revisit + Replay, beat-aware nav labels. Playwright tests.
5. **MCP + session**: `do` everywhere, `present` as the live channel, `goto_step { command }`, event field rename, `get_state` position.
6. **Guided tasks**: `review_change`, and plan/build/wrap-up content as commands.
7. **Skills + README + guide text**, then a real-VS-Code run of a v1 walkthrough (converted) and a new v2 one.

Each phase leaves the extension working: phases 1–3 run v1 walkthroughs through the converter and the new interpreter, with the panel unchanged, before the reveal UI lands in phase 4.

## Open questions

1. **Named colors.** Are `focus`, `added`, `removed`, `warning`, `info` enough, or do you want arbitrary colors too (risky across themes)?
2. **Voice off.** Should playback pause after every `say` (click to continue) instead of a reading-time delay?
3. **Revisiting a step:** fully revealed (proposed), or replay from the start?
4. **`present` without a detour:** is a live aside appended to the current step's transcript what you want, or should agent asides stay visually separate (e.g. an indented "Agent" box)?
