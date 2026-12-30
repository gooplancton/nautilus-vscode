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
4. **Write the JSON** (format below; `"version": 2`) to `walkthroughs/<kebab-slug>.walkthrough.json`. The extension finds `**/*.walkthrough.json` and validates it against its schema. Set `commit` to the output of `git rev-parse HEAD` (the code you just read) and `branch` to the current branch (see "Pinned commit"). **Never `git add` or commit a walkthrough**: they are the learner's study material, not part of the codebase.
5. **Verify every anchor and every transition.** Read the first `say` of each step after the first: it must bridge from the previous step. Check that no `say` is longer than two sentences. Then, for each location, re-open the file and confirm that the `symbol` exists with exactly that (dotted) name, or that the `match` text appears verbatim. Copy `match` strings from the file; never retype them from memory. A broken anchor makes a highlight fall back to `lines`, or fail (the panel shows the error).
6. **Deliver.** If the `nautilus` MCP tools are available, call `load_walkthrough` with the path. It validates the file and opens it in the learner's VS Code; fix any errors it reports. Then offer to tutor (below). Without MCP, tell the learner to run **Nautilus: Open Walkthrough…**.

## Format

A step is a **script**: `do` is a list of commands played in order. Each command is an object with one command key. The editor shows two layers:

- the **area** under discussion (a function, a block, a config section): set by `open` with an anchor, or changed with `spotlight`. It stays bright while everything else is dimmed, until the next area;
- the **highlight** inside it, which moves with the voice: highlight the lines you're about to talk about, say one or two sentences about them, highlight the next lines, say the next sentences.

Put a `pause` wherever the learner should look before moving on.

```json
{
  "version": 2,
  "title": "How checkout works",
  "description": "By the end you'll know how a cart becomes an order and where to add a new payment method.",
  "commit": "3f9c2a7e5b1d4c8a9e0f6b2d7c1a5e8f4b3d2c1a",
  "branch": "main",
  "steps": [
    {
      "id": "entry",
      "title": "Where checkout starts",
      "part": "The request",
      "do": [
        { "open": { "path": "src/api/checkout.ts", "symbol": "checkoutHandler", "note": "HTTP entry point" } },
        { "say": "Everything starts in the checkout handler.", "show": "Everything starts in `checkoutHandler`." },
        { "highlight": { "match": "const errors = validateCart(", "endMatch": "return badRequest(errors)" } },
        { "say": "Notice it does almost nothing itself: it validates the cart first." },
        { "highlight": { "match": "const order = await orders.submit(", "endMatch": "return created(order)" } },
        { "say": "Then it hands off to the order service.", "show": "Then it hands off to `OrderService`." },
        { "pause": "Why so thin? ›" },
        { "say": "That's the pattern across this A-P-I layer, so handlers stay thin and testable.", "show": "That's the pattern across this API layer, so handlers stay thin and testable." },
        { "quiz": { "question": "Where would you add a check that the cart isn't empty?", "options": [
          { "text": "In `validateCart`", "correct": true, "explain": "Validation lives there; the handler only calls it." },
          { "text": "In `checkoutHandler`", "explain": "Handlers stay thin in this codebase." }
        ] } }
      ]
    }
  ]
}
```

Each step has a stable kebab-case `id`, a short `title`, `do`, and optionally a `part`: the name of the part (section) it belongs to. Consecutive main-path steps with the same `part` form one part. Steps with a `detour` field (`{ id, title, from }`) are optional side trips that branch off the main-path step `from`. Main-path navigation skips them. You can author them directly for tangents worth offering but not forcing; usually `add_detour` creates them.

Nautilus manages two more fields; don't write them yourself:
- `reached` (walkthrough): how far the learner has played. Steps after it are hidden from them; earlier steps stay revealed.
- `discussion` (step): the learner's questions about the step and your answers.

**How it plays.** The panel shows a transcript that grows as the step plays: each `say` adds its subtitle, and quizzes, markdown, diagrams and buttons appear when reached. Playback runs on by itself (after a reading delay when the voice is off) and stops at every `pause`, `quiz`, `exercise` and `decision`: those split a step into **beats**. **Next** plays the next beat, then goes to the next step; **Back** replays the previous beat. Clicking a sentence or a code chip in the transcript replays from there.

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

