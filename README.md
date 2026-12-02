# Nautilus: interactive code walkthroughs for VS Code

Nautilus plays **walkthroughs**: JSON lessons that guide you through real code, step by step. Your coding agent writes them (via a bundled `SKILL.md`), and over **MCP** it can also *drive* them live: grade your exercises, answer your questions with a spotlight on the relevant code, and fix confusing steps while you go.

It's built for onboarding onto large, fast-moving (often AI-generated) codebases, where reading files one by one doesn't scale.

## Building blocks

| Block | What it does |
|---|---|
| `spotlight` | Opens the file, keeps the focused code bright and **dims everything else**. Optional inline note. |
| `highlight` | Marks several ranges (across files) with notes, without dimming. Good for "these 4 handlers share a pattern". |
| `narrate` | Markdown shown in the panel and **read aloud** (TTS). Optional plain-text `speech` override. |
| `markdown` | Silent rich text. Links like `[router](src/router.ts#L10-L20)` open code. |
| `quiz` | `single` / `multiple` choice (graded instantly, with per-option explanations) or `free` text (graded by your agent). |
| `exercise` | You edit real code and submit; the extension diffs your changes against a snapshot and the agent reviews them. Progressive hints, hidden rubric, revealable solution. |
| `command` | A button that runs a shell command in a terminal (tests, scripts). Only runs on click. |

A step is `{ id, title, blocks: [...] }`; the blocks of a step run together. Code locations are `{ path, symbol?, match?, endMatch?, lines? }` and resolve in that order (**symbol** via the language server → literal **match** → **lines**), so walkthroughs survive code moving around. If an anchor drifts, the panel says so.

