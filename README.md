# Nautilus: interactive code walkthroughs for VS Code

Nautilus plays **walkthroughs**: JSON lessons that guide you through real code, step by step. Your coding agent writes them (via a bundled `SKILL.md`), and over **MCP** it can also *drive* them live: grade your exercises, answer your questions while highlighting the relevant code, and fix confusing steps while you go.

It's built for onboarding onto large, fast-moving (often AI-generated) codebases, where reading files one by one doesn't scale.

## Steps are scripts

A step is a list of **commands** played in order, so the code moves with the voice: open a file, highlight a function, say a sentence about it, highlight the next part, say the next sentence, pause.

```json
{ "id": "fixed-sleep", "title": "The fixed sleep goes", "part": "Retries", "do": [
  { "open": { "diff": "main...HEAD", "path": "src/upload.ts" } },
  { "highlight": { "match": "await sleep(1000)", "side": "old", "color": "removed" } },
  { "say": "The old code always waited one second before retrying." },
  { "highlight": { "match": "backoff(attempt)", "side": "new", "color": "added" } },
  { "say": "Now the wait grows with each attempt.", "show": "Now the wait grows with each attempt: `backoff(attempt)`." },
  { "pause": "Let's see backoff ›" },
  { "open": { "path": "src/backoff.ts", "symbol": "backoff" } },
  { "say": "Here is the backoff itself." },
  { "quiz": { "question": "What happens on the fourth failure?", "options": [ … ] } }
] }
```

