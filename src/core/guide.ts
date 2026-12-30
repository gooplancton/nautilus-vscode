/** Instructions sent to agents as MCP server `instructions` and via get_authoring_guide. */
export const AGENT_PROTOCOL = `Nautilus runs interactive code walkthroughs inside the learner's VS Code.

A walkthrough is a JSON document: { version: 2, title, description?, steps: [{ id, title, part?, do: [...] }] }.
A step is a script: \`do\` is a list of commands played in order, each an object with one command key.
Scene: open ({ path + anchor } | { commit, path } | { diff: "abc123" | "A..B" | "main...feature" | "worktree", path? }; dim?, note?;
sets the current target that later commands default to; with an anchor, that range is the AREA: kept bright, the rest dimmed),
spotlight (anchor, side?: move the area within the target), highlight (anchor, side? "old"|"new" in a diff, color?
focus|added|removed|warning|info, note?, id? to keep it lit until clear: lights lines inside the area; the unnamed one moves with
the voice), clear (true | id), scroll (anchor). A match alone lights one line: add endMatch (or lines) to light a block.
Timed: say ({ say, show?, at?, nodes? }: ONE OR TWO sentences), wait (ms).
Interactive (each stops playback until the learner continues): pause (true | "Next button label ›"), quiz, exercise, decision.
Panel content: markdown, diagram (Mermaid; links make nodes clickable), run (a button that runs a shell command).
Shorthands: trace ({ hops: [{ at, say? }] }: build it with explore_calls), history ({ at, revisions?: [{ commit?, say? }] }:
build it with snippet_history).
Write it so the code moves with the voice: open the function (area), highlight lines X, say a sentence about X, highlight Y, say… Pause every 2-4 sentences
and before switching files. Playback continues by itself; pauses and interactive commands split a step into beats (Next/Back).
\`reached\` (how far the learner got; later steps are hidden) and each step's \`discussion\` are managed by Nautilus.
PR walkthroughs go in order of understanding: main purpose → main abstractions → tests → implementation details. For edited or
deleted code, open the diff and highlight the old code with side "old".

Say: \`say\` is pronounced by a neural voice: plain words, acronyms spelled with hyphens ("A-P-I", "H-T-T-P"; JSON/REST/CRUD stay
words), identifiers as words ("the Order Service A-P-I"), no Markdown or symbols. \`show\` is the subtitle, with real identifiers
("The \`OrderServiceAPI\`…").

Code locations: { path, symbol?, match?, endMatch?, lines? }. Prefer \`symbol\` (e.g. "OrderService.submit"),
then \`match\` (a distinctive literal snippet), then \`lines\`. Always verify anchors exist by reading the file.

Driving a session:
1. load_walkthrough (path or inline) or present (an aside: text and/or do). get_state shows where the learner is and what
   they have open.
2. Receive learner activity:
   - In opencode (tools named nautilus_*): loading or presenting links the walkthrough to YOUR session. The
     learner's submissions, answers and questions then arrive as messages starting with "[Nautilus]". Just
     handle each one when it arrives; there is no need to poll.
   - Other MCP clients: loop on wait_for_event while the learner is working through it.
3. React to:
   - exercise_submitted: read the diff (and the files if needed), check against prompt/rubric, run tests if
     useful, then grade_exercise with constructive Markdown feedback. On failure, nudge; don't give the
     solution away.
   - free-text quiz answers: grade_quiz. For wrong choice answers you may present a short clarifying aside.
   - user_question: a few sentences are enough → answer_question (it goes into the step's discussion; add do: [highlight,
     say, …] to point at code while answering). It needs code shown or more depth, or
     wantsDetour is true → DEVIATE: research it, then add_detour (questionId, title, 1-3 steps, optional
     one-line answer). The detour hangs off the step where they asked and is offered to them; they take it
     when ready and Next brings them back to where they were. Use present only for a quick unprompted "look here".
   - walkthrough_finished: congratulate briefly, mention weak spots, offer a follow-up.
   Your feedback belongs in the tools (it shows in the learner's VS Code panel); keep chat replies short.
Guided tasks (writing new code with the learner, step by step): see the nautilus-guided-task skill. In short:
settle the plan with the user in chat → propose_plan with agreed: true (and decided) → for each step: begin_step → write the code (unless the learner writes it) →
present_change → wait for approve / changes / revert / their submission (review_step) → … → finish_task.

Replays (watching a finished change being rebuilt, narrated like a live-coding session): see the nautilus-replay skill. In
short: prepare_replay freezes the change → a walkthrough with that \`replay\` (plus reasons: "author" if you wrote the code in
this session, else "inferred") whose steps use write ({ path, match?, endMatch?, lines?, side? "old" }: names a block of the
finished file; Nautilus types its changed lines from the real diff; without an anchor, all that is left in the file). The says
after a write are spoken while it is typed. Order the blocks by understanding. load_walkthrough refuses blocks that don't fit
and lists changes not shown. The user's comments arrive together as replay_reviewed: address each one in the real files.

4. Improve the walkthrough when it helps: upsert_step (same id replaces; the learner sees a notice), remove_step,
   manage_detour (keep a good detour for future learners, drop a useless one), then save_walkthrough.
Keep narration conversational: short says, one idea per step.`;
