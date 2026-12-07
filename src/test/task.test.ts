import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { test } from 'node:test';
import { StampedEvent } from '../core/events';
import { DEFAULT_POLICY, formatEvent } from '../core/notify';
import { kindOf, parseWalkthrough, serializeWalkthrough } from '../core/schema';
import { Session } from '../core/session';
import { McpHost, defineTools, invokeTool } from '../core/tools';
import { GitCheckpoints } from '../task/checkpoints';

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' } });

function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-task-'));
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'pay.ts'), 'export function capture() {\n  return charge();\n}\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-qm', 'init');
  const session = new Session();
  const cp = new GitCheckpoints(dir);
  const saved: string[] = [];
  const host: McpHost = {
    session,
    loadFromPath: async () => {
      throw new Error('n/a');
    },
    listWalkthroughs: async () => [],
    save: async (p) => p ?? 'x',
    editorContext: () => ({}),
    log: () => undefined,
    task: {
      checkpoint: (label) => cp.snapshot(`test/${label}`),
      diff: (from) => cp.diff(from),
      diffBetween: (from, to) => cp.diff(from, to),
      saveTask: async () => {
        saved.push(JSON.stringify(serializeWalkthrough(session.walkthrough!)));
        return 'walkthroughs/tasks/retry.walkthrough.json';
      },
    },
  };
  const tools = defineTools(host);
  const call = async (name: string, args: unknown, sessionID = 'ses_A') => {
    const r = await invokeTool(host, tools.find((t) => t.name === name)!, args, { sessionID });
    const text = r.content[0].text;
    if (r.isError) {
      throw new Error(text);
    }
    return JSON.parse(text);
  };
  const edit = (file: string, content: string) => fs.writeFileSync(path.join(dir, file), content);
  const events = async (): Promise<StampedEvent[]> => session.events.wait(0);
  return { dir, session, cp, call, edit, events, saved };
}

const PLAN = {
  title: 'Add retry to payment capture',
  brief: 'Retry transient failures when capturing payments.',
  acceptance: ['Transient errors are retried 3 times', 'Tests cover the retry'],
  do: [{ open: { path: 'pay.ts', match: 'charge(', note: 'wrapped in step 2' } }, { say: 'The charge call gets wrapped in step two.' }],
  steps: [
    { id: 'retry-policy', title: 'Retry policy', author: 'agent', summary: 'A small `withRetry` helper.', files: ['retry.ts'] },
    { id: 'use-it', title: 'Use it in capture', author: 'agent', summary: 'Wrap `charge()`.', files: ['pay.ts'] },
    { id: 'tests', title: 'Tests', author: 'pair', summary: 'Cover the retry.', files: ['pay.test.ts'] },
  ],
  decisions: [
    {
      id: 'backoff',
      question: 'Which backoff?',
      options: [{ label: 'Exponential', recommended: true, detail: 'Standard.' }, { label: 'Fixed 200 ms' }],
    },
  ],
};

