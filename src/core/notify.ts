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
  | 'walkthrough_finished';

export type NotifyPolicy = Record<NotifyKind, NotifyMode>;

export const DEFAULT_POLICY: NotifyPolicy = {
  exercise_submitted: 'wake',
  quiz_free: 'wake',
  quiz_choice: 'context',
  user_question: 'wake',
  step_changed: 'off',
  walkthrough_loaded: 'context',
  walkthrough_finished: 'wake',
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
        `The learner submitted the exercise on ${where(ev.stepId)}, blockIndex ${ev.blockIndex}, attempt ${ev.attempt}.`,
        `Review the change against the prompt${ev.rubric ? ' and rubric' : ''} (read the files or run tests if useful), then call ${tool('grade_exercise')} with stepId "${ev.stepId}", blockIndex ${ev.blockIndex}, passed, and Markdown feedback. If it fails, nudge; don't hand over the solution.`,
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
          `The learner answered the free-text question on ${where(ev.stepId)}, blockIndex ${ev.blockIndex}.`,
          `Grade it with ${tool('grade_quiz')} (stepId "${ev.stepId}", blockIndex ${ev.blockIndex}, correct, feedback).`,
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
    case 'walkthrough_finished':
      body = `The learner finished the walkthrough "${ev.title}". Briefly congratulate them in chat, mention any weak spots you noticed, and offer a follow-up (a deeper walkthrough, an exercise, or extending this one with ${tool('upsert_step')}).`;
      description = 'Nautilus: walkthrough finished';
      break;
  }
  return { text: `${HEADER}\n\n${body}${resume ? `\n\n${FOOTER}` : ''}`, description, resume, kind };
}

function truncate(s: string, n: number): string {
  const one = s.replace(/\s+/g, ' ').trim();
  return one.length > n ? `${one.slice(0, n - 1)}…` : one;
}
