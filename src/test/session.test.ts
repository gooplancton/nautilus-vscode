import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWalkthrough, serializeWalkthrough, WalkthroughValidationError } from '../core/schema';
import { Session } from '../core/session';

export const sample = () =>
  parseWalkthrough({
    title: 'Sample',
    steps: [
      { id: 'intro', title: 'Intro', blocks: [{ type: 'narrate', text: 'Hello `world`' }] },
      {
        id: 'quiz',
        title: 'Quiz',
        blocks: [
          { type: 'quiz', question: 'Pick B', options: [{ text: 'A' }, { text: 'B', correct: true }] },
          { type: 'quiz', kind: 'free', question: 'Why?', answer: 'Because' },
        ],
      },
      { title: 'Exercise', blocks: [{ type: 'exercise', prompt: 'Do it', hints: ['h1', 'h2'], solution: 'sol' }] },
    ],
  });

test('normalises missing and duplicate step ids', () => {
  const wt = parseWalkthrough({
    title: 't',
    steps: [
      { id: 'a', title: '1', blocks: [] },
      { id: 'a', title: '2', blocks: [] },
      { title: '3', blocks: [] },
    ],
  });
  const ids = wt.steps.map((s) => s.id);
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[0], 'a');
});

test('validation errors are readable', () => {
  assert.throws(
    () => parseWalkthrough({ title: 't', steps: [{ title: 'x', blocks: [{ type: 'spotlight' }] }] }),
    (e: unknown) => e instanceof WalkthroughValidationError && /steps\[0\]\.blocks\[0\]\.at/.test((e as Error).message),
  );
  assert.throws(() => parseWalkthrough({ title: 't', steps: [{ title: 'x', blocks: [{ type: 'nope' }] }] }), WalkthroughValidationError);
});

test('navigation emits user events only for user actions', async () => {
  const s = new Session();
  s.load(sample(), { origin: 'agent' });
  s.goto('next', 'agent');
  assert.equal(s.events.pending, 0);
  s.goto('prev', 'user');
  const evs = await s.events.wait(0);
  assert.deepEqual(evs.map((e) => e.type), ['step_changed']);
  assert.throws(() => s.goto('missing', 'agent'), /No step with id/);
  s.goto('last', 'user');
  s.goto('next', 'user'); // past the end = finished
  assert.equal(s.index, 2);
  const evs2 = await s.events.wait(0);
  assert.deepEqual(evs2.map((e) => e.type), ['step_changed', 'walkthrough_finished']);
});

test('choice quizzes are graded locally; free text awaits the agent', async () => {
  const s = new Session();
  s.load(sample(), { origin: 'agent', startAt: 'quiz' });
  assert.equal(s.answerQuiz('quiz', 0, { selected: [0] }).correct, false);
  assert.equal(s.answerQuiz('quiz', 0, { selected: [1] }).correct, true);
  const free = s.answerQuiz('quiz', 1, { text: 'because reasons' });
  assert.equal(free.status, 'awaiting-grade');
  assert.equal(s.isStepComplete(s.currentStep!), false);
  s.gradeQuiz('quiz', 1, true, 'Nice');
  assert.equal(s.isStepComplete(s.currentStep!), true);
  const evs = await s.events.wait(0);
  const last = evs.at(-1)!;
  assert.equal(last.type, 'quiz_answered');
  assert.equal(last.type === 'quiz_answered' && last.needsGrading, true);
  assert.equal(last.type === 'quiz_answered' && last.referenceAnswer, 'Because');
  assert.throws(() => s.answerQuiz('quiz', 0 + 5, {}), /not a quiz/);
});

test('exercise flow: hints, submit, grade', () => {
  const s = new Session();
  const wt = sample();
  s.load(wt, { origin: 'agent', startAt: 2 });
  const id = wt.steps[2].id;
  s.revealHint(id, 0);
  s.revealHint(id, 0);
  s.revealHint(id, 0);
  assert.equal(s.exerciseProgress(id, 0).hintsShown, 2);
  s.submitExercise(id, 0, '--- diff');
  assert.equal(s.exerciseProgress(id, 0).status, 'submitted');
  s.gradeExercise(id, 0, false, 'try again');
  assert.equal(s.exerciseProgress(id, 0).status, 'failed');
  s.submitExercise(id, 0, '--- diff 2');
  s.gradeExercise(id, 0, true, 'great');
  assert.equal(s.exerciseProgress(id, 0).attempts, 2);
  assert.equal(s.isStepComplete(s.currentStep!), true);
});

test('upsert keeps the learner on their step; present adds ephemeral steps not saved', () => {
  const s = new Session();
  s.load(sample(), { origin: 'agent', startAt: 1 });
  const kinds: string[] = [];
  s.onChange((k) => kinds.push(k));

  s.upsertStep({ id: 'new', title: 'New', blocks: [] }, 'before_current');
  assert.equal(s.currentStep!.id, 'quiz');
  assert.equal(s.walkthrough!.steps[1].id, 'new');

  s.upsertStep({ id: 'quiz', title: 'Quiz v2', blocks: [] });
  assert.equal(s.currentStep!.title, 'Quiz v2');
  assert.deepEqual(kinds, ['render', 'activate']); // replacing current re-activates

  const live = s.present([{ type: 'markdown', text: 'hi' }], 'Answer');
  assert.equal(s.currentStep!.id, live.id);
  assert.equal(live.ephemeral, true);
  const saved = serializeWalkthrough(s.walkthrough!);
  assert.equal(saved.steps.some((x) => x.id === live.id), false);
  assert.equal(saved.steps.length, 4);

  s.removeStep(live.id);
  assert.equal(s.currentStep!.id, 'quiz');
});

test('present works with nothing loaded', () => {
  const s = new Session();
  s.present([{ type: 'narrate', text: 'hello' }]);
  assert.equal(s.walkthrough!.title, 'Live session');
  assert.equal(s.index, 0);
});

test('questions round-trip', async () => {
  const s = new Session();
  s.load(sample(), { origin: 'agent' });
  const q = s.ask('  what is this?  ');
  assert.equal(q.text, 'what is this?');
  s.answerQuestion(q.id, 'a thing');
  assert.equal(s.questions[0].answer, 'a thing');
  const [ev] = await s.events.wait(0);
  assert.equal(ev.type, 'user_question');
});

test('wait() blocks until an event arrives, and times out empty', async () => {
  const s = new Session();
  s.load(sample(), { origin: 'agent' });
  const listening: boolean[] = [];
  s.events.onListeningChange((l) => listening.push(l));
  const pending = s.events.wait(5000);
  assert.equal(s.events.agentListening, true);
  setTimeout(() => s.ask('hey'), 20);
  const evs = await pending;
  assert.equal(evs.length, 1);
  assert.deepEqual(listening, [true, false]);
  assert.deepEqual(await s.events.wait(10), []);
});
