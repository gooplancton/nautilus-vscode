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

### 3. Connect the agent over MCP (optional, recommended)

The extension runs a Streamable-HTTP MCP server on `http://127.0.0.1:7337/mcp` (localhost only, with DNS-rebinding protection). **Nautilus: Copy MCP Config for Agent** copies a ready-made snippet. For opencode:

```bash
opencode mcp add nautilus --url http://127.0.0.1:7337/mcp
```

or in `opencode.json`:

```json
{
  "$schema": "https://opencode.ai/config.json",
  "mcp": { "servers": { "nautilus": { "type": "remote", "url": "http://127.0.0.1:7337/mcp", "oauth": false } } }
}
```

(Older opencode versions put servers directly under `"mcp"` with `"enabled": true`.)

With MCP connected, ask your agent: *"Tutor me through the checkout walkthrough."* It will load the walkthrough and listen for your answers. The panel shows a green **Agent listening** dot while it does.

> One MCP server per VS Code window: if you use several windows, set `nautilus.mcp.port` per workspace. Set `nautilus.mcp.token` to require `Authorization: Bearer <token>`.

### 4. Narration voice

Default is the OS voice, free and offline: macOS `say`, Windows SAPI, Linux `spd-say` / `espeak-ng` / `espeak`. For a much nicer local voice, use [Piper](https://github.com/rhasspy/piper):

```jsonc
"nautilus.tts.command": "piper --model ~/voices/en_US-amy-medium.onnx --output-raw | aplay -r 22050 -f S16_LE -t raw -"
```

Any command that reads text from stdin works. Other settings: `nautilus.tts.engine` (`auto`/`os`/`command`/`off`), `nautilus.tts.voice`, `nautilus.tts.rate`, `nautilus.tts.autoplay`. Cloud engines plug in by implementing `TtsEngine` in `src/vscode/tts.ts`.

## MCP tools

| Tool | Purpose |
|---|---|
| `get_authoring_guide` | JSON Schema + protocol for agents |
| `list_walkthroughs`, `load_walkthrough`, `get_walkthrough`, `save_walkthrough` | Files |
| `get_state` | Current step, progress, open questions, and what you have open/selected in the editor |
| `goto_step` | Navigate (`index`, `id`, `next`/`prev`/`first`/`last`) |
| `upsert_step`, `remove_step` | Edit and extend the walkthrough live (same `id` replaces) |
| `present` | Show ad-hoc blocks right now as a temporary "live" step (also works with nothing loaded) |
| `wait_for_event` | Long-poll for `quiz_answered`, `exercise_submitted`, `user_question`, `step_changed`, `walkthrough_finished`… |
| `grade_exercise`, `grade_quiz`, `answer_question` | Respond to the learner |

MCP is client-initiated, so learner actions are queued and the agent long-polls `wait_for_event`. If the agent isn't listening when you submit, the panel offers a **Copy a prompt** button to paste into your agent.

## Commands & keys

**Open Walkthrough…** (also in the explorer context menu on `*.walkthrough.json`), **Next / Previous Step** (`Ctrl/Cmd+Alt+]` / `[`), **Stop Narration** (`Ctrl/Cmd+Alt+.`), **Replay Narration**, **Ask Agent About Selection** (editor context menu), **Copy 'Tutor Me' Prompt**, **Copy MCP Config**, **Install Authoring Skill**, **Restart MCP Server**, **Show Log**.

## Architecture

```
src/core/        vscode-free, unit-tested under plain Node
  schema.ts      zod schemas: source of truth for types, JSON Schema, MCP tool inputs
  session.ts     walkthrough state machine (navigation, editing, quiz/exercise progress, questions)
  events.ts      learner-event queue + long-poll
  mcpServer.ts   stateless Streamable-HTTP MCP server over the Session
  guide.ts       agent protocol text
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
npm test         # session + MCP server tests (real MCP client over HTTP)
npm run build    # esbuild bundle → dist/
npm run schema   # regenerate schema/walkthrough.schema.json
```

## Ideas for next steps

- `diagram` block (Mermaid) for architecture overviews; `diff` block to walk through a commit or PR.
- `trace` block: an animated hop through a call chain (go-to-definition tour).
- Spaced-repetition review: re-ask missed quiz questions days later.
- Coverage view: which folders have walkthroughs, and which walkthroughs have drifted anchors (CI check).
- Cloud TTS adapter (OpenAI / ElevenLabs), with caching of generated audio per step.
