import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parseWalkthrough, serializeWalkthrough } from '../core/schema';
import { Session } from '../core/session';

const md = (text: string) => [{ type: 'markdown', text }];
const fresh = () => {
  const s = new Session();
  s.load(
    parseWalkthrough({
      title: 'Checkout',
      steps: [
        { id: 'a', title: 'A', blocks: md('a') },
        { id: 'b', title: 'B', blocks: md('b') },
        { id: 'c', title: 'C', blocks: md('c') },
      ],
    }),
    { origin: 'agent' },
  );
  return s;
};
const ids = (s: Session) => s.walkthrough!.steps.map((x) => x.id);

test('a question becomes an offered detour anchored where it was asked', async () => {
  const s = fresh();
  s.goto('b', 'user');
  const q = s.ask('Why is the cart validated twice?', { detour: true });
  const [ev] = (await s.events.wait(0)).filter((e) => e.type === 'user_question');
  assert.equal(ev.type === 'user_question' && ev.wantsDetour, true);

  s.goto('c', 'user'); // learner moves on while the agent researches
  const r = s.addDetour({
    title: 'Double validation',
    questionId: q.id,
    answer: 'Edge vs domain.',
    steps: [{ title: 'Edge check', blocks: md('x') }, { title: 'Domain check', blocks: md('y') }],
  });
  assert.equal(r.from, 'b', 'anchored at the step of the question');
  assert.equal(r.navigated, false);
  assert.deepEqual(ids(s), ['a', 'b', 'detour-1-1', 'detour-1-2', 'c']);
  assert.equal(s.currentStep!.id, 'c', 'the learner is not moved');
  assert.equal(s.questions[0].detourId, 'detour-1');
  assert.equal(s.questions[0].answer, 'Edge vs domain.');
  assert.equal(s.notices.at(-1)?.detourId, 'detour-1');

  // Main-path navigation skips the detour.
  s.goto('prev', 'user');
  assert.equal(s.currentStep!.id, 'b');
  s.goto('next', 'user');
  assert.equal(s.currentStep!.id, 'c');

  // Take it: walk through, then return to where we were (c), not to b.
  s.takeDetour('detour-1', 'user');
  assert.equal(s.currentStep!.id, 'detour-1-1');
  assert.equal(s.returnStepId, 'c');
  assert.equal(s.notices.length, 0, 'offer cleared once taken');
  s.goto('next', 'user');
  assert.equal(s.currentStep!.id, 'detour-1-2');
  s.goto('next', 'user');
  assert.equal(s.currentStep!.id, 'c');
  assert.equal(s.returnStepId, undefined);
});

test('prev out of a detour and explicit return go back too', () => {
  const s = fresh();
  s.addDetour({ title: 'T', steps: [{ title: 'x', blocks: md('x') }], afterStep: 'a' });
  s.goto('b', 'user');
  s.goto('detour-1-1', 'user'); // e.g. clicking its pip
  assert.equal(s.returnStepId, 'b');
  s.goto('prev', 'user');
  assert.equal(s.currentStep!.id, 'b');
  s.takeDetour('detour-1', 'user');
  s.returnFromDetour('user');
  assert.equal(s.currentStep!.id, 'b');
});

test('detours stack after their anchor; anchoring inside a detour uses its main step', () => {
  const s = fresh();
  s.addDetour({ title: 'One', steps: [{ title: '1', blocks: md('1') }], afterStep: 'a' });
  s.addDetour({ title: 'Two', steps: [{ id: 'mine', title: '2', blocks: md('2') }], afterStep: 'detour-1-1' });
  assert.deepEqual(ids(s), ['a', 'detour-1-1', 'mine', 'b', 'c']);
  assert.equal(s.walkthrough!.steps[2].detour?.from, 'a');
  assert.deepEqual(s.detours().map((d) => d.id), ['detour-1', 'detour-2']);
});

test('navigate now takes the learner there; present is a one-step detour', () => {
  const s = fresh();
  s.addDetour({ title: 'Now', steps: [{ title: 'n', blocks: md('n') }], navigate: 'now' });
  assert.equal(s.currentStep!.detour?.title, 'Now');
  assert.equal(s.returnStepId, 'a');
  s.goto('next', 'user');
  assert.equal(s.currentStep!.id, 'a');
  const live = s.present(md('look'), 'Look here');
  assert.equal(s.currentStep!.id, live.id);
  s.goto('next', 'user');
  assert.equal(s.currentStep!.id, 'a');
});

test('agent-made detours are dropped on save unless kept', () => {
  const s = fresh();
  s.addDetour({ title: 'Temp', steps: [{ title: 't', blocks: md('t') }] });
  s.addDetour({ title: 'Kept', steps: [{ title: 'k', blocks: md('k') }], afterStep: 'b' });
  s.keepDetour('detour-2');
  const saved = serializeWalkthrough(s.walkthrough!);
  assert.deepEqual(saved.steps.map((x) => x.title), ['A', 'B', 'k', 'C']);
  assert.deepEqual(saved.steps[2].detour, { id: 'detour-2', title: 'Kept', from: 'b', question: undefined });

  // A future learner loading the saved file gets it as an optional side trip.
  const next = new Session();
  next.load(parseWalkthrough(JSON.parse(JSON.stringify(saved))), { origin: 'user' });
  next.goto('next', 'user');
  next.goto('next', 'user');
  assert.equal(next.currentStep!.id, 'c', 'skipped on the main path');
  assert.deepEqual(next.detours().map((d) => [d.title, d.kept]), [['Kept', true]]);
});

test('dropping the detour you are in returns you first', () => {
  const s = fresh();
  s.goto('b', 'user');
  s.addDetour({ title: 'X', steps: [{ title: 'x', blocks: md('x') }], navigate: 'now' });
  s.dropDetour('detour-1');
  assert.equal(s.currentStep!.id, 'b');
  assert.deepEqual(ids(s), ['a', 'b', 'c']);
});

test('replacing the current step keeps detour membership and notifies', () => {
  const s = fresh();
  s.addDetour({ title: 'X', steps: [{ title: 'x', blocks: md('x') }], navigate: 'now' });
  s.upsertStep({ id: 'detour-1-1', title: 'x, clearer', blocks: md('better') });
  assert.equal(s.currentStep!.detour?.id, 'detour-1');
  assert.equal(s.notices.at(-1)?.kind, 'updated');
  // after_current from inside a detour lands after the detour, on the main path.
  s.upsertStep({ id: 'bridge', title: 'Bridge', blocks: md('b') }, 'after_current');
  assert.deepEqual(ids(s), ['a', 'detour-1-1', 'bridge', 'b', 'c']);
});

test('finishing ignores detours after the last main step', async () => {
  const s = fresh();
  s.goto('c', 'user');
  s.addDetour({ title: 'Z', steps: [{ title: 'z', blocks: md('z') }] });
  await s.events.wait(0);
  s.goto('next', 'user');
  assert.equal(s.currentStep!.id, 'c');
  const evs = await s.events.wait(0);
  assert.deepEqual(evs.map((e) => e.type), ['walkthrough_finished']);
});