See [`walkthroughs/nautilus-architecture.walkthrough.json`](walkthroughs/nautilus-architecture.walkthrough.json) for a complete example (a tour of this extension's own code). The JSON Schema is in [`schema/walkthrough.schema.json`](schema/walkthrough.schema.json), and `*.walkthrough.json` files get validation and autocomplete in VS Code.

## Setup

### 1. Install the extension

```bash
npm install
npm run package                 # → nautilus-walkthroughs-0.1.0.vsix
code --install-extension nautilus-walkthroughs-0.1.0.vsix
```

For development, open this folder in VS Code and press **F5** ("Run Nautilus").

### 2. Give your agent the skill

Run **Nautilus: Install Authoring Skill into Workspace** in the target repo and pick `.opencode/skills` (opencode also reads `.claude/skills` and `.agents/skills`). Or copy [`skills/nautilus-walkthrough/SKILL.md`](skills/nautilus-walkthrough/SKILL.md) to `~/.config/opencode/skills/nautilus-walkthrough/SKILL.md` to get it in every project.

Then ask: *"Make me a walkthrough of how a request flows through the API layer."*

### 3. Connect your agent

**opencode v2: nothing to configure.** With opencode running, the extension finds the shared local opencode service on its own (the same discovery and auth the official `@opencode/client` uses). It then registers the Nautilus tools into opencode for this folder, so they show up as `nautilus_*` in any session started in this folder. The status chip in the panel header shows the connection.

**Other agents** (Claude Code, Copilot, Cursor, or opencode v1) use the HTTP MCP server on `http://127.0.0.1:7337/mcp` (localhost only, with DNS-rebinding protection). **Nautilus: Copy MCP Config for Agent** copies a ready-made snippet. These agents receive learner activity by long-polling `wait_for_event`.

> If you once added `nautilus` to `opencode.json` by hand, remove it, or you'll get the tools twice.

### 4. Narration voice

Default is the OS voice, free and offline: macOS `say`, Windows SAPI, Linux `spd-say` / `espeak-ng` / `espeak`. For a much nicer local voice, use [Piper](https://github.com/rhasspy/piper):

```jsonc
"nautilus.tts.command": "piper --model ~/voices/en_US-amy-medium.onnx --output-raw | aplay -r 22050 -f S16_LE -t raw -"
```

Any command that reads text from stdin works. Other settings: `nautilus.tts.engine` (`auto`/`os`/`command`/`off`), `nautilus.tts.voice`, `nautilus.tts.rate`, `nautilus.tts.autoplay`. Cloud engines plug in by implementing `TtsEngine` in `src/vscode/tts.ts`.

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
  | multiple-choice result | `context` (in the agent's inbox for its next turn, with no extra run) |
  | walkthrough opened | `context` |
  | step changes | `off` |

- **Agent → learner.** The agent answers with the tools (`grade_exercise`, `grade_quiz`, `answer_question`, `present`, `upsert_step`…). Results land in the panel next to the code.
- **Status.** The panel and status bar show the linked session and whether its agent is working, from opencode's event stream. If a message can't be delivered, it falls back to the `wait_for_event` queue, so nothing is lost.

Settings: `nautilus.opencode.enabled`, `nautilus.opencode.url` (empty = auto-discover the shared service; for a custom server, store its password with **Nautilus: Set opencode Server Password**), `nautilus.opencode.notify`.

## Detours: deviating from the walkthrough

A clarifying question often deserves more than a sentence. It might need its own spotlight on other code, or a small diagram, or a check that it landed. That's a **detour**: a short side trip of steps that branches off the main path.

- **Asking.** Type a question in the panel and choose **Ask** (a quick answer) or **↪ Ask for a detour**. Either way it goes to the agent's session. The message tells the agent to deviate when the question needs it.
- **Building.** The agent researches, then calls `add_detour` with the steps. The detour hangs off the step where you asked, even if you've moved on meanwhile. It's **offered**, not forced: a banner and a VS Code notification say *"Your agent prepared a detour: … [Take it] [Later]"*, and the step shows it under **Side trips from here**.
- **Taking it.** The panel shows *↪ Detour · title* and the question it answers. Next walks through the detour, and at its end **↩ Back to "…"** returns you to exactly where you were. Main-path Next/Back skip detours, and detour pips are drawn thinner.
- **Keeping it.** Agent-made detours are temporary. At the end of one you can **Keep** it (it's saved as an optional side trip for the next person) or **Discard** it. The agent can do the same with `manage_detour`.
- **Edits are visible.** When the agent rewrites the step you're on, or adds a step, a notice tells you.

In the file, a detour is just steps with `"detour": { "id", "title", "from" }`, placed after their `from` step. Authors can write them directly for tangents worth offering but not forcing.

## MCP tools

| Tool | Purpose |
|---|---|
| `get_authoring_guide` | JSON Schema + protocol for agents |
| `list_walkthroughs`, `load_walkthrough`, `get_walkthrough`, `save_walkthrough` | Files |
| `get_state` | Current step, progress, open questions, and what you have open/selected in the editor |
| `goto_step` | Navigate (`index`, `id`, `next`/`prev`/`first`/`last`) |
| `upsert_step`, `remove_step` | Edit and extend the main path live (same `id` replaces; the learner gets a notice) |
| `add_detour`, `manage_detour` | Deviate: offer a side trip that answers a question and returns; take / return / keep / drop |
| `present` | Show ad-hoc blocks right now as a one-step detour (also works with nothing loaded) |
| `wait_for_event` | Long-poll for `quiz_answered`, `exercise_submitted`, `user_question`, `step_changed`, `walkthrough_finished`… (HTTP only. In opencode these are pushed instead) |
| `grade_exercise`, `grade_quiz`, `answer_question` | Respond to the learner |

Over plain MCP the server can't push, so learner actions are queued for `wait_for_event`. If no agent is connected when you submit, the panel offers a **Copy a prompt** button to paste into your agent.

## Commands & keys

**Open Walkthrough…** (also in the explorer context menu on `*.walkthrough.json`), **Next / Previous Step** (`Ctrl/Cmd+Alt+]` / `[`), **Stop Narration** (`Ctrl/Cmd+Alt+.`), **Replay Narration**, **Ask Agent About Selection** (editor context menu), **Copy 'Tutor Me' Prompt**, **Link Walkthrough to opencode Session…**, **Set opencode Server Password**, **Copy MCP Config**, **Install Authoring Skill**, **Restart MCP Server**, **Show Log**.

## Architecture

```
src/core/        vscode-free, unit-tested under plain Node
  schema.ts      zod schemas: source of truth for types, JSON Schema, MCP tool inputs
  session.ts     walkthrough state machine (navigation, editing, quiz/exercise progress, questions)
  events.ts      learner-event queue + long-poll
  tools.ts       transport-neutral tool definitions (shared by both transports)
  mcpServer.ts   stateless Streamable-HTTP MCP server over the Session
  notify.ts      learner event → agent message formatting + per-event policy
  guide.ts       agent protocol text
src/opencode/
  bridge.ts      opencode v2: service discovery, client-MCP tool registration,
                 session linking, synthetic-message delivery, busy/idle tracking
src/vscode/      editor side effects
  anchors.ts     symbol → match → lines resolution
  spotlight.ts   dimming / highlight / inline-note decorations
  tts.ts         pluggable TTS engines
  exercise.ts    baseline snapshots + submission diffs
  panel.ts       sidebar webview host
src/extension.ts controller: Session changes → spotlight, narration, panel; panel messages → Session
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

- `diagram` block (Mermaid) for architecture overviews; `diff` block to walk through a commit or PR.
- `trace` block: an animated hop through a call chain (go-to-definition tour).
- Spaced-repetition review: re-ask missed quiz questions days later.
- Coverage view: which folders have walkthroughs, and which walkthroughs have drifted anchors (CI check).
- Cloud TTS adapter (OpenAI / ElevenLabs), with caching of generated audio per step.
