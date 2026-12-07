# Design: steps as commands (schema v2)

Status: **accepted**, decisions folded in (see "Decisions" at the end).

## Why

In v1 a step is a set of blocks that are all rendered at once. Their behavior in the editor is implicit, and the implicit rules have piled up:

- Narration `at` is really "highlight this, then say that", attached to a sentence.
- Traces and history blocks are little programs (open, highlight, say, wait for Next). Each has its own code for moving between hops, and history had to copy the trace code.
- A lot of code decides who opens the editor: spotlight vs. diff vs. history (`reveal ??=`, `diffOpened()`), "path defaults to the spotlighted file", and the reading cursor's "primary spot".
- The agent can't control order or timing: "show this file, say a sentence, now light up this part, now open that other file" isn't expressible.

In v2 a step's content is a **sequence of commands executed in order**. The panel **reveals content as it plays**. Trace and history stay as **shorthands** that expand into commands. v1 walkthroughs are not supported: agents rewrite them.

## Non-goals

- No branching, loops or variables. A step is a straight line of commands. Detours stay the way to branch.
- No change to walkthrough-level structure: an array of steps with `id`, `title`, `part`, `detour`, `task`. Pinned commits, parts, detours and guided tasks keep working as today.

## Format

```jsonc
{
  "version": 2,
  "title": "Upload retries",
  "commit": "…", "branch": "main",
  "reached": { "step": "fixed-sleep", "command": 4 },
  "steps": [
    {
      "id": "fixed-sleep", "title": "The fixed sleep goes", "part": "Retries",
      "do": [
        { "open": { "diff": "main...HEAD", "path": "src/upload.ts" } },
        { "highlight": { "match": "await sleep(1000)", "side": "old", "color": "removed", "note": "the fixed sleep" } },
        { "say": "The old code always waited one second before retrying." },
        { "highlight": { "match": "backoff(attempt)", "side": "new" } },
        { "say": "Now the wait grows with each attempt.", "show": "Now the wait grows with each attempt: `backoff(attempt)`." },
        { "pause": "Let's see backoff ›" },
        { "open": { "path": "src/backoff.ts", "symbol": "backoff", "dim": 0.3 } },
        { "say": "Here is the backoff itself." },
        { "quiz": { "question": "What happens on the fourth failure?", "options": [ … ] } }
      ],
      "discussion": [
        { "from": "you", "text": "Why 250 ms?" },
        { "from": "agent", "text": "It matches the gateway's retry window…", "do": [ { "highlight": { "match": "250" } }, { "say": "Two hundred fifty milliseconds is the gateway's window." } ] }
      ]
    }
  ]
}
```

Each command is an object with exactly one **command key** (`open`, `say`, …). `say` keeps its fields flat (`{ "say": "…", "show": "…" }`); the other commands nest them (`{ "open": { … } }`). `pause` and `clear` take a value (`true`, a label or an id), `wait` a number of milliseconds and `markdown` a string.

## Commands

Commands fall into three kinds, which matters for playback (see "Execution"):

- **Scene** commands change what the editor shows. They're instant and can be replayed.
- **Timed** commands take time while playing live.
- **Interactive** commands wait for the learner, and also act as pauses.

### Scene

| Command | Fields | Effect |
|---|---|---|
| `open` | `path` + anchor (`symbol` / `match` / `endMatch` / `lines`), **or** `commit` + `path` (the file at that commit, read-only), **or** `diff` (a range, as in v1: `"abc123"`, `"A..B"`, `"main...feature"`, `"worktree"`) + `path?`; `dim?` | Opens the file (or diff) in the code column and makes it the **current target** (below). With an anchor, it reveals and spotlights that range: the shorthand for `open` followed by `highlight` with `dim`. With `dim`, the rest of the file is dimmed. Opening something else clears the previous file's highlights unless they have an `id`. |
| `highlight` | anchor (`path?` defaults to the current target), `side?` (`"old"`/`"new"`, in a diff), `color?`, `note?`, `id?`, `dim?` | Lights up a range. `color` is one of five named theme-aware colors: `focus` (default), `added`, `removed`, `warning`, `info`. Without `id`, a highlight lasts until the next `highlight` or `open` (a moving spotlight). With `id`, it stays until `clear`ed or the step ends, so several can be on screen at once in different colors. `dim` dims everything else in the file. In a diff, the matching lines on the other side are lit too (as with v1 diff focus). |
| `spotlight` | anchor, `side?`, `note?`, `dim?` | Sets the **area** (added in 0.12): the range kept bright while the rest is dimmed. `open` with an anchor sets it too. Highlights move inside it without replacing it, and their `match` is searched inside it first. |
| `clear` | `true` or an id | Removes one named highlight, or all highlights and dimming. |
| `scroll` | anchor | Scrolls to a range without highlighting it. |

