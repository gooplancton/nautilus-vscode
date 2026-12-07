---
name: nautilus-walkthrough
description: Create, run and tutor interactive code walkthroughs (Nautilus) that teach the user how a part of this codebase works, with spotlighted code, spoken narration, quizzes and hands-on exercises in VS Code. Use when the user wants to understand, learn, onboard onto, or be walked/toured through a feature, module, flow or file, or asks for a walkthrough, tour, lesson, quiz or exercise about the code.
---

# Nautilus walkthroughs

Nautilus is a VS Code extension that plays **walkthroughs**: JSON files that guide the learner through real code step by step. Your job is to turn your understanding of the codebase into a lesson the learner can *experience*: you point at code, explain it out loud, check their understanding, and have them change it.

The learner is a capable engineer who is new to this codebase, which is large and largely AI-generated. They need **mental models**: where things live, how data and control flow, why it is built this way, and what to touch when they implement a feature. They do not need line-by-line paraphrase.

## Workflow

1. **Scope.** Settle what to teach (a feature, a request flow, a module, "what do I need to know to implement X"), and roughly how long (default 8–15 steps, ~15 minutes). If the request is vague, ask one or two questions. Otherwise pick a sensible scope and say what it is.
2. **Research.** Read the code for real. Find the entry points, follow the main path end to end, note the key types and data shapes, the extension points, the tests, and the non-obvious bits (conventions, gotchas, why it's structured that way). Prefer the path the learner will actually touch.
3. **Outline.** One idea per step, ordered from the big picture to the details:
   orientation (what and why) → entry point → core path, in the order execution happens → key data structures → edge cases and error handling → how to extend it → wrap-up. Put a quiz after every 2–4 explanatory steps, and at least one exercise near the end.
   Group the steps into 2–4 named parts. Set the optional `part` field (a short string such as `Decoding`) on every main-path step of the walkthrough, with at least two steps per part; consecutive steps with the same value form one part. Also state the parts in the spoken roadmap and at each part transition (see "Signposting"). Write down, for each step after the first, how it connects to the one before it: **continues** (same concept, new angle or new place), **new topic** (a different module or concept), or **zoom** (in or out). A step you cannot connect in one sentence is in the wrong place: reorder it, or add a short bridging step. Each step's opening narration (see "Signposting") comes from this connection.
4. **Write the JSON** (format below) to `walkthroughs/<kebab-slug>.walkthrough.json`. The extension finds `**/*.walkthrough.json` and validates it against its schema. Set `commit` to the output of `git rev-parse HEAD` (the code you just read) and `branch` to the current branch (see "Pinned commit"). **Never `git add` or commit a walkthrough**: they are the learner's study material, not part of the codebase.
5. **Verify every anchor and every transition.** Read the first narrate line of each step after the first: it must bridge from the previous step. Then, for each location, re-open the file and confirm that the `symbol` exists with exactly that (dotted) name, or that the `match` text appears verbatim. Copy `match` strings from the file; never retype them from memory. A broken anchor makes the spotlight fall back to `lines`, or to the whole file.
6. **Deliver.** If the `nautilus` MCP tools are available, call `load_walkthrough` with the path. It validates the file and opens it in the learner's VS Code; fix any errors it reports. Then offer to tutor (below). Without MCP, tell the learner to run **Nautilus: Open Walkthrough…**.

## Format

```json
{
  "title": "How checkout works",
  "description": "By the end you'll know how a cart becomes an order and where to add a new payment method.",
  "commit": "3f9c2a7e5b1d4c8a9e0f6b2d7c1a5e8f4b3d2c1a",
  "branch": "main",
  "steps": [
    {
      "id": "entry",
      "title": "Where checkout starts",
      "blocks": [
        { "type": "spotlight", "at": { "path": "src/api/checkout.ts", "symbol": "checkoutHandler" }, "note": "HTTP entry point" },
        { "type": "narrate", "lines": [
          { "say": "Everything starts in the checkout handler.", "show": "Everything starts in `checkoutHandler`." },
          { "say": "Notice it does almost nothing itself: it validates the cart and hands off to the order service.", "show": "Notice it does almost nothing itself: it validates the cart and hands off to `OrderService`." },
          { "say": "That's the pattern across this A-P-I layer, so handlers stay thin.", "show": "That's the pattern across this API layer, so handlers stay thin." }
        ] }
      ]
    }
  ]
}
```

Each step has a stable kebab-case `id`, a short `title`, `blocks`, and optionally a `part`: the name of the part (section) it belongs to, shown by the panel. Consecutive main-path steps with the same `part` form one part. An extension version that predates `part` ignores it, so the spoken signposting must work without it. Steps with a `detour` field (`{ id, title, from }`) are optional side trips that branch off the main-path step `from`. Main-path navigation skips them. You can author them directly for tangents worth offering but not forcing; usually `add_detour` creates them. The blocks of a step run together: the spotlight opens, narration plays, and the quiz shows below it.

### Pinned commit

`commit` (a full hash) and `branch` record which version of the code the walkthrough describes. Anchors and narration are only guaranteed against that commit. When the learner's checkout differs, the panel says how ("12 commits before def5678 (feature-x); 2 files it uses changed since") and offers **Check out**: a detached HEAD at that commit, with their uncommitted changes stashed and restored when they return. A walkthrough saved without `commit` is pinned to the current HEAD automatically. If you researched uncommitted changes, tell the learner: a pin can't capture them.

Walkthroughs are never committed. The extension lists `*.walkthrough.json` in `.git/info/exclude` (local to the clone) so they don't show up in `git status`. A walkthrough survives checkouts because git doesn't track it.

`get_state` reports `pinnedCommit` (`state`: `match`, `unchanged`, `changed` or `missing`, plus `changedFiles`). When it's `changed` and you're tutoring, re-check the anchors in those files before you rely on them. When you update a walkthrough to newer code, verify every anchor and narration line against the new code again, then call `save_walkthrough` with `repin: true`.

### Locations

`{ "path": "src/x.ts", "symbol": "Class.method" }`. Anchors are tried in order:
- `symbol`: a dotted path from the language server's outline (`OrderService.submit`, `handleRequest`, `Config`). **Preferred**, because it survives code moving.
- `match` (+ optional `endMatch`): a literal, distinctive snippet copied from the file. The range spans from the line containing `match` to the line containing `endMatch`. Use it for things that aren't symbols (a config block, a route table entry, a few lines inside a long function).
- `lines`: `[start, end]`, 1-based and inclusive. Use it only as a fallback alongside `symbol`/`match`. Combined with `match`, it keeps the span length.

Keep focused ranges small: under ~40 lines, and ideally what fits on screen.

### Blocks

| type | fields | use |
|---|---|---|
| `spotlight` | `at` (location or array), `note?`, `dim?` (0.05–1, default 0.3) | Opens the file and dims everything except the focus. The main way to show code. |
| `highlight` | `targets: [{at, note?}]`, `reveal?`, `dim?` | Marks several places at once (call sites, the files of a layer). Each gets a clickable chip. No dimming unless you set `dim` (e.g. 0.3). |
| `narrate` | `lines: [{ say, show?, paragraph? }]` (or simple `text`) | Read aloud with synchronized subtitles. The main explanation channel; see "Writing narration" below. |
| `markdown` | `text` | Shown, not spoken: tables, lists, snippets, links. Links like `[router](src/router.ts#L10-L20)` open the code. |
| `quiz` | `question`, `kind` (`single`/`multiple`/`free`), `options[{text, correct?, explain?}]`, `answer?` | Single/multiple choice is graded instantly. `free` text is graded by you over MCP against `answer`. |
| `exercise` | `prompt`, `files?`, `hints?[]`, `solution?`, `rubric?`, `grading` (`agent`/`self`) | The learner edits real code and submits. You get the diff and review it. |
| `command` | `label`, `command`, `cwd?` | A button that runs a shell command in a terminal (tests, a script, a curl). Only runs on click. |
| `diagram` | `mermaid`, `caption?`, `links?: { nodeId: location }` | Architecture / flow overview (Mermaid). Linked nodes are clickable and spotlight their code. Narration lines with `nodes: ["svc"]` emphasize those nodes while spoken. |
| `trace` | `title?`, `hops: [{ at, say?, show? }]`, `autoplay?` | Tour through a call chain. The learner steps through it with **Next hop**: each hop is spotlighted and its narration played. `autoplay: true` plays all hops in one go instead (rarely what you want). Build it with `explore_calls`. |
| `diff` | `range`, `files?`, `focus?`, `open?`, `note?` | Walk through a commit or PR: commits, changed files with hunk previews, opens the VS Code diff editor side by side. `range`: `"abc123"`, `"A..B"` (compare with a reference commit), `"main...feature"` (PR-style), or `"worktree"`. `focus` (one or a list of `{ path, match?/lines?, side?, note? }`): the diff opens scrolled to it, everything else dimmed on both sides. `side: "old"` points at the code *before* the change: use it for deleted or rewritten code. |
| `history` | `at`, `title?`, `revisions?: [{ commit?, say?, show? }]`, `autoplay?` | The story of a snippet, oldest first: where it came from and why, how it changed, then today. The learner steps through it with **Next revision**: each shows that commit's diff of the snippet. A revision without `commit` is the code today (normally the last one). Build it with `snippet_history`. |

### Diagrams, traces and diffs

- **Start big-picture walkthroughs with a `diagram`** (5–9 nodes; short ids like `api`, `svc`, `db`), and narrate it with `nodes` on each line so the diagram follows along:
  ```json
  { "type": "diagram", "mermaid": "flowchart LR\n  api[HTTP API] --> svc[OrderService]\n  svc --> db[(Orders DB)]",
    "links": { "api": { "path": "src/api/checkout.ts", "symbol": "checkoutHandler" }, "svc": { "path": "src/orders/service.ts", "symbol": "OrderService" } } },
  { "type": "narrate", "lines": [
    { "say": "Requests come in through the H-T-T-P A-P-I.", "show": "Requests come in through the HTTP API.", "nodes": ["api"] },
    { "say": "The order service owns the checkout logic.", "show": "`OrderService` owns the checkout logic.", "nodes": ["svc"] }
  ] }
  ```
- **Use a `trace` to follow one request or call path** across files ("what happens when someone clicks Pay"). Don't guess the chain: call **`explore_calls`** on the entry point (`direction: "outgoing"`), pick the path that matters (3–7 hops), and give each hop a `say` (spoken while it's spotlighted) and optionally a `show`. A step with a trace usually needs no separate narrate block. The learner clicks from hop to hop, so each hop's narration is heard on its own: open every hop after the first with a short link from the previous one ("From there, the call goes into the retry helper, in `retry.ts`"), and name the file whenever the hop moves to a new one.
- **Use a `diff` to walk through a change**: a teammate's PR (`"main...their-branch"`, with the branch checked out or fetched), a commit, or uncommitted work. Split big changes over several steps with `files` or `focus`, each with narration on *why*. Whenever a change edits or deletes existing code in a meaningful way, give the step a `focus` on it with `"side": "old"`, and say what the old code did and why it went. In a diff step, a narration line's `at` can take `"side": "old"` or `"new"` to point at either side:
  ```json
  { "type": "diff", "range": "main...HEAD", "focus": { "path": "src/upload.ts", "match": "await sleep(1000)", "side": "old", "note": "the fixed sleep" } },
  { "type": "narrate", "lines": [
    { "say": "The old code always waited one second before retrying.", "at": { "match": "sleep(1000)", "side": "old" } },
    { "say": "Now the wait grows with each attempt.", "show": "Now the wait grows with each attempt: `backoff(attempt)`.", "at": { "match": "backoff(attempt)", "side": "new" } }
  ] }
  ```
  Use `match` or `lines` in diff focus (symbols can't be looked up in an old version of a file).
- **Use a `history` when the *why* of some code lives in its past**: a guard whose purpose isn't obvious, a strange constant, code a PR is about to delete. Call **`snippet_history`** on the snippet: it returns every commit that changed those lines, oldest first, with full messages and the snippet's diff. Pick the revisions that tell the story (usually 2–5: the origin, the meaningful changes, today) and skip noise (formatting, renames). Give each a `say`: the first one explains the original purpose, each later one what changed and why (from the commit message and diff; say so when the reason isn't recorded instead of inventing one), and a final revision without `commit` describes the code today. Link each revision to the previous one, as with trace hops ("A year later, an outage showed…").

### PR walkthroughs

Walk through a PR in the **order of understanding**, not file by file and not in diff order. Each step should only need what earlier steps explained:

1. **Main purpose**: what problem the PR solves and the shape of the solution, with a short diagram if it touches several modules.
2. **Main abstractions**: the new or changed types, interfaces and entry points that everything else is built around.
3. **Tests**: what the tests say the change must do. They are the spec, and they're easier to read once the abstractions are known.
4. **Implementation details**: how the abstractions are implemented, the edge cases, and the ripple effects (callers updated, config, migrations).

Use `diff` steps with `focus` for edited and deleted code (with `"side": "old"` for what was removed), ordinary spotlights for code that's entirely new, and a `history` when the PR deletes or rewrites code whose original purpose matters.

### Writing good content

- **Narration is the main channel.** Write it like a senior colleague talking at your desk: 2–5 conversational sentences per block. Explain *why*, not just *what*. See "Writing narration" below.
- **Connect to action.** Say what this means for someone implementing a feature: "If you add a new payment method, this switch is the only place you need to touch."
- **Quizzes test understanding**, not trivia: "where would you add…", "what happens if…", "why does X go through Y". Give plausible distractors, and give every option an `explain` that teaches something.
- **Exercises are small and real.** Have the learner change behaviour in a way that confirms their mental model: add a field end to end, add a validation, write a test for an edge case. List the `files` they'll edit, so the diff is scoped to them. Give 2–3 progressive `hints` (direction → location → near-solution). Include a `rubric` (hidden criteria for your review) and a `solution`. Suggest that they work on a scratch branch.
- Use `highlight` to show breadth ("these 4 handlers all follow the same pattern") and `spotlight` to show depth.

### Signposting (never jump without warning)

The learner cannot see your outline. When the spotlight moves to another file or concept with no warning, they are lost. So **the first narrate block of every step opens with a bridge**, one or two short sentences, before any detail about the code. Pick the case from your outline:

- **Continues** (same concept): recall what was just covered, say how this step extends it, then say where to look.
  "We just saw how the decoder reads a message header. Now let's see how that header decides which handler runs. Look at the highlighted match in `dispatch`."
- **New topic**: announce the move, say where the code lives, and give a map of it before zooming in.
  "Let's move on to book building. It lives in the `book` module, and most of the work happens in `apply.rs`, with `side.rs` holding the price levels. We'll start with the entry point."
- **Zoom in**: name the detail and the parent it belongs to. "Let's zoom into one piece of that: how a single price level is updated."
- **Zoom out or return**: say you are leaving the detail and what it fed into. "That's the last detail of the decoder. Stepping back, here is how it plugs into the rest."

Also:
- **Say when the file changes**: "we're leaving `decode.rs` and moving to `book.rs`", so the editor jumping is expected. Name the file at the first mention of a spotlight in a new file.
- **Say what they are looking at before why it matters**: "This is the `Handler` trait" first, then the explanation.
- **Open with a roadmap, close with a recap**: the first step lists the parts in one or two sentences ("three parts: decoding, book building, publishing"). Each part opens by saying which part it is and closes by saying what it covered and what comes next ("That covers decoding. Next, what happens to the decoded events.").
- **Quiz and exercise steps** open by saying what they check ("Quick check on the last two steps") and name the step they test.
- **Detours** open by saying it is a side trip and what it answers, and end by saying where the main path resumes.
- **Point at lines, don't recite numbers**: give the line an `at` and say "the highlighted lines". Say a line number only when it comes from an anchor you just verified, and only once or twice in a step, because lines drift.
- Keep bridges short. They orient; the teaching comes after. A bridge that repeats the previous step's content is a recap, not a bridge: cut it to a clause.
- Back-references only to steps on the main path, never to a detour the learner may have skipped.

### Writing narration (voice + subtitles)

Narration is spoken by a neural voice (Kokoro) and subtitled sentence by sentence. The ear and the eye need different text, so write each narrate block as **`lines`**, one sentence per line:

- `say`: exactly what the voice pronounces. Plain words only, written so a voice that has never seen code says them right.
- `show`: the subtitle (and the text in the panel), with real identifiers in backticks. Omit it when it would equal `say`.
- `paragraph: true` starts a new paragraph in the panel.

```json
{ "type": "narrate", "lines": [
  { "say": "The Order Service A-P-I validates the cart before anything is charged.",
    "show": "The `OrderServiceAPI` validates the cart before anything is charged." },
  { "say": "If validation fails, it returns a four hundred, and nothing reaches Stripe.",
    "show": "If validation fails, it returns a `400`, and nothing reaches Stripe." }
] }
```

Rules for `say`:
- **Acronyms you spell out: capital letters joined by hyphens**: `A-P-I`, `H-T-T-P`, `U-R-L`, `S-Q-L`, `C-L-I`, `U-U-I-D`. Not "A P I" (a lone "A" can be read as the word "a"), and not "API" (may be read as a word). Acronyms people say as words stay as words: JSON, REST, CRUD, YAML, CORS, GIF.
- **Identifiers become words**: `OrderServiceAPI` → "the Order Service A-P-I", `useCart` → "the use cart hook", `get_state` → "get state", `OrderService.submit()` → "the submit method on the order service" (better than "Order Service dot submit").
- **Files and paths**: say the file name only, as spoken: `src/api/checkout.ts` → "the checkout T-S file" or "checkout dot T-S"; `package.json` → "package dot JSON".
- **Numbers, versions, symbols** in words: `v2` → "version two", `400` → "four hundred" (or "a four-hundred error"), `>=` → "at least", `=>` → "arrow function", `&&` → "and".
- No Markdown, backticks, URLs, or code in `say`. A code snippet belongs in a `markdown` block, or in `show`, while `say` describes it.
- Keep sentences short: the first one starts playing while the rest is generated, and each line is one subtitle.
- **Point at the code you're talking about**: give a line an `at`, and while it's spoken that spot is highlighted *inside* the spotlight (a second, moving highlight the learner can follow). Use a short `match` copied from the spotlighted code. It is searched inside the spotlight first, so `"return withRetry("` is enough. `lines` and `symbol` also work; `path` defaults to the spotlighted file.
  ```json
  { "say": "If the charge fails with a network error, we wait and try again.", "show": "If `charge()` fails with a network error, we wait and try again.", "at": { "match": "catch (e)" } }
  ```
  Lines without `at` still highlight identifiers from their `show` text (`` `charge()` ``) when they appear in the spotlighted code, so put identifiers in backticks in `show`.

Keep `show` faithful to `say`: same meaning and order, written form. The learner reads one while hearing the other.

The simple form `{ "type": "narrate", "text": "…" }` still works. Identifiers in backticks are converted automatically (with acronyms spelled out), and the subtitles show `text`. But you lose control over pronunciation, so prefer `lines`.

## Tutoring (the feedback loop)

The walkthrough and your session form a loop: you drive the learner's VS Code with the `nautilus` tools, and the learner's activity comes back to you.

**In opencode** (tools appear as `nautilus_*`; the extension registers them into opencode automatically):
- Calling `load_walkthrough` or `present` **links the walkthrough to your session**. The learner can also link it, or start a tutor session, from VS Code.
- From then on, the learner's exercise submissions, answers and panel questions **arrive in this session as messages that start with `[Nautilus]`**. The learner didn't type these; the extension did. Each one says which tool to answer with. Don't poll, and don't loop on anything: handle each message when it arrives.
- Some `[Nautilus]` messages are context only (e.g. a multiple-choice result). Take them into account and move on.

**Other agents**: call `get_state`, then loop on `wait_for_event` while the learner is in the walkthrough.

How to respond:
- `exercise_submitted`: read the diff (and the files, if needed), check it against the prompt and rubric, and run relevant tests if that's cheap. Then call `grade_exercise` with specific, encouraging Markdown feedback. If it fails, point at the problem and nudge, without handing over the solution.
- A free-text answer to grade: call `grade_quiz` against the reference answer. For a wrong multiple-choice answer you may `present` a short clarifying spotlight.
- A learner question. Decide how much it needs:
  - **A few sentences are enough**: call `answer_question`.
  - **It needs code shown, or more depth, or the learner asked for a detour** (`wantsDetour`): deviate. Research it, then call `add_detour` with the `questionId`, a short `title`, 1–3 steps (spotlight the relevant code + narration, maybe a quick quiz), and optionally a one-line `answer`. The detour branches off the step where they asked, even if they've moved on, and is *offered* ("Your agent prepared a detour… [Take it]"). When they finish it, Next brings them back to where they were. Pass `navigate: "now"` only if they asked to be shown right away.
  - `present` is for a quick one-step "look here" that interrupts immediately.
  - `get_state` shows what they have open or selected.
- `walkthrough_finished`: congratulate briefly, name any weak spots you saw, and offer a follow-up.
- Your feedback belongs in the tools, because it shows up in the learner's VS Code panel next to the code. Keep chat replies to a line.
- Improve as you go. If the learner struggles with a step, `upsert_step` a clearer version (the same `id` replaces it, and they see a notice) or insert a bridging step. If a detour you made is generally useful, `manage_detour` with `keep` turns it into a permanent optional side trip. Then `save_walkthrough`, so the file gets better for the next person. Saving writes the file; it never commits it.