### Commands

**Scene** (change what the editor shows; instant):

| command | fields | use |
|---|---|---|
| `open` | `path` + anchor (`symbol` / `match` / `endMatch` / `lines`), or `commit` + `path` (the file at that commit), or `diff` + `path?`; `dim?`, `note?` | Opens the file (or diff) and makes it the **current target**: later commands default to it. With an anchor, that range becomes the **area**: kept bright, the rest dimmed (0.3, or `dim`). `diff`: `"abc123"`, `"A..B"` (compare with a reference commit), `"main...feature"` (PR-style) or `"worktree"`; opens side by side. |
| `spotlight` | anchor, `side?`, `note?`, `dim?` | Changes the area within the current target, without reopening (the next function in the same file, a block on the old side of a diff). Drops the moving highlight. |
| `highlight` | anchor (`path?` defaults to the current target), `side?` (`"old"`/`"new"`, in a diff), `color?`, `note?`, `id?`, `dim?` | Lights up code, inside the area if there is one. Without `id` it's the **moving highlight**: the next `highlight`, `spotlight` or `open` replaces it, and the area stays. With `id` it stays until `clear`, so several can be on screen at once. `color`: `focus` (default), `added`, `removed`, `warning`, `info`. In a diff, the matching lines on the other side light up too. |
| `clear` | `true` or an `id` | Removes everything (area, highlights, dimming), or one named highlight. |
| `scroll` | anchor | Scrolls to code without highlighting it. |

**Timed:**

| command | fields | use |
|---|---|---|
| `say` | `say`, `show?`, `at?`, `nodes?` | Speaks **one or two sentences** and adds `show` (default: `say`) to the transcript. `at` highlights something only while this sentence is spoken; `nodes` emphasizes diagram nodes. See "Writing narration". Longer `say`s are flagged when the walkthrough loads. |
| `wait` | milliseconds | A short beat of silence (rarely needed). |

**Interactive** (each stops playback until the learner continues):

| command | fields | use |
|---|---|---|
| `pause` | `true`, or the Next button label (`"Show me the tests ›"`) | Lets the learner look before moving on. |
| `quiz` | `question`, `kind` (`single`/`multiple`/`free`), `options[{text, correct?, explain?}]`, `answer?` | Choice quizzes are graded instantly. `free` text is graded by you over MCP against `answer`. |
| `exercise` | `prompt`, `files?`, `hints?[]`, `solution?`, `rubric?`, `grading` (`agent`/`self`) | The learner edits real code and submits. You get the diff and review it. |
| `decision` | `id`, `question`, `options[{label, detail?, recommended?}]`, `allowOther?` | A choice for the learner to make (mostly in guided tasks). |

**Panel content** (shown when reached; not spoken):

| command | fields | use |
|---|---|---|
| `markdown` | Markdown text | Tables, lists, snippets, links. Links like `[router](src/router.ts#L10-L20)` open the code. |
| `diagram` | `mermaid`, `caption?`, `links?: { nodeId: location }` | Architecture / flow overview (Mermaid). Linked nodes are clickable. Later `say`s with `nodes: ["svc"]` emphasize those nodes. |
| `run` | `label`, `command`, `cwd?` | A button that runs a shell command in a terminal (tests, a script). Only runs on click. |

**Shorthands** (expanded into the commands above when the step starts):

| command | fields | expands to |
|---|---|---|
| `trace` | `title?`, `hops: [{ at, say?, show? }]`, `autoplay?` | Per hop: `open` it spotlighted with a "2/5" note, `say` its line, `pause` ("Next hop ›"). Build it with `explore_calls`. |
| `history` | `at`, `title?`, `revisions?: [{ commit?, say?, show? }]`, `autoplay?` | Per revision, oldest first: open that commit's diff of the snippet, highlight it, `say` its line, `pause` ("Next revision ›"). A revision without `commit` is the code today. Build it with `snippet_history`. |

### Writing scripts