**Narration style.** Long narration is split into short `say`s, each preceded by the `highlight` of what it talks about: the code moves with the voice. A paragraph of four sentences becomes four highlight/say pairs.

**Current target.** The last `open` sets which file (and diff side) later commands default to, so a `highlight` usually needs only a `match`. This replaces v1's "path defaults to the spotlighted file". An explicit `path` is always allowed.

### Timed

| Command | Fields | Effect |
|---|---|---|
| `say` | `say`, `show?`, `at?`, `nodes?` | Speaks **one or two sentences** (same rules as v1 narration lines; longer text is flagged when the walkthrough is loaded) and appends its `show` text to the panel. `at` is shorthand for following along *within* the sentence: a temporary highlight while it's spoken, cleared after it. With the voice off, the text appears and playback continues after a reading-time delay (setting; default ~60 ms per character, 1.5 s minimum). |
| `wait` | milliseconds | Waits, for pacing (rarely needed). |

### Interactive (each also pauses)

| Command | Fields | Effect |
|---|---|---|
| `pause` | `true` or a label | Stops until the learner presses **Next** (the button reads `label`, default "Continue ›"). This is what splits a step into **beats**. |
| `quiz` | as v1 quiz | Shows the quiz and stops. Answering it or pressing Next/Skip continues. |
| `exercise` | as v1 exercise | Shows the exercise and stops; it snapshots the files when reached. |
| `decision` | as v1 decision | Shows the decision and stops. |

### Panel content (instant, no pause)