| Command | What it does |
|---|---|
| `open` | Opens a file, a file at a commit, or a **diff** side by side (`"abc123"`, `"A..B"`, `"main...feature"`, `"worktree"`), and makes it the current target. With an anchor, that code becomes the **area**: it stays bright, the rest is dimmed. |
| `spotlight` | Moves the area within the current file or diff (the next function, the other side). |
| `highlight` | Lights up lines inside the area in one of five theme-aware colors (`focus`, `added`, `removed`, `warning`, `info`), with an optional inline note. In a diff, on the `old` or `new` side, with the matching lines lit on the other side. The unnamed highlight moves with the narration while the area stays; named ones (`id`) stay until `clear`. |
| `clear`, `scroll` | Remove highlights; scroll without highlighting. |
| `say` | **One or two sentences read aloud**, added to the transcript as subtitles. `say` is what the voice pronounces ("the Order Service A-P-I"), `show` the subtitle ("the `OrderServiceAPI`"). `at` highlights a spot only while the sentence is spoken; `nodes` emphasizes diagram nodes. |
| `write` | In a [replay](#replays-watch-a-finished-change-being-built): types a block of the change into the editor, while the next sentences are spoken. |
| `pause` | Waits for **Next** (with an optional button label). |
| `quiz` | `single` / `multiple` choice (graded instantly, with per-option explanations) or `free` text (graded by your agent). |
| `exercise` | You edit real code and submit; the extension diffs your changes against a snapshot and the agent reviews them. Progressive hints, hidden rubric, revealable solution. |
| `decision` | A choice for you to make (mostly in guided tasks). |
| `markdown`, `diagram`, `run` | Silent rich text; a **Mermaid** diagram with clickable nodes; a button that runs a shell command. |
| `trace` | Shorthand: a **tour through a call chain, hop by hop** (**Next hop ›**). Agents build it from real calls via `explore_calls`. |
| `history` | Shorthand: **the story of a snippet**, oldest first, each revision shown as that commit's diff of the snippet (**Next revision ›**), ending with the code today. Agents read the real history with `snippet_history` (`git log -L`). |

**Playback.** The panel shows a **transcript that reveals as it plays**: each sentence appears as it's spoken (highlighted while it is), and quizzes, diagrams and buttons appear when reached. Playback continues by itself (after a reading delay when the voice is off) and stops at pauses and quizzes: those split a step into beats. **Next** plays the next beat, then the next step; **Back** replays the previous beat. Click any sentence or code chip in the transcript to replay from there, or **↺ Replay step**.

**Progress.** The walkthrough file remembers how far you got (`reached`). Steps you haven't reached are hidden; the ones before stay revealed when you go back. Each step also has its own **discussion**: your questions about it and your agent's answers, which can point at code and be replayed with **▶ Show**.

Code locations are `{ path, symbol?, match?, endMatch?, lines? }` and resolve in that order (**symbol** via the language server → literal **match** → **lines**), so walkthroughs survive code moving around. If an anchor drifts, the panel says so.

See [`walkthroughs/nautilus-architecture.walkthrough.json`](walkthroughs/nautilus-architecture.walkthrough.json) for a complete example (a tour of this extension's own code). The JSON Schema is in [`schema/walkthrough.schema.json`](schema/walkthrough.schema.json), and `*.walkthrough.json` files get validation and autocomplete in VS Code.

## Setup

### 1. Install the extension

```bash
npm install
npm run package                 # → nautilus-walkthroughs-0.1.0.vsix
code --install-extension nautilus-walkthroughs-0.1.0.vsix
```

For development, open this folder in VS Code and press **F5** ("Run Nautilus").

**Updating:** install the newer `.vsix` over the old one, either with `code --install-extension nautilus-walkthroughs-<version>.vsix --force` or from the Extensions view (**⋯ → Install from VSIX…**), then run **Developer: Reload Window**. Settings, the Kokoro setup and cached audio are kept. After updating, re-run **Nautilus: Install Agent Skills into Workspace** so your agents get the latest skill text.

### 2. Give your agent the skill

Run **Nautilus: Install Agent Skills into Workspace** in the target repo, pick `.opencode/skills`, and choose the skills: `nautilus-walkthrough` (learning walkthroughs and tutoring), `nautilus-guided-task` (guided tasks, read by your planning agent) and `nautilus-replay` (replays of finished changes) (opencode also reads `.claude/skills` and `.agents/skills`). Or copy [`skills/nautilus-walkthrough/SKILL.md`](skills/nautilus-walkthrough/SKILL.md) to `~/.config/opencode/skills/nautilus-walkthrough/SKILL.md` to get it in every project.

Then ask: *"Make me a walkthrough of how a request flows through the API layer."*

### 3. Connect your agent

**opencode v2: nothing to configure.** With opencode running, the extension finds the shared local opencode service on its own (the same discovery and auth the official `@opencode/client` uses). It then registers the Nautilus tools into opencode for this folder, so they show up as `nautilus_*` in any session started in this folder. The status chip in the panel header shows the connection.

**Other agents** (Claude Code, Copilot, Cursor, or opencode v1) use the HTTP MCP server on `http://127.0.0.1:7337/mcp` (localhost only, with DNS-rebinding protection). **Nautilus: Copy MCP Config for Agent** copies a ready-made snippet. These agents receive learner activity by long-polling `wait_for_event`.

> If you once added `nautilus` to `opencode.json` by hand, remove it, or you'll get the tools twice.

> **Don't see it in opencode's MCP panel?** That's expected. The extension *registers* its tools with the running opencode instead of being a configured server, and opencode's MCP list may only show configured ones. Check instead: the panel header says **Link opencode session** (connected; "opencode not running" means it wasn't found), and asking the agent "which nautilus tools do you have?" lists `nautilus_*`. The tools are only offered to sessions started **in the folder open in VS Code**. **Nautilus: Diagnose opencode Connection** shows what was checked (including where opencode's service file was looked for) and how to fix it.

### 4. Narration voice: Kokoro on Apple Silicon (recommended)

Narration is the main channel, so it should sound good. On an Apple Silicon Mac, Nautilus runs **[Kokoro-82M](https://huggingface.co/mlx-community/Kokoro-82M-bf16)** locally through **[mlx-audio](https://github.com/Blaizzy/mlx-audio)**. It sounds natural, generates far faster than real time, and is private: narration about your code never leaves the machine.

1. Run **Nautilus: Set Up Kokoro Voice** (it's also offered the first time you open a walkthrough). It needs [`uv`](https://docs.astral.sh/uv/) (`brew install uv`) or a Python ≥ 3.11, and it:
   - creates a private Python 3.12 environment in VS Code's storage for the extension;
   - installs `mlx-audio[server]` and Kokoro's English text processing: `misaki`, spaCy with `en_core_web_sm` pre-installed, and the **espeak-ng fallback**. Without that fallback Kokoro silently *skips* words it doesn't know, and code identifiers are exactly those words. It skips `misaki[en]`'s PyTorch dependency, which Kokoro doesn't use;
   - downloads the model and plays a test line.
2. **Nautilus: Pick Narration Voice** lists Kokoro's voices and **previews each one as you move through the list** (`af_heart`, `af_bella`, `am_michael`, `bf_emma`, `bm_george`, …).

How it runs:
- Nautilus starts `mlx_audio.server` on a free `127.0.0.1` port the first time narration is needed (CORS limited to itself), keeps Kokoro loaded, and stops it with VS Code.
- Narration is split into sentences. The first one plays while the rest is generated, so it starts almost immediately.
- Audio is cached on disk. With `nautilus.tts.prefetch: "all"` (the default), opening a walkthrough renders all of its narration in the background, at a lower priority than whatever is playing. Stepping forward is then instant, and so are side trips offered on a step.
- **What's said and what's shown are written separately.** The agent writes each narration sentence twice: `say` for the voice (acronyms spelled with hyphens, "A-P-I"; identifiers as words, "the Order Service A-P-I"; no symbols) and `show` for the subtitle (`` The `OrderServiceAPI` … ``). The SKILL.md teaches these rules. Hyphenated capitals are used because Kokoro's text front-end (misaki) reads them as letter names, while "API" may be read as a word and "A P I" risks a lone "A" being read as "a". **Nautilus: Try Pronunciation…** lets you hear any text in the current voice.
- For the simple `text` form, identifiers in backticks are converted automatically (`` `OrderServiceAPI` `` → "Order Service A-P-I", `` `src/api/checkout.ts` `` → "checkout dot ts"), with JSON, REST, CRUD, YAML and similar kept as words.
- If Kokoro fails, that narration falls back to the OS voice with a one-time warning, so narration is never silent.

**Looking around.** The **◉ Spotlight** button next to Play (or `Ctrl/Cmd+Alt+L`) switches the dimming and the moving highlight off for the current step, so you can read the surrounding code. Press it again to switch them back on. They come back on by themselves at the next step.

**Parts.** Long walkthroughs can be grouped into parts (chapters) with `"part": "…"` on their steps. The header then reads *Part 2 of 4 · Book building · Step 3 / 12*: click the part name for an outline of all parts and steps. The first step of each part gets a small banner, and the progress bar gaps between parts.

**Following along in the code.** Scripts move the highlight between sentences. Within a sentence, a `say` can name its spot (`"at": { "match": "return withRetry(" }`, searched inside the current highlight first); otherwise, identifiers from the subtitle (`` `charge()` ``) are found in the highlighted code and marked while the sentence is spoken. Setting: `nautilus.narration.followCode` (`auto` / `authored` / `off`).

**Subtitles.** The sentence being spoken is highlighted in the transcript, and the panel scrolls to keep it in view. The text shown is each `say`'s `show` text, so `OrderServiceAPI` reads as written while the voice says "Order Service A-P-I".

Settings: `nautilus.tts.kokoro.voice`, `nautilus.tts.kokoro.model` (bf16, or 8/6/4-bit quantized), `nautilus.tts.kokoro.langCode`, `nautilus.tts.rate` (speed), `nautilus.tts.prefetch` (`all` / `next` / `off`). To use a speech server you already run (your own `mlx_audio.server`, or [Kokoro-FastAPI](https://github.com/remsky/Kokoro-FastAPI) on another machine), set `nautilus.tts.kokoro.serverUrl`. Any OpenAI-compatible `/v1/audio/speech` endpoint works.

Other engines: `nautilus.tts.engine` can also be `os` (macOS `say`, Windows SAPI, Linux `spd-say`/`espeak-ng`), `command` (any command that reads text on stdin, e.g. [Piper](https://github.com/rhasspy/piper)), or `off`. Cloud engines plug in by implementing `TtsEngine` in `src/vscode/tts.ts`.

## The feedback loop with opencode

A walkthrough is tied to an **opencode session**, and the two drive each other:

```
 opencode session ── nautilus_* tool calls (carry the session id) ──▶ VS Code: spotlight, narration, steps, grades
        ▲                                                                   │
        └──── [Nautilus] messages: submissions (with diff), answers, ◀──────┘
              questions; busy/idle state flows back to the panel
```

- **Linking.** When the agent calls `nautilus_load_walkthrough` or `nautilus_present`, its session becomes the owner of the walkthrough. You can also link from VS Code: click the status chip in the panel header (or run **Nautilus: Link Walkthrough to opencode Session…**) to pick a session in this folder, or **start a new tutor session**. VS Code remembers the link per walkthrough file, so reopening the walkthrough reconnects it.
- **Learner → agent.** Your actions become messages in that session, via opencode's `POST /api/session/:id/synthetic`. Each has a short transcript label such as *"Nautilus: exercise submitted (attempt 2)"* and is delivered as `queue`, so it never interrupts the agent mid-task. What's sent, and whether it wakes the agent, is set per event in `nautilus.opencode.notify`:

  | event | default |
  |---|---|
  | exercise submitted (diff, rubric, your note) | `wake` |
  | free-text answer to grade | `wake` |
  | question typed in the panel | `wake` |
  | walkthrough finished | `wake` |
  | review comments on a replay (`replay_review`) | `wake` |
  | multiple-choice result | `context` (in the agent's inbox for its next turn, with no extra run) |
  | walkthrough opened | `context` |
  | step changes | `off` |

- **Agent → learner.** The agent answers with the tools (`grade_exercise`, `grade_quiz`, `answer_question`, `present`, `upsert_step`…). Results land in the panel next to the code.
- **Status.** The panel and status bar show the linked session and whether its agent is working, from opencode's event stream. If a message can't be delivered, it falls back to the `wait_for_event` queue, so nothing is lost.

Settings: `nautilus.opencode.enabled`, `nautilus.opencode.url` (empty = auto-discover the shared service; for a custom server, store its password with **Nautilus: Set opencode Server Password**), `nautilus.opencode.notify`.

## Guided tasks: writing new code as a walkthrough

For small tasks, the same machinery works in the other direction: instead of learning code that exists, you **build new code step by step and understand every change before it lands**.

```
Plan (in chat) ──▶ step 1 ──▶ step 2 ──▶ … ──▶ Wrap-up
                   each step: written by the agent (you review),
                   by you (the agent reviews), or both (pair)
```

1. **Plan, in chat.** Your agent in opencode works out the plan with you in the conversation, following the **`nautilus-guided-task`** skill: the steps, who writes each one (🤖 agent, ✍ you, 🤝 pair), and the choices that are yours to make. Once you agree, it creates the task with `nautilus_propose_plan` (`agreed: true`). The panel's plan step then shows the brief, acceptance criteria, the choices made, the places that will change (highlighted in the editor) and the step list, and the build starts right away.

   (Without `agreed`, the plan is shown in the panel for approval instead, with clickable decisions and author chips: **Approve plan & start**, or **Request changes**.)
2. **Build, one step at a time.** The agent calls `begin_step`, which takes a git checkpoint and brings you to the step. Then:
   - **Agent steps:** the agent writes the code and calls `present_change`. The step shows the change (the new lines highlighted in the editor, the changed files with **Open diff**) plus narration of what changed and why. You **Approve ✓**, **Request changes** (your comment goes to the agent, which revises the same step), or **Revert step** (its files go back to how they were before it, after a confirmation listing them).
   - **Your steps:** the agent spotlights where the code goes and gives hints. You write it ("your changes so far" updates on save) and **Submit for review**. The agent reviews it in the step's comment thread and approves or sends it back.
   - **Pair steps:** the agent writes a skeleton with `TODO`s, and you complete it.

   The next step only starts after you approve. A notification tells you when a step is ready for you.
3. **Wrap-up.** Everything the task changed, a narrated summary, optionally a quick check on the new code, and a **PR description** to copy.

Details:
- **Git checkpoints** are snapshots of the working tree, untracked files included, stored under `refs/nautilus/…`. They use a temporary copy of the index, so **your index, branch and history are never touched**. Nautilus never commits or pushes. Approved steps record their exact change, so "Open diff" on an old step shows only that step.
- The task is saved to `walkthroughs/tasks/<slug>.walkthrough.json` as it progresses, so it survives a reload.
- Decisions, questions and detours work inside tasks as everywhere else.
- **Who drives:** a read-only planning agent can propose the plan. After you approve, building needs an agent that can edit files: the planner tells you to switch (e.g. to `build`) and say "continue the guided task".
- Requires a git repository.

## Replays: watch a finished change being built

When an agent hands you a finished feature, reviewing everything at once is tiring. A **replay** shows the same change in slow motion: the code is **typed block by block** while the voice explains what each block is for, how it fits the design, and what was tried and rejected, like a developer on a livestream.

Ask your agent for it (*"show me a replay of what you just built"*), with the **`nautilus-replay`** skill installed. It works for uncommitted work, a commit, a range, or a branch or PR.

- **It is the real code.** The agent doesn't write code into the replay. It names blocks, and Nautilus types the matching lines of the actual diff, in a read-only copy. Your files aren't touched, and the replay is frozen: it stays the same while the code moves on.
- **The order is chosen for understanding**: the core idea first, then what uses it, edge cases, tests. It isn't the order the agent really worked in.
- **Nothing is left out silently.** Changes that no step covered are listed at the end, with their diffs.
- **Real or inferred reasons.** If the agent narrating didn't write the code, the panel says that the reasons are inferred.
- **Commenting.** 💬 stops the replay and comments on the block you just saw; or select lines in the replayed file and choose **Comment on Selected Code** from the context menu. Comments are collected, and go to your agent together when you press **Send review**. Questions still go out right away with **Ask**.

Everything else works as in a walkthrough: **Next**, **Back** and clicking a sentence or block replay from there, and code appears and disappears accordingly. `nautilus.replay.typingSpeed` sets the speed in characters per second (`0` shows each block at once). Requires a git repository.

## Detours: deviating from the walkthrough

A clarifying question often deserves more than a sentence. It might need its own spotlight on other code, or a small diagram, or a check that it landed. That's a **detour**: a short side trip of steps that branches off the main path.

- **Asking.** Type a question in the panel and choose **Ask** (a quick answer) or **↪ Ask for a detour**. Either way it goes to the agent's session. The message tells the agent to deviate when the question needs it.
- **Building.** The agent researches, then calls `add_detour` with the steps. The detour hangs off the step where you asked, even if you've moved on meanwhile. It's **offered**, not forced: a banner and a VS Code notification say *"Your agent prepared a detour: … [Take it] [Later]"*, and the step shows it under **Side trips from here**.
- **Taking it.** The panel shows *↪ Detour · title* and the question it answers. Next walks through the detour, and at its end **↩ Back to "…"** returns you to exactly where you were. Main-path Next/Back skip detours, and detour pips are drawn thinner.
- **Keeping it.** Agent-made detours are temporary. At the end of one you can **Keep** it (it's saved as an optional side trip for the next person) or **Discard** it. The agent can do the same with `manage_detour`.
- **Edits are visible.** When the agent rewrites the step you're on, or adds a step, a notice tells you.

In the file, a detour is just steps with `"detour": { "id", "title", "from" }`, placed after their `from` step. Authors can write them directly for tangents worth offering but not forcing.

## Where the player lives

The player opens in its own side bar view. To keep the file explorer visible at the same time:

- **Move it to the editor area:** the ⧉ button in the view's title bar, or **Nautilus: Move Player to the Editor Area**. It opens as a tab beside your code, which keeps opening in the other editor group. You can drag the tab to any group or split. ⇤ in its header moves it back. Set `nautilus.player.location` to `editor` to always open it there. After a window reload, the tab comes back.
- **Or drag the side bar view** to the secondary side bar (the right-hand one): VS Code remembers where you put it.

## Pinned commits

A walkthrough describes the code at one point in time. Its `commit` (and `branch`) record which, so you know when it may have drifted:

- **Same commit:** nothing is shown.
- **Different commit, but none of the files the walkthrough uses changed:** a quiet note, e.g. *"Written at 3f9c2a7 (main), 12 commits before def5678 (feature-x). The files it uses haven't changed since."*
- **Files it uses changed:** a warning naming them ("some highlights may be off") with **Check out 3f9c2a7**. Hover the text to see the full file list.
- **Commit not in your clone:** **Fetch** runs `git fetch --all`.

**Check out** puts you on a detached HEAD at that commit. If you have uncommitted changes, Nautilus asks first, then stashes them. The panel then shows **↩ Return to feature-x**, which checks your branch out again and pops that stash. The same button appears after you close the walkthrough, and **Nautilus: Return from the Walkthrough's Commit** does it from the palette. Nautilus remembers the way back across reloads, and forgets it if you switch branches yourself. Untracked files are left alone.

Walkthroughs themselves are never committed: they're study material, not code. When Nautilus loads or saves one in a git repository, it adds `*.walkthrough.json` to `.git/info/exclude`, the clone's local ignore list, which is never committed itself. That keeps them out of `git status` and out of `git add -A`. Untracked, a walkthrough also stays put when you check out its commit, so saving one there (say, after keeping a detour) doesn't get in the way of returning. Guided tasks keep their progress file out of every step's diff and revert as well.

Walkthroughs saved without a `commit` are pinned to the current HEAD. An agent that updates a walkthrough to newer code re-pins it with `save_walkthrough` `repin: true`. Guided tasks don't use pins: they have their own baseline checkpoint.

## MCP tools

| Tool | Purpose |
|---|---|
| `get_authoring_guide` | JSON Schema + protocol for agents |
| `list_walkthroughs`, `load_walkthrough`, `get_walkthrough`, `save_walkthrough` | Files (`save_walkthrough` pins the walkthrough to HEAD when it has no `commit`; `repin: true` updates it) |
| `explore_calls` | Call hierarchy (outgoing/incoming) from the language server, as trace-ready locations |
| `snippet_history` | Every commit that changed a snippet (`git log -L`), oldest first, with full messages and the snippet's diff, for `history` commands |
| `get_state` | Current step, progress, open questions, and what you have open/selected in the editor |
| `goto_step` | Navigate (`index`, `id`, `next`/`prev`/`first`/`last`) |
| `upsert_step`, `remove_step` | Edit and extend the main path live (same `id` replaces; the learner gets a notice) |
| `propose_plan`, `begin_step`, `present_change`, `review_step`, `finish_task` | Guided tasks: plan → one reviewed step at a time → wrap-up |
| `prepare_replay` | Replays: freeze a finished change and get its diff, to rebuild it with `write` commands |
| `add_detour`, `manage_detour` | Deviate: offer a side trip that answers a question and returns; take / return / keep / drop |
| `present` | An aside right now, in the current step's discussion: text and commands that run immediately (also works with nothing loaded) |
| `wait_for_event` | Long-poll for `quiz_answered`, `exercise_submitted`, `user_question`, `step_changed`, `walkthrough_finished`… (HTTP only. In opencode these are pushed instead) |
| `grade_exercise`, `grade_quiz`, `answer_question` | Respond to the learner (`answer_question` can take `do`: highlight and say while answering) |

Over plain MCP the server can't push, so learner actions are queued for `wait_for_event`. If no agent is connected when you submit, the panel offers a **Copy a prompt** button to paste into your agent.

## Commands & keys

**Open Walkthrough…** (also in the explorer context menu on `*.walkthrough.json`), **Next / Previous Step** (`Ctrl/Cmd+Alt+]` / `[`), **Stop Narration** (`Ctrl/Cmd+Alt+.`), **Replay This Beat**, **Toggle Spotlight** (`Ctrl/Cmd+Alt+L`), **Check Out the Walkthrough's Commit** / **Return from the Walkthrough's Commit**, **Set Up Kokoro Voice**, **Pick Narration Voice**, **Try Pronunciation…**, **Move Player to the Editor Area** / **Back to the Sidebar**, **Ask Agent About Selection** (editor context menu), **Comment on Selected Code (Replay)** (editor context menu), **Copy 'Tutor Me' Prompt**, **Link Walkthrough to opencode Session…**, **Diagnose opencode Connection**, **Set opencode Server Password**, **Copy MCP Config**, **Install Agent Skills**, **Restart MCP Server**, **Show Log**.

## Architecture

```
src/core/        vscode-free, unit-tested under plain Node
  schema.ts      zod schemas: source of truth for types, JSON Schema, MCP tool inputs
  session.ts     walkthrough state machine (navigation, reached, editing, quiz/exercise progress, discussions)
  player.ts      step interpreter: shorthand expansion, scene fold, beats, playback
  replay.ts      replays: old + new file merged along the diff, blocks, anchors, typing frames, coverage check
  events.ts      learner-event queue + long-poll
  tools.ts       transport-neutral tool definitions (shared by both transports)
  mcpServer.ts   stateless Streamable-HTTP MCP server over the Session
  notify.ts      learner event → agent message formatting + per-event policy
  speech.ts      Markdown → speakable text (identifiers!), sentence chunking
  task.ts        guided tasks: plan, step authors/statuses, reviews, wrap-up
  guide.ts       agent protocol text
src/task/
  checkpoints.ts git snapshots in hidden refs, per-step diffs, exact reverts
src/tts/
  kokoro.ts      managed mlx_audio.server, pipelined sentence playback, prefetch queue, disk cache
  setup.ts       install plan (venv, mlx-audio, misaki + espeak, spaCy model), toolchain discovery
src/opencode/
  bridge.ts      opencode v2: service discovery, client-MCP tool registration,
                 session linking, synthetic-message delivery, busy/idle tracking
src/vscode/      editor side effects
  anchors.ts     symbol → match → lines resolution
  stage.ts       renders a scene: opens files and diffs, resolves anchors on either side
  replay.ts      replays: freezing a change, the read-only documents, the typing animation
  spotlight.ts   dimming / colored highlight / inline-note decorations
  tts.ts         engine selection + fallback (Kokoro / OS / command)
  kokoroSetup.ts guided mlx-audio install
  exercise.ts    baseline snapshots + submission diffs
  panel.ts       sidebar webview host
  changes.ts     step diffs: checkpoint documents, Open diff, added-line highlights
src/extension.ts controller: Session changes → player → stage, speech, panel; panel messages → player / Session
media/           webview UI (dependency-free JS + CSS using VS Code theme variables)
skills/          SKILL.md for agents
```

```bash
npm test         # session, MCP server (real MCP client over HTTP), and the opencode bridge
                 # (real @opencode/client against a fake v2 server built from the OpenAPI contract)
npm run build    # esbuild bundle → dist/
npm run schema   # regenerate schema/walkthrough.schema.json
```

## Ideas for next steps

- Spaced-repetition review: re-ask missed quiz questions days later.
- Coverage view: which folders have walkthroughs, and which walkthroughs have drifted anchors (CI check).
- Cloud TTS adapter (OpenAI / ElevenLabs), with caching of generated audio per step.
