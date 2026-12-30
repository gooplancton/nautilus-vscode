---
name: nautilus-replay
description: Replay a finished code change in the user's VS Code (Nautilus) as a narrated live-coding session — the code is typed block by block while a voice explains what each block is for, how it fits the design, and which alternatives were rejected; the user comments along the way. Use after implementing something when the user wants to review, watch or understand what was built, or asks for a "replay", "slow-motion", "livestream", "show me how you built it", or to be walked through a diff, commit, branch or PR as it is written.
---

# Nautilus replays

Reviewing a finished diff all at once is hard: everything arrives together, in file order, without the reasons. A replay shows the same change **as if it were being written**, one block at a time, with you talking through it like a developer on a livestream.

You never retype code. You name a block of the finished code with `write`; Nautilus takes those lines from the real diff, removes the old lines they replace, and types them in a read-only copy. The user's files are not touched.

Requirements: the `nautilus` tools are available and the workspace is a git repository. If the tools are missing, say so and stop.

This is for changes that are **done**. To build something together, approving each step before the next is written, use nautilus-guided-task. To teach code that already exists, use nautilus-walkthrough; its rules for narration, highlights and pauses apply here too, so read it if it is available.

## Workflow

1. **Freeze the change.** Call `prepare_replay` with `diff`: `"worktree"` (uncommitted work, the default), `"main...worktree"` (everything on this branch, committed or not), a commit, `"A..B"`, or `"main...feature"`. If you just implemented something, pick the range that holds exactly that work. If the uncommitted changes include work that isn't part of it, tell the user. It returns `replay` (`from`, `to`, `label`), the commits and each file's patch. The frozen version doesn't follow later edits.
2. **Decide what you can honestly say about reasons.**
   - `"reasons": "author"`: you wrote this code in this session. Give the real reasons, including the alternatives you rejected and the wrong turns that shaped the result.
   - `"reasons": "inferred"`: you didn't, or you no longer have the context. Read the code, commit messages and PR description. Say "this looks like…" or "the commit message says…", and never "I chose". Don't invent alternatives nobody recorded. The panel tells the user the reasons are inferred.
3. **Plan the order** (below), then write the JSON to `walkthroughs/<slug>-replay.walkthrough.json`. Never commit it.
4. **Load it** with `load_walkthrough`. A replay with a block or anchor that doesn't fit the change is refused with a list of problems: fix them and load again. `notShown` lists changes that no `write` covers: add them, or mention in a `say` why they don't deserve time. The user sees that list at the end.
5. **Stay available** for questions and the review (below).

## The order: how you'd build it if you knew the answer

Not the order you really worked in, and not file order. Each block should only need what is already on screen:

1. **Opening** (no code yet): the problem, the design in two or three sentences, and what is coming. Open the old code if the problem is visible there. A small `diagram` helps when several modules are involved.
2. **The core idea**: the type, function or data shape everything else hangs on.
3. **What uses it**, outward: callers, wiring, configuration.
4. **Edge cases and error handling**, once the happy path stands.
5. **Tests**: what each group proves. If a test explains the behaviour best, show it early instead.
6. **Closing**: the leftovers (imports, renames, lockfiles), what to look at critically, and anything you're unsure about.

One step per idea, 4–10 steps, 1–4 blocks each. Use `part` for longer ones. For a very large change, replay the parts that carry the design and say what you leave out.

## Format