test('guided task: plan → agent step with a revision → learner step → paired step with a revert → wrap-up', async () => {
  const { dir, session, cp, call, edit, events, saved } = setup();
  const s = session;

  // ---- plan
  const plan = await call('propose_plan', PLAN);
  assert.equal(plan.created, true);
  assert.deepEqual(plan.stepIds, ['retry-policy', 'use-it', 'tests']);
  assert.equal(s.currentStep!.id, 'plan');
  assert.equal(s.walkthrough!.task!.phase, 'planning');
  assert.deepEqual(s.currentStep!.do.map(kindOf), ['markdown', 'open', 'say', 'decision'], 'brief, then the script, then the decisions');
  await assert.rejects(call('begin_step', { stepId: 'retry-policy' }), /not been approved/);

  // Learner: flip an author, must answer the decision before approving.
  s.task.setAuthor('use-it', 'you');
  assert.throws(() => s.task.approvePlan('x'), /open decisions first: backoff/);
  s.task.answerDecision('plan', 'backoff', { choice: 'Exponential', comment: 'cap at 2s' });
  assert.deepEqual(await events(), [], 'plan decisions are bundled into the approval');
  s.task.approvePlan(await cp.snapshot('test/baseline'));
  const [approved] = await events();
  assert.equal(approved.type, 'plan_approved');
  assert.ok(approved.type === 'plan_approved' && approved.decisions[0].choice === 'Exponential');
  assert.deepEqual(approved.type === 'plan_approved' && approved.steps.map((x) => x.author), ['agent', 'you', 'pair']);
  const msg = formatEvent(approved, DEFAULT_POLICY, () => undefined)!;
  assert.equal(msg.resume, true);
  assert.match(msg.text, /nautilus_begin_step for "retry-policy"/);
  assert.match(msg.text, /cap at 2s/);
  assert.match(msg.text, /use-it "Use it in capture": the learner writes it/);

  // ---- step 1: agent writes, learner requests changes, agent revises, learner approves
  let r = await call('begin_step', { stepId: 'retry-policy', do: [{ say: 'First, a retry helper.' }] });
  assert.equal(r.status, 'agent_working');
  assert.equal(s.currentStep!.id, 'retry-policy');
  edit('retry.ts', 'export async function withRetry(fn) {\n  return fn();\n}\n');
  r = await call('present_change', { stepId: 'retry-policy', do: [{ say: 'It just calls the function, for now.' }] });
  assert.equal(r.status, 'awaiting_review');
  assert.deepEqual(r.files, ['added retry.ts (+3 -0)']);
  assert.deepEqual(s.walkthrough!.steps.find((x) => x.id === 'retry-policy')!.task!.change!.files[0].addedRanges, [[1, 3]]);
  await assert.rejects(call('begin_step', { stepId: 'use-it' }), /still in progress/);

  s.task.requestChanges('retry-policy', 'It never retries, and should back off exponentially.');
  const [cr] = await events();
  assert.equal(cr.type, 'changes_requested');
  assert.match(formatEvent(cr, DEFAULT_POLICY, () => undefined)!.text, /nautilus_present_change for "retry-policy"/);
  edit('retry.ts', 'export async function withRetry(fn, n = 3) {\n  for (let i = 0; ; i++) {\n    try { return await fn(); } catch (e) { if (i >= n) throw e; }\n  }\n}\n');
  r = await call('present_change', { stepId: 'retry-policy' });
  assert.equal(r.status, 'awaiting_review');
  s.task.approveStep('retry-policy');
  const [ok1] = await events();
  assert.ok(ok1.type === 'change_approved' && ok1.next?.id === 'use-it' && ok1.next.author === 'you');

  // ---- step 2: learner writes it; agent must not present; review → reject → resubmit → approve
  r = await call('begin_step', { stepId: 'use-it', do: [{ open: { path: 'pay.ts', symbol: 'capture' } }] });
  assert.equal(r.status, 'your_turn');
  assert.match(r.next, /Do not edit the code/);
  await assert.rejects(call('present_change', { stepId: 'use-it' }), /call begin_step first|your_turn/);
  edit('pay.ts', 'import { withRetry } from "./retry";\nexport function capture() {\n  return withRetry(charge);\n}\n');
  const step2 = s.walkthrough!.steps.find((x) => x.id === 'use-it')!;
  let d = await cp.diff(step2.task!.checkpoint!);
  s.task.submitYourChange('use-it', { from: step2.task!.checkpoint!, files: d.files }, d.patch, 'like this?');
  const [sub] = await events();
  assert.ok(sub.type === 'your_change_submitted' && sub.patch.includes('withRetry(charge)'));
  assert.match(formatEvent(sub, DEFAULT_POLICY, () => undefined)!.text, /nautilus_review_step/);
  await call('review_step', { stepId: 'use-it', approved: false, feedback: '`capture` must `await` it.' });
  assert.equal(s.task.status('use-it'), 'your_turn');
  edit('pay.ts', 'import { withRetry } from "./retry";\nexport async function capture() {\n  return await withRetry(charge);\n}\n');
  d = await cp.diff(step2.task!.checkpoint!);
  s.task.submitYourChange('use-it', { from: step2.task!.checkpoint!, files: d.files }, d.patch);
  r = await call('review_step', { stepId: 'use-it', approved: true, feedback: 'Nice.' });
  assert.equal(r.status, 'done');
  assert.match(r.next, /begin_step for "tests"/);
  assert.deepEqual(step2.task!.thread!.map((t) => t.from), ['you', 'agent', 'agent']);
  // The approved step records its exact change (later steps won't leak into it).
  assert.ok(step2.task!.change!.to);
  assert.deepEqual(step2.task!.change!.files.map((f) => f.path), ['pay.ts']);
  await events();

  // ---- step 3: pair; learner reverts the skeleton, agent redoes it, learner completes it
  await call('begin_step', { stepId: 'tests' });
  edit('pay.test.ts', 'test("retries", () => {\n  // TODO: make charge fail twice\n});\n');
  r = await call('present_change', { stepId: 'tests' });
  assert.equal(r.status, 'your_turn', 'pair: the skeleton goes to the learner');
  const step3 = s.walkthrough!.steps.find((x) => x.id === 'tests')!;
  const files = await cp.restore(step3.task!.checkpoint!);
  assert.deepEqual(files, ['pay.test.ts']);
  assert.equal(fs.existsSync(path.join(dir, 'pay.test.ts')), false);
  assert.ok(fs.existsSync(path.join(dir, 'retry.ts')), 'earlier steps untouched by the revert');
  s.task.reverted('tests', files, 'Use node:test, not jest globals.');
  const [rev] = await events();
  assert.ok(rev.type === 'step_reverted' && rev.comment?.includes('node:test'));
  assert.equal(s.task.status('tests'), 'planned');
  await call('begin_step', { stepId: 'tests' });
  edit('pay.test.ts', 'import { test } from "node:test";\ntest("retries", () => {\n  // TODO: make charge fail twice\n});\n');
  await call('present_change', { stepId: 'tests' });
  edit('pay.test.ts', 'import { test } from "node:test";\ntest("retries", () => {\n  let n = 0;\n});\n');
  d = await cp.diff(step3.task!.checkpoint!);
  s.task.submitYourChange('tests', { from: step3.task!.checkpoint!, files: d.files }, d.patch);
  await call('review_step', { stepId: 'tests', approved: true, feedback: 'Good.' });

  // ---- wrap-up
  r = await call('finish_task', { do: [{ say: 'We added a retry helper and used it in capture.' }], prDescription: '## Retry payment capture\n…' });
  assert.deepEqual(r.files.sort(), ['pay.test.ts', 'pay.ts', 'retry.ts']);
  assert.equal(s.currentStep!.id, 'wrap-up');
  assert.equal(s.walkthrough!.task!.phase, 'done');

  // Persisted state round-trips through the file format.
  const last = parseWalkthrough(JSON.parse(saved.at(-1)!));
  assert.deepEqual(last.steps.map((x) => [x.id, x.task?.status]), [
    ['plan', undefined],
    ['retry-policy', 'done'],
    ['use-it', 'done'],
    ['tests', 'done'],
    ['wrap-up', undefined],
  ]);
  assert.equal(last.task!.decisions!.backoff.choice, 'Exponential');
});