- **Area, then highlight, then say.** Open (or `spotlight`) the whole unit you're explaining: the function, the class, the block. Then split the narration into short `say`s, each preceded by the `highlight` of the lines it talks about. A paragraph of four sentences becomes up to four highlight/say pairs, all inside the same area.
- **Highlight what the sentence is about, at its real size.** A `match` alone lights only the line it's on. That's right for one statement; for an `if` block, a loop or a few related lines, add `endMatch` (the range runs from the line with `match` to the line with `endMatch`), or use `lines`. A highlight's `match` is searched inside the area first, so it can be short (`"if (attempt"`), but it must still be copied from the code.
- **Change the area when the topic changes**, not for every sentence: a new function, the next block of a long function, the other side of a diff. Several sentences about the same function share one area.
- **Pause every 2–4 sentences**, before switching files, and before a reveal ("So what happens when the charge fails? ›"). A label on the pause tells the learner what's next.
- **Named highlights for comparisons.** `{ "highlight": { "match": "MAX_RETRIES = 3", "id": "cap", "color": "warning" } }` stays lit while a moving highlight walks through the code that uses it. `clear` it when you move on.
- **One `open` per file or diff.** Opening something else drops the area and the unnamed highlights, so re-`open` when you change files, and say so out loud. Within the same file, use `spotlight` to move the area.
- **Interactive commands go at the end of a beat**, after the sentences that set them up. A quiz is usually the last command of its step, or of a dedicated quiz step.

### Diagrams, traces and diffs

- **Start big-picture walkthroughs with a `diagram`** (5–9 nodes; short ids like `api`, `svc`, `db`), followed by `say`s with `nodes`, so the diagram follows along:
  ```json
  { "diagram": { "mermaid": "flowchart LR\n  api[HTTP API] --> svc[OrderService]\n  svc --> db[(Orders DB)]",
    "links": { "api": { "path": "src/api/checkout.ts", "symbol": "checkoutHandler" }, "svc": { "path": "src/orders/service.ts", "symbol": "OrderService" } } } },
  { "say": "Requests come in through the H-T-T-P A-P-I.", "show": "Requests come in through the HTTP API.", "nodes": ["api"] },
  { "say": "The order service owns the checkout logic.", "show": "`OrderService` owns the checkout logic.", "nodes": ["svc"] }
  ```
