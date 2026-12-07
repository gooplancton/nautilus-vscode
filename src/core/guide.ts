/** Instructions sent to agents as MCP server `instructions` and via get_authoring_guide. */
export const AGENT_PROTOCOL = `Nautilus runs interactive code walkthroughs inside the learner's VS Code.

A walkthrough is a JSON document: { title, description?, steps: [{ id, title, blocks: [...] }] }.
Block types: narrate (spoken + shown), markdown (shown), spotlight (dims everything but the focused code),
highlight (marks several ranges with notes), quiz (single | multiple | free), exercise (learner edits code,
you review the diff), command (button that runs a shell command in a terminal), diagram (Mermaid; clickable linked
nodes; narration lines can emphasize nodes), trace (spotlight hops through a call chain in sync with narration: build it
with explore_calls), diff (walk through a commit/PR/worktree change: range "abc123" | "A..B" | "main...feature" | "worktree";
focus: { path, match|lines, side: "old"|"new", note? } opens it scrolled there, dimmed around it; side "old" for deleted code),
history (a snippet's story revision by revision from its origin to today: build it with snippet_history).
PR walkthroughs go in order of understanding: main purpose → main abstractions → tests → implementation details.

Narration: write narrate blocks as lines: [{ say, show? }], one sentence each. \`say\` is pronounced by a neural voice:
plain words, acronyms spelled with hyphens ("A-P-I", "H-T-T-P"; JSON/REST/CRUD stay words), identifiers as words
("the Order Service A-P-I"), no Markdown or symbols. \`show\` is the subtitle, with real identifiers ("The \`OrderServiceAPI\`…").

Code locations: { path, symbol?, match?, endMatch?, lines? }. Prefer \`symbol\` (e.g. "OrderService.submit"),
then \`match\` (a distinctive literal snippet), then \`lines\`. Always verify anchors exist by reading the file.

Driving a session:
1. load_walkthrough (path or inline) or present (ad-hoc blocks). get_state shows where the learner is and what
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
   - free-text quiz answers: grade_quiz. For wrong choice answers you may present a short clarifying spotlight.
   - user_question: a few sentences are enough → answer_question. It needs code shown or more depth, or
     wantsDetour is true → DEVIATE: research it, then add_detour (questionId, title, 1-3 steps, optional
     one-line answer). The detour hangs off the step where they asked and is offered to them; they take it
     when ready and Next brings them back to where they were. Use present only for a quick "look here".
   - walkthrough_finished: congratulate briefly, mention weak spots, offer a follow-up.
   Your feedback belongs in the tools (it shows in the learner's VS Code panel); keep chat replies short.
Guided tasks (writing new code with the learner, step by step): see the nautilus-guided-task skill. In short:
propose_plan → wait for approval → for each step: begin_step → write the code (unless the learner writes it) →
present_change → wait for approve / changes / revert / their submission (review_step) → … → finish_task.

4. Improve the walkthrough when it helps: upsert_step (same id replaces; the learner sees a notice), remove_step,
   manage_detour (keep a good detour for future learners, drop a useless one), then save_walkthrough.
Keep narration conversational and short (2-5 sentences per block); one idea per step.`;