test('revising the plan keeps started steps and returns to planning', async () => {
  const { session: s, cp, call, edit, events } = setup();
  await call('propose_plan', { ...PLAN, decisions: [] });
  s.task.approvePlan(await cp.snapshot('test/b'));
  await call('begin_step', { stepId: 'retry-policy' });
  edit('retry.ts', 'x\n');
  await call('present_change', { stepId: 'retry-policy' });
  s.task.requestPlanChanges('Skip the tests step; add logging instead.');
  const evs = await events();
  assert.equal(evs.at(-1)!.type, 'plan_changes_requested');
  const r = await call('propose_plan', {
    ...PLAN,
    decisions: [],
    steps: [PLAN.steps[0], PLAN.steps[1], { id: 'logging', title: 'Log retries', summary: 'Log each retry.' }],
  });
  assert.equal(r.created, false);
  assert.deepEqual(s.walkthrough!.steps.map((x) => x.id), ['plan', 'retry-policy', 'use-it', 'logging']);
  assert.equal(s.task.status('retry-policy'), 'awaiting_review', 'started step kept as is');
  assert.equal(s.walkthrough!.task!.phase, 'planning');
});

test('a decision outside the plan is sent to the agent right away', async () => {
  const { session: s, cp, call, events } = setup();
  await call('propose_plan', { ...PLAN, decisions: [] });
  s.task.approvePlan(await cp.snapshot('test/b'));
  await events();
  await call('begin_step', {
    stepId: 'retry-policy',
    do: [{ decision: { id: 'name', question: 'Name it?', options: [{ label: 'withRetry' }, { label: 'retrying' }] } }],
  });
  s.task.answerDecision('retry-policy', 'name', { choice: 'retrying' });
  const [ev] = await events();
  assert.ok(ev.type === 'decision_made' && ev.choice === 'retrying');
});

test('a plan agreed in chat starts building right away, with the choices recorded', async () => {
  const { session: s, call, events } = setup();
  await assert.rejects(call('propose_plan', { ...PLAN, agreed: true }), /settle them in chat/);
  const { decisions: _open, ...plan } = PLAN;
  const r = await call('propose_plan', { ...plan, agreed: true, decided: [{ question: 'Backoff?', choice: 'Exponential, capped at 2s' }] });
  assert.equal(r.approved, true);
  assert.match(r.next, /begin_step for "retry-policy"/);
  assert.equal(s.walkthrough!.task!.phase, 'building');
  assert.ok(s.walkthrough!.task!.baseline, 'baseline checkpoint taken');
  assert.equal(s.task.decision('decided-1')?.choice, 'Exponential, capped at 2s');
  assert.match(JSON.stringify(s.currentStep!.do[0]), /Decided.*Backoff\? \*\*Exponential, capped at 2s/);
  assert.deepEqual(await events(), [], 'no approval round-trip');
  const b = await call('begin_step', { stepId: 'retry-policy' });
  assert.equal(b.status, 'agent_working');
});