- **Use a `trace` to follow one request or call path** across files ("what happens when someone clicks Pay"). Don't guess the chain: call **`explore_calls`** on the entry point (`direction: "outgoing"`), pick the path that matters (3–7 hops), and give each hop a `say`. The learner clicks from hop to hop, so open every hop after the first with a short link from the previous one ("From there, the call goes into the retry helper, in `retry.ts`"), and name the file whenever the hop moves to a new one. For more than one sentence per hop, write the hops out as `open`/`highlight`/`say`/`pause` instead.
- **Use a diff to walk through a change**: a teammate's PR (`"main...their-branch"`, with the branch checked out or fetched), a commit, or uncommitted work. `open` the diff for one file at a time, then `highlight` on either side. Whenever a change edits or deletes existing code in a meaningful way, highlight the old code with `"side": "old"` and say what it did and why it went:
  ```json
  { "open": { "diff": "main...HEAD", "path": "src/upload.ts" } },
  { "highlight": { "match": "await sleep(1000)", "side": "old", "color": "removed", "note": "the fixed sleep" } },
  { "say": "The old code always waited one second before retrying." },
  { "highlight": { "match": "backoff(attempt)", "side": "new", "color": "added" } },
  { "say": "Now the wait grows with each attempt.", "show": "Now the wait grows with each attempt: `backoff(attempt)`." }
  ```
  Use `match` or `lines` on the old side (symbols can't be looked up in an old version of a file).
- **Use a `history` when the *why* of some code lives in its past**: a guard whose purpose isn't obvious, a strange constant, code a PR is about to delete. Call **`snippet_history`** on the snippet: it returns every commit that changed those lines, oldest first, with full messages and the snippet's diff. Pick the revisions that tell the story (usually 2–5: the origin, the meaningful changes, today) and skip noise (formatting, renames). Give each a `say`: the first one explains the original purpose, each later one what changed and why (from the commit message and diff; say so when the reason isn't recorded instead of inventing one), and a final revision without `commit` describes the code today. Link each revision to the previous one ("A year later, an outage showed…").

### PR walkthroughs

If the user wants to watch a change being written, block by block, make a replay instead (nautilus-replay skill). A walkthrough suits changes that are best explained around existing code.

Walk through a PR in the **order of understanding**, not file by file and not in diff order. Each step should only need what earlier steps explained:

1. **Main purpose**: what problem the PR solves and the shape of the solution, with a short diagram if it touches several modules.
2. **Main abstractions**: the new or changed types, interfaces and entry points that everything else is built around.
3. **Tests**: what the tests say the change must do. They are the spec, and they're easier to read once the abstractions are known.
4. **Implementation details**: how the abstractions are implemented, the edge cases, and the ripple effects (callers updated, config, migrations).

Use diffs (`open` with `diff`, then `highlight`s, with `"side": "old"` for what was removed) for edited and deleted code, plain `open`s for code that's entirely new, and a `history` when the PR deletes or rewrites code whose original purpose matters.

### Writing good content

- **Narration is the main channel.** Write it like a senior colleague talking at your desk, pointing at the screen: short `say`s, each about the code just highlighted. Explain *why*, not just *what*. See "Writing narration" below.
- **Connect to action.** Say what this means for someone implementing a feature: "If you add a new payment method, this switch is the only place you need to touch."
- **Quizzes test understanding**, not trivia: "where would you add…", "what happens if…", "why does X go through Y". Give plausible distractors, and give every option an `explain` that teaches something.
- **Exercises are small and real.** Have the learner change behaviour in a way that confirms their mental model: add a field end to end, add a validation, write a test for an edge case. List the `files` they'll edit, so the diff is scoped to them. Give 2–3 progressive `hints` (direction → location → near-solution). Include a `rubric` (hidden criteria for your review) and a `solution`. Suggest that they work on a scratch branch.
- Show breadth with named highlights in different files or colors ("these 4 handlers all follow the same pattern"), and depth with one area and a moving highlight inside it.

### Signposting (never jump without warning)

The learner cannot see your outline. When the spotlight moves to another file or concept with no warning, they are lost. So **the first `say`s of every step are a bridge**, one or two short sentences, before any detail about the code. Pick the case from your outline:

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
- **Point at lines, don't recite numbers**: highlight them and say "the highlighted lines". Say a line number only when it comes from an anchor you just verified, and only once or twice in a step, because lines drift.
- Keep bridges short. They orient; the teaching comes after. A bridge that repeats the previous step's content is a recap, not a bridge: cut it to a clause.
- Back-references only to steps on the main path, never to a detour the learner may have skipped.

### Writing narration (voice + subtitles)

Each `say` is spoken by a neural voice (Kokoro) and subtitled. The ear and the eye need different text:

- `say`: exactly what the voice pronounces. Plain words only, written so a voice that has never seen code says them right. **One or two sentences.**
- `show`: the subtitle (and the transcript text), with real identifiers in backticks. Omit it when it would equal `say`.

```json
{ "say": "The Order Service A-P-I validates the cart before anything is charged.",
  "show": "The `OrderServiceAPI` validates the cart before anything is charged." },
{ "say": "If validation fails, it returns a four hundred, and nothing reaches Stripe.",
  "show": "If validation fails, it returns a `400`, and nothing reaches Stripe." }
```

Rules for `say`:
- **Acronyms you spell out: capital letters joined by hyphens**: `A-P-I`, `H-T-T-P`, `U-R-L`, `S-Q-L`, `C-L-I`, `U-U-I-D`. Not "A P I" (a lone "A" can be read as the word "a"), and not "API" (may be read as a word). Acronyms people say as words stay as words: JSON, REST, CRUD, YAML, CORS, GIF.
- **Identifiers become words**: `OrderServiceAPI` → "the Order Service A-P-I", `useCart` → "the use cart hook", `get_state` → "get state", `OrderService.submit()` → "the submit method on the order service" (better than "Order Service dot submit").
- **Files and paths**: say the file name only, as spoken: `src/api/checkout.ts` → "the checkout T-S file" or "checkout dot T-S"; `package.json` → "package dot JSON".
- **Numbers, versions, symbols** in words: `v2` → "version two", `400` → "four hundred" (or "a four-hundred error"), `>=` → "at least", `=>` → "arrow function", `&&` → "and".
- No Markdown, backticks, URLs, or code in `say`. A code snippet belongs in a `markdown` command, or in `show`, while `say` describes it.
- **Follow along inside a sentence** with `at`: that spot is highlighted only while the sentence is spoken (e.g. the `catch` inside the highlighted block), on top of the area and the highlight. Without `at`, identifiers in backticks in `show` are highlighted when they appear in the highlighted code, so put identifiers in backticks in `show`.
  ```json
  { "say": "If the charge fails with a network error, we wait and try again.", "show": "If `charge()` fails with a network error, we wait and try again.", "at": { "match": "catch (e)" } }
  ```

Keep `show` faithful to `say`: same meaning and order, written form. The learner reads one while hearing the other.

## Tutoring (the feedback loop)

The walkthrough and your session form a loop: you drive the learner's VS Code with the `nautilus` tools, and the learner's activity comes back to you.

**In opencode** (tools appear as `nautilus_*`; the extension registers them into opencode automatically):
- Calling `load_walkthrough` or `present` **links the walkthrough to your session**. The learner can also link it, or start a tutor session, from VS Code.
- From then on, the learner's exercise submissions, answers and panel questions **arrive in this session as messages that start with `[Nautilus]`**. The learner didn't type these; the extension did. Each one says which tool to answer with. Don't poll, and don't loop on anything: handle each message when it arrives.
- Some `[Nautilus]` messages are context only (e.g. a multiple-choice result). Take them into account and move on.

**Other agents**: call `get_state`, then loop on `wait_for_event` while the learner is in the walkthrough.

How to respond:
- `exercise_submitted`: read the diff (and the files, if needed), check it against the prompt and rubric, and run relevant tests if that's cheap. Then call `grade_exercise` with specific, encouraging Markdown feedback. If it fails, point at the problem and nudge, without handing over the solution.
- A free-text answer to grade: call `grade_quiz` against the reference answer. For a wrong multiple-choice answer you may `present` a short clarifying aside.
- A learner question. Decide how much it needs:
  - **A few sentences are enough**: call `answer_question`. The answer goes into the step's discussion. Add `do` to show code while answering: it runs right away, and the learner can replay it with ▶ Show. Allowed there: `open`, `highlight`, `clear`, `scroll`, `say`, `wait`, `markdown`.
    ```json
    { "questionId": "q3", "answer": "It matches the gateway's retry window.", "do": [ { "highlight": { "match": "250" } }, { "say": "Two hundred fifty milliseconds is the gateway's window." } ] }
    ```
  - **It needs code shown, or more depth, or the learner asked for a detour** (`wantsDetour`): deviate. Research it, then call `add_detour` with the `questionId`, a short `title`, 1–3 steps (scripts like any other: open, highlight, say, maybe a quick quiz), and optionally a one-line `answer`. The detour branches off the step where they asked, even if they've moved on, and is *offered* ("Your agent prepared a detour… [Take it]"). When they finish it, Next brings them back to where they were. Pass `navigate: "now"` only if they asked to be shown right away.
  - `present` (`text?`, `do?`) is an unprompted aside in the current step's discussion: a quick "look here" that runs immediately.
  - `get_state` shows what they have open or selected.
- `walkthrough_finished`: congratulate briefly, name any weak spots you saw, and offer a follow-up.
- Your feedback belongs in the tools, because it shows up in the learner's VS Code panel next to the code. Keep chat replies to a line.
- Improve as you go. If the learner struggles with a step, `upsert_step` a clearer version (the same `id` replaces it, and they see a notice) or insert a bridging step. If a detour you made is generally useful, `manage_detour` with `keep` turns it into a permanent optional side trip. Then `save_walkthrough`, so the file gets better for the next person. Saving writes the file; it never commits it.
