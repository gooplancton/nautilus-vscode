/**
 * Turns learner events into messages for the agent's opencode session.
 * Pure and vscode-free so it is unit-testable.
 */
import { StampedEvent } from './events';

/**
 * wake    → delivered as a message that starts the agent (it must act now).
 * context → added to the session's inbox without starting the agent; it reads
 *           it the next time it runs (cheap awareness of learner progress).
 * off     → not sent.
 */
export type NotifyMode = 'wake' | 'context' | 'off';

export type NotifyKind =
  | 'exercise_submitted'
  | 'quiz_free'
  | 'quiz_choice'
  | 'user_question'
  | 'step_changed'
  | 'walkthrough_loaded'
  | 'walkthrough_finished'
  /** Replays: the learner's review comments, sent together. */
  | 'replay_review'
  /** Guided tasks: plan approval, decisions, step reviews, reverts, learner submissions. */
  | 'task';

export type NotifyPolicy = Record<NotifyKind, NotifyMode>;

export const DEFAULT_POLICY: NotifyPolicy = {
  exercise_submitted: 'wake',
  quiz_free: 'wake',
  quiz_choice: 'context',
  user_question: 'wake',
  step_changed: 'off',
  walkthrough_loaded: 'context',
  walkthrough_finished: 'wake',
  replay_review: 'wake',
  task: 'wake',
};

export interface AgentMessage {
  /** Full text the model reads. */
  text: string;
  /** Short label shown in the opencode transcript instead of the full text. */
  description: string;
  /** false = inbox only, don't start the agent. */
  resume: boolean;
  kind: NotifyKind;
}

export function kindOf(ev: StampedEvent): NotifyKind {
  switch (ev.type) {
    case 'quiz_answered':
      return ev.needsGrading ? 'quiz_free' : 'quiz_choice';
    case 'plan_approved':
    case 'plan_changes_requested':
    case 'decision_made':
    case 'change_approved':
    case 'changes_requested':
    case 'step_reverted':
    case 'your_change_submitted':
      return 'task';
    case 'replay_reviewed':
      return 'replay_review';
    default:
      return ev.type;
  }
}

/** Tool names as opencode exposes client-MCP tools: `<server>_<tool>`. */
export const tool = (name: string) => `nautilus_${name}`;

const HEADER = '[Nautilus] Automated message from the learner\'s VS Code walkthrough (they did not type this in chat).';
const FOOTER =
  'Respond through the nautilus tools so it shows up in their VS Code panel; keep any chat reply to a short line.';