```json
{
  "version": 2,
  "title": "Upload retries",
  "replay": { "from": "…", "to": "…", "label": "uncommitted changes", "reasons": "author" },
  "steps": [
    { "id": "problem", "title": "One retry isn't enough", "do": [
      { "open": { "path": "src/upload.ts" } },
      { "highlight": { "match": "await sleep(1000)", "color": "removed" } },
      { "say": "Today an upload is retried once, after a fixed second. On a flaky network that isn't enough." },
      { "say": "The plan is a loop with a growing wait. First the wait, then the loop." },
      { "pause": "Start building ›" }
    ] },
    { "id": "backoff", "title": "How long to wait", "do": [
      { "write": { "path": "src/backoff.ts", "match": "export function backoff", "endMatch": "\n}" } },
      { "say": "This only answers one question: how long do we wait after a given attempt?" },
      { "say": "It's a function of its own so that we can test it without waiting." },
      { "highlight": { "match": "2 ** attempt" } },
      { "say": "I first had a table of delays here. Doubling gives the same numbers, with nothing to maintain." },
      { "pause": "Now the loop ›" }
    ] },
    { "id": "loop", "title": "The retry loop", "do": [
      { "write": { "path": "src/upload.ts", "match": "export async function upload", "endMatch": "\n}" } },
      { "say": "Back in the upload file, the single retry becomes a loop.", "show": "Back in `upload.ts`, the single retry becomes a loop." },
      { "say": "When the attempts run out, the original error goes to the caller, so nothing is hidden.", "at": { "match": "throw e" } },
      { "write": { "path": "src/upload.ts" } },
      { "say": "What's left here is the import and the limit." }
    ] }
  ]
}
```

### `write`

`{ "write": { "path", "match"?, "endMatch"?, "lines"?, "side"?, "note"? } }`

- `match`/`endMatch` are copied verbatim from the **finished** file; `lines` are its line numbers. `match` alone covers only the lines it is on. Symbols aren't supported.
- Only changed lines in the range are typed; unchanged ones are already there. Name a whole function even if half of it changed.
- Without an anchor, it writes **everything left in the file**. Use it for small new files, for deleted files (it empties them), and to finish a file with its imports and stray lines.
- `"side": "old"` with an anchor in the old file only removes code. Use it when a deletion deserves its own moment. Otherwise, old code goes when the code replacing it is written.
- Blocks can come in any order, also within a file. Each line is written once.
- Afterwards the block stays lit until the next `highlight`, `write` or `open`.

### Timing

**The `say`s after a `write` are spoken while it is being typed.** Anything else (`highlight`, `pause`, another `write`, the end of the step) waits for the typing to finish. So: `write`, then what the block is *for*; then `highlight` details, now that they're on screen.

Typing runs at about 140 characters a second and never takes more than 12 seconds. A sentence takes about four. Up to 25 lines per block feels live; split longer ones where you'd naturally stop to talk.

### Other commands

All walkthrough commands work. In a replay, `open`, `highlight`, `spotlight`, `scroll` and `at` show a changed file **as it is at that moment**: code that isn't written yet can't be highlighted. To discuss old code, do it before it is replaced. Files outside the change open normally. To show a finished file early, `open` it with `"commit": "<to>"`.

## Narration: a livestream, not a changelog

- **Say what the block is for before how it works**: "We need something that remembers which uploads are in flight", not "Here I declare a map".
- **Tie it to the design** you announced: "This is the piece that keeps the handlers thin."
- **Mention the road not taken when it explains the code**: "I tried recursion first; the attempt count got lost in the stack traces." One or two sentences, at the block it concerns, only if true. Skip typos and dead ends that taught nothing.
- **Point out what deserves suspicion**: assumptions, shortcuts, untested paths, places where you weren't sure. The user is reviewing; make that easy, don't sell.
- **Don't read code aloud.** They can see it being typed.
- **Bridge between blocks**: say where you're going when you change files.
- `say` is one or two sentences for the voice: plain words, acronyms as `A-P-I`, identifiers as words, no symbols. `show` is the subtitle, with real identifiers in backticks.
- `pause` after each idea, with a label that says what comes next. Quizzes are rarely wanted here.

## While they watch, and after

In opencode, messages arrive in this session, starting with `[Nautilus]`. With other agents, loop on `wait_for_event` after loading.

- **A question** (`user_question`): `answer_question`, with `do` to point at code, or `add_detour` if it needs more.
- **The review** (`replay_reviewed`): every comment, sent together. Line numbers refer to the frozen version, so find the code by the quoted text. Go through all of them: make the changes they ask for in the real files, and answer in chat where they ask something or you disagree. Leave everything else alone. If you didn't write the code and it isn't what is checked out, ask before editing.
- After the fixes, summarise per comment, and offer a short replay of just the fixes: `prepare_replay` with `"<to>..worktree"`.
- **Finishing the replay is not approval** to commit, push or merge.
