import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWalkthrough, serializeWalkthrough, WalkthroughValidationError } from '../core/schema';
import { Session } from '../core/session';

export const sample = () =>
  parseWalkthrough({
    title: 'Sample',
    steps: [
      { id: 'intro', title: 'Intro', do: [{ say: 'Hello world', show: 'Hello `world`' }] },
      {
        id: 'quiz',
        title: 'Quiz',
        do: [
          { quiz: { question: 'Pick B', options: [{ text: 'A' }, { text: 'B', correct: true }] } },
          { quiz: { kind: 'free', question: 'Why?', answer: 'Because' } },
        ],
      },
      { title: 'Exercise', do: [{ exercise: { prompt: 'Do it', hints: ['h1', 'h2'], solution: 'sol' } }] },
    ],
  });

test('normalises missing and duplicate step ids', () => {
  const wt = parseWalkthrough({
    title: 't',
    steps: [
      { id: 'a', title: '1', do: [] },
      { id: 'a', title: '2', do: [] },
      { title: '3', do: [] },
    ],
  });
  const ids = wt.steps.map((s) => s.id);
  assert.equal(new Set(ids).size, 3);
  assert.equal(ids[0], 'a');
});

test('validation errors are readable', () => {
  assert.throws(
    () => parseWalkthrough({ title: 't', steps: [{ title: 'x', do: [{ open: { symbol: 'f' } }] }] }),
    (e: unknown) => e instanceof WalkthroughValidationError && /command 1 \(open\)/.test((e as Error).message),
  );
  assert.throws(() => parseWalkthrough({ title: 't', steps: [{ title: 'x', do: [{ nope: 1 }] }] }), WalkthroughValidationError);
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
  assert.equal(s.isStepComplete(s.currentStep!), false, 'not played to its end yet');
  s.markRevealed(s.currentStep!, 2, true);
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
  s.markRevealed(s.currentStep!, 1, true);
  assert.equal(s.isStepComplete(s.currentStep!), true);
});

test('upsert keeps the learner on their step; present is an aside in the discussion', () => {
  const s = new Session();
  s.load(sample(), { origin: 'agent', startAt: 1 });
  const kinds: string[] = [];
  s.onChange((k) => kinds.push(k));

  s.upsertStep({ id: 'new', title: 'New', do: [] }, 'before_current');
  assert.equal(s.currentStep!.id, 'quiz');
  assert.equal(s.walkthrough!.steps[1].id, 'new');

  s.upsertStep({ id: 'quiz', title: 'Quiz v2', do: [] });
  assert.equal(s.currentStep!.title, 'Quiz v2');
  assert.deepEqual(kinds, ['render', 'activate']); // replacing current re-activates

  const asides: string[] = [];
  s.onDiscussion((id) => asides.push(id));
  s.present('Look', [{ open: { path: 'a.ts', symbol: 'f' } }, { say: 'Here.' }]);
  assert.equal(s.currentStep!.id, 'quiz', 'no new step');
  assert.deepEqual(s.currentStep!.discussion?.map((d) => d.text), ['Look']);
  assert.deepEqual(asides, ['quiz'], 'entries with commands run as an aside');
  assert.throws(() => s.present('x', [{ pause: true }]), /isn't allowed here/);
  assert.throws(() => s.present(undefined, undefined), /Give `text`/);
  const saved = serializeWalkthrough(s.walkthrough!);
  assert.equal(saved.steps.length, 4);
  assert.equal(saved.steps.find((x) => x.id === 'quiz')?.discussion?.length, 1, 'discussions are saved');
});

test('present works with nothing loaded', () => {
  const s = new Session();
  s.present(undefined, [{ say: 'hello' }]);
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

test('reached: later steps are hidden; earlier ones stay revealed when going back', () => {
  const s = new Session();
  const wt = sample();
  s.load(wt, { origin: 'user' });
  assert.deepEqual(wt.steps.map((_, i) => s.isHidden(i)), [false, true, true]);
  assert.equal(s.revealedIn(wt.steps[0]), 0);
  s.markRevealed(wt.steps[0], 1, true);
  assert.deepEqual(s.reached, { step: 'intro', command: 1 });
  s.goto('next', 'user');
  assert.deepEqual(s.reached, { step: 'quiz', command: 0 });
  assert.equal(s.isHidden(1), false);
  assert.equal(s.revealedIn(wt.steps[0]), Infinity, 'steps before the reached one are fully revealed');
  s.markRevealed(wt.steps[1], 1, false);
  s.goto('prev', 'user');
  s.markRevealed(wt.steps[0], 0, false);
  assert.deepEqual(s.reached, { step: 'quiz', command: 1 }, 'going back never shrinks it');
  assert.deepEqual(serializeWalkthrough(s.walkthrough!).reached, { step: 'quiz', command: 1 }, 'saved with the walkthrough');
});