export function formatEvent(
  ev: StampedEvent,
  policy: NotifyPolicy,
  stepTitle: (stepId: string | undefined) => string | undefined,
): AgentMessage | undefined {
  const kind = kindOf(ev);
  const mode = policy[kind];
  if (mode === 'off') {
    return undefined;
  }
  const where = (id: string | undefined) => {
    const t = stepTitle(id);
    return t ? `step "${t}" (stepId: ${id})` : `stepId: ${id}`;
  };
  let body: string;
  let description: string;
  let resume = mode === 'wake';

  switch (ev.type) {
    case 'exercise_submitted': {
      if (!ev.needsGrading) {
        // Self-graded: informational only.
        resume = false;
        body = `The learner marked the self-graded exercise on ${where(ev.stepId)} as done.`;
        description = 'Nautilus: exercise done';
        break;
      }
      body = [
        `The learner submitted the exercise on ${where(ev.stepId)}, command ${ev.command}, attempt ${ev.attempt}.`,
        `Review the change against the prompt${ev.rubric ? ' and rubric' : ''} (read the files or run tests if useful), then call ${tool('grade_exercise')} with stepId "${ev.stepId}", command ${ev.command}, passed, and Markdown feedback. If it fails, nudge; don't hand over the solution.`,
        '',
        `Prompt:\n${ev.prompt}`,
        ev.rubric ? `\nRubric (hidden from the learner):\n${ev.rubric}` : '',
        ev.note ? `\nLearner's note: ${ev.note}` : '',
        ev.files?.length ? `\nExpected files: ${ev.files.join(', ')}` : '',
        `\nDiff:\n\`\`\`diff\n${ev.diff}\n\`\`\``,
      ]
        .filter(Boolean)
        .join('\n');
      description = `Nautilus: exercise submitted (attempt ${ev.attempt})`;
      break;
    }
    case 'quiz_answered': {
      if (ev.needsGrading) {
        body = [
          `The learner answered the free-text question on ${where(ev.stepId)}, command ${ev.command}.`,
          `Grade it with ${tool('grade_quiz')} (stepId "${ev.stepId}", command ${ev.command}, correct, feedback).`,
          '',
          `Question: ${ev.question}`,
          ev.referenceAnswer ? `Reference answer: ${ev.referenceAnswer}` : '',
          `Learner's answer: ${ev.text}`,
        ]
          .filter((l) => l !== '')
          .join('\n');
        description = 'Nautilus: answer to grade';
      } else {
        body = [
          `The learner answered the quiz on ${where(ev.stepId)}: ${ev.correct ? 'correct' : 'INCORRECT'}.`,
          `Question: ${ev.question}`,
          `Selected: ${(ev.selected ?? []).join(' | ') || '(nothing)'}`,
          ev.correct || mode !== 'wake'
            ? ''
            : `If it helps, clear up the misconception with ${tool('present')} (a spotlight + narration).`,
        ]
          .filter(Boolean)
          .join('\n');
        description = `Nautilus: quiz ${ev.correct ? 'correct' : 'incorrect'}`;
      }
      break;
    }
    case 'user_question': {
      const asksDetour = ev.wantsDetour
        ? `The learner asked for this as a DETOUR: research it, then call ${tool('add_detour')} with questionId "${ev.questionId}", a title, and 1-3 steps (spotlight the relevant code + narration; a quick quiz if useful), plus a one-line \`answer\`. It is offered to them and returns them to where they were.`
        : `If a few sentences are enough, reply with ${tool('answer_question')} (questionId "${ev.questionId}"). If it needs code shown or more depth, deviate instead: build a detour with ${tool('add_detour')} (questionId "${ev.questionId}", title, 1-3 steps, optional one-line answer). It is offered to the learner and returns them to where they were.`;
      body = [
        `The learner asked a question while on ${where(ev.stepId)}${ev.inDetour ? ` (inside the detour "${ev.inDetour}")` : ''} (questionId: ${ev.questionId}):`,
        '',
        `> ${ev.text.replace(/\n/g, '\n> ')}`,
        '',
        asksDetour,
        `${tool('get_state')} shows what they have open or selected.`,
      ].join('\n');
      description = `Nautilus: ${ev.wantsDetour ? 'detour request' : 'question'}: ${truncate(ev.text, 60)}`;
      break;
    }
    case 'step_changed':
      body = `The learner moved to ${ev.detour ? `the detour "${ev.detour}", ` : ''}step "${ev.title}" (stepId: ${ev.stepId}).`;
      description = `Nautilus: now on "${truncate(ev.title, 40)}"`;
      break;
    case 'walkthrough_loaded':
      body = `The learner opened the walkthrough "${ev.title}"${ev.path ? ` (${ev.path})` : ''} in VS Code and linked it to this session.`;
      description = `Nautilus: opened "${truncate(ev.title, 40)}"`;
      break;
    case 'replay_reviewed': {
      const list = ev.comments.map((c, i) => {
        const where = c.path ? `${c.path}${c.lines ? `:${c.lines[0]}-${c.lines[1]}` : ''}` : 'general';
        const code = c.code ? `\n\`\`\`\n${c.code}\n\`\`\`` : '';
        return `${i + 1}. ${where} (step "${c.step}")${code}\n> ${quote(c.text)}`;
      });
      body = [
        `The user reviewed the replay "${ev.title}" and sent ${count(ev.comments.length, 'comment')}.`,
        ...list,
        ev.note ? `Overall note:\n> ${quote(ev.note)}` : '',
        `Paths and line numbers refer to the replayed version (commit ${ev.version}), which is frozen; the files on disk may have moved on. Go through every comment: change the code where they ask for a change, and answer in chat where they ask a question or you disagree (say why). Touch nothing they didn't ask about.${ev.reasons === 'inferred' ? " You didn't write this code: if it isn't what is checked out now, ask before editing." : ''}`,
        `Then summarise what you did per comment in chat. If the fixes are worth watching, offer a short replay of just them: ${tool('prepare_replay')} with diff "${ev.version}..worktree".`,
      ]
        .filter(Boolean)
        .join('\n\n');
      description = `Nautilus: replay review, ${count(ev.comments.length, 'comment')}`;
      return { text: `${HEADER}\n\n${body}`, description, resume, kind };
    }
    case 'walkthrough_finished':
      if (ev.replay) {
        body = `The user finished watching the replay "${ev.title}"${ev.replay.commentsSent ? ` (they sent ${count(ev.replay.commentsSent, 'review comment')})` : ' and sent no review comments'}. Finishing is not an approval to commit or merge. Acknowledge it in one short line and wait for them.`;
        description = 'Nautilus: replay finished';
        break;
      }
      body = `The learner finished the walkthrough "${ev.title}". Briefly congratulate them in chat, mention any weak spots you noticed, and offer a follow-up (a deeper walkthrough, an exercise, or extending this one with ${tool('upsert_step')}).`;
      description = 'Nautilus: walkthrough finished';
      break;

    // ---------------------------------------------------------- guided tasks
    case 'plan_approved': {
      const first = ev.steps[0];
      body = [
        'The learner APPROVED the plan.',
        ev.decisions.length ? `Decisions:\n${ev.decisions.map((d) => `- ${d.id}: ${d.question.replace(/\s+/g, ' ')} → **${d.choice}**${d.comment ? ` (${d.comment})` : ''}`).join('\n')}` : '',
        `Who writes each step (the learner may have changed this):\n${ev.steps.map((st) => `- ${st.id} "${st.title}": ${authorLabel(st.author)}`).join('\n')}`,
        ev.comment ? `Learner's note: ${ev.comment}` : '',
        first ? `Start with ${tool('begin_step')} for "${first.id}". ${STEP_PROTOCOL}` : '',
        'Follow the nautilus-guided-task skill (Part B). If you cannot edit files (a read-only planning agent), tell the user in one line to switch to the build agent and say "continue the guided task", then stop.',
      ]
        .filter(Boolean)
        .join('\n\n');
      description = 'Nautilus: plan approved';
      break;
    }
    case 'plan_changes_requested':
      body = `The learner wants changes to the plan:\n\n> ${quote(ev.comment)}\n\nRevise it and call ${tool('propose_plan')} again with the full updated plan (steps already started or done are kept). Do not start writing code.`;
      description = `Nautilus: plan changes: ${truncate(ev.comment, 50)}`;
      break;
    case 'decision_made':
      body = `The learner decided "${ev.question.replace(/\s+/g, ' ')}" (decision ${ev.decisionId} on ${where(ev.stepId)}): **${ev.choice}**${ev.comment ? `\nTheir note: ${ev.comment}` : ''}\n\nContinue accordingly.`;
      description = `Nautilus: decided ${truncate(ev.choice, 40)}`;
      break;
    case 'change_approved':
      body = ev.next
        ? `The learner approved step "${ev.title}" (${ev.stepId}). Next is "${ev.next.title}" (${ev.next.id}, ${authorLabel(ev.next.author)}): call ${tool('begin_step')} for it. ${STEP_PROTOCOL}`
        : `The learner approved step "${ev.title}" (${ev.stepId}). All steps are done: run the relevant tests, then call ${tool('finish_task')} with a short narrated summary and a PR description.`;
      description = `Nautilus: approved "${truncate(ev.title, 40)}"`;
      break;
    case 'changes_requested':
      body = `The learner requested changes to step "${ev.title}" (${ev.stepId}):\n\n> ${quote(ev.comment)}\n\nFiles in the step: ${ev.files.join(', ') || '(none)'}. Revise the code, then call ${tool('present_change')} for "${ev.stepId}" again, explaining what you changed. Don't touch other steps.`;
      description = `Nautilus: changes requested: ${truncate(ev.comment, 50)}`;
      break;
    case 'step_reverted':
      body = `The learner REVERTED step "${ev.title}" (${ev.stepId}): its files are back to how they were before the step (${ev.files.join(', ') || 'no files changed'}).${ev.comment ? `\n\nTheir reason:\n> ${quote(ev.comment)}` : ''}\n\nThe step is planned again. Re-think the approach (ask in chat if unclear), then ${tool('begin_step')} for "${ev.stepId}" when ready.`;
      description = `Nautilus: reverted "${truncate(ev.title, 40)}"`;
      break;
    case 'your_change_submitted':
      body = [
        `The learner submitted their ${ev.author === 'pair' ? 'part of the paired' : ''} step "${ev.title}" (${ev.stepId}) for your review.`,
        ev.note ? `Their note: ${ev.note}` : '',
        `Review it (read the files, run relevant tests if cheap), then call ${tool('review_step')} with stepId "${ev.stepId}", approved, and Markdown feedback. If it needs work, point at the problem and nudge; don't rewrite it for them.`,
        `Diff (since the step started):\n\`\`\`diff\n${ev.patch}\n\`\`\``,
      ]
        .filter(Boolean)
        .join('\n\n');
      description = `Nautilus: review my step "${truncate(ev.title, 40)}"`;
      break;
  }
  return { text: `${HEADER}\n\n${body}${resume ? `\n\n${FOOTER}` : ''}`, description, resume, kind };
}

/** How each step is written, as told to the agent. */
function authorLabel(author: string): string {
  return author === 'you'
    ? 'the learner writes it, you review'
    : author === 'pair'
      ? 'you write a skeleton with TODOs, the learner completes it, you review'
      : 'you write it, the learner reviews';
}

const STEP_PROTOCOL = `One step at a time: ${tool('begin_step')} (optionally with a spotlight on where the code goes and short narration) → write the code (or, for learner-written steps, wait) → ${tool('present_change')} with narration explaining the change → then STOP and wait for the learner's approval message before touching the next step.`;

function quote(s: string): string {
  return s.trim().replace(/\n/g, '\n> ');
}

function count(n: number, word: string): string {
  return `${n} ${word}${n === 1 ? '' : 's'}`;
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