`markdown` (a string), `diagram` (as v1, incl. `links`; later `say` commands can take `nodes`), `run` (the v1 `command` block: a button that runs a shell command, renamed so it doesn't clash with "command").

### Shorthands (expanded when the step starts)

| Shorthand | Expands to |
|---|---|
| `trace` (as v1) | For each hop: `open` the hop with `dim: 0.3` and a "2/5" note, then `say` its narration, then `pause` ("Next hop ›"), except after the last hop. With `autoplay: true`, no pauses. |
| `history` (as v1) | For each revision: `open` that commit's diff of the snippet, `highlight` the snippet on both sides with dimming, `say` the narration, then `pause` ("Next revision ›"). A revision without `commit` opens the file today. Needs git, so it expands when the step starts (asynchronously). |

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

- The step body is a **transcript**: each `say` appends its sentence, and markdown, diagrams, quizzes, exercises, decisions and run buttons appear when reached. The sentence being spoken is highlighted.
- Scene commands don't print text. An `open` shows as a small file chip ("📂 upload.ts", "± main...HEAD · upload.ts"); a `highlight` shows as a ◎ marker before the sentence that follows it. Clicking either **seeks** there.
- **`reached`** (walkthrough field, `{ step, command }`): the furthest point the learner has played. It only grows. Everything before it stays revealed, even after going back; everything after it is hidden. Main-path steps after `reached.step` are hidden in the outline and the step pips (shown as locked, without titles). Inside `reached.step`, commands are revealed up to `reached.command`. Going back to an earlier step shows it fully revealed with a "↺ Replay step" button; going forward past the reached point reveals as it plays. `reached` is written to the walkthrough file as the learner progresses (only that field is updated in the file), so it survives reloads. Detour steps track how far they were played in memory only.
- Step completion (for "Next ›" vs "Skip ›"): playback reached the end of the step and its quizzes/exercises are done.

### Discussion

Each step has a **discussion**, separate from `do`: the learner's questions about the step and the agent's answers, in order. The "Ask" box sits under it.

- A question is appended as `{ from: "you", text }` and sent to the agent (`user_question`, as today).
- The agent answers with `answer_question { questionId, text, do? }`. The answer is appended as `{ from: "agent", text, do }`, and its commands run immediately: the agent can highlight code, open a diff and say a sentence while answering. A "▶ Show" button on the entry replays them later.
- `present { text?, do }` appends an agent entry without a question (an unprompted aside). Discussion commands are limited to scene commands and `say`. Anything interactive (a quiz, an exercise) goes in a detour (`add_detour`).
- Discussions are saved in the walkthrough file with `reached`, so the Q&A stays with the step.

## Addressing and progress

Quiz and exercise progress is keyed today by `stepId/blockIndex`. In v2 it's keyed by **top-level command index** (`stepId/3`), or by `stepId/<id>` when the command has an `id`. Expansion happens inside a top-level command (a trace's hops, a history's revisions), so it never shifts these keys. Interactive commands can't appear inside shorthands, so they're always top-level.

Events (`quiz_answered`, `exercise_submitted`, …) rename `blockIndex` to `command` (the same top-level index). `get_state` reports `reached` and which steps are hidden.

## MCP and agents

- `upsert_step`, `add_detour`, `begin_step`, `present_change`, `finish_task`: take `do` (commands) instead of `blocks`.
- `answer_question` takes `do?`; `present` appends an agent entry to the current step's discussion (see "Discussion").
- `snippet_history`, `explore_calls`: unchanged. They produce material for the shorthands.
- Skills: the walkthrough skill's "Blocks" section becomes "Commands", with a worked example of a step written as a script. The guidance on transitions, signposting, `say`/`show` and PR order carries over unchanged. The main new guidance: put a `pause` wherever the learner should look before moving on (usually every 2–4 sentences, and before switching files), and use `id`s only for highlights that must stay while you talk about something else.

## Guided tasks

The status flow (planned → agent working → awaiting review → done, etc.) remains step data in `task`. Only the content becomes commands:

- The change review stays task UI, as today: when a step's change is live and the step's commands leave nothing highlighted, the change is spotlighted, and the approve / request changes / revert controls are in the task section.
- The plan step: `propose_plan` builds `say`s + touchpoint `highlight`s (with `dim: 0.3`) + `decision`s.
- The task panel parts (step list, thread, PR description) aren't step content and don't change.

## No v1

v1 walkthroughs (with `blocks`) fail validation with a message saying they need rewriting as commands. The agent rewrites them using the skill.

## What gets simpler

- `activateStep`'s per-block switch, `reveal ??=` priorities, `diffOpened()`, `primarySpot()`, and the separate trace/history hop state are all replaced by the interpreter plus the current target.
- One mechanism for Next/Back inside a step (beats) instead of `manualTrace()` special cases.
- The reading cursor stops guessing its scope: `say … at` resolves against the current target.

## Risks

- **Size.** This touches the player, panel, schema, MCP tools, both skills and most tests. It's the largest change so far.
- **Seeking in long steps** replays all earlier commands. That's cheap for scene commands, but each `open` resolves anchors. Mitigation: cache resolved anchors per step, which already happens for narration focus.
- **Async expansion** (`history` needs git) delays the start of a step slightly. Expansion is cached per step and done in prefetch for the next step.
- **Pauses are new for agents.** Too few and steps run on; too many and they feel choppy. The skill needs good guidance, and the review of agent-written walkthroughs should check pause placement.

## Implementation plan

1. **Schema v2** (`src/core/schema.ts`): commands, shorthands, `reached`, `discussion`; lint warnings (long `say`s).
2. **Interpreter** (`src/core/player.ts`, vscode-free): expansion, the scene fold, beats, seek-by-replay, reached, cancellation, driving an `Effects` interface. Unit tests with a fake.
3. **VS Code effects**: render a scene (open/diff/commit targets, named colors, dimming, side mapping), say with TTS or a reading delay, the reading cursor.
4. **Panel**: transcript with reveal, chips that seek, hidden future steps, Replay, discussion. Playwright tests.
5. **Session, MCP, guided tasks** on commands; `reached` and discussion persisted to the file.
6. **Skills, README, guide text, example**, then a run in real VS Code.

## Decisions

1. Colors: the five named ones.
2. Voice off: playback continues after a reading-time delay.
3. `say` is one or two sentences; long narration is split into highlight/say pairs.
4. Revisiting: a walkthrough-level `reached` position; everything before it stays revealed, everything after it is hidden.
5. Questions: a per-step `discussion`, separate from `do`.
6. No backwards compatibility with v1.
