import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { StampedEvent } from '../core/events';
import { DEFAULT_POLICY, formatEvent } from '../core/notify';
import { parseWalkthrough, serializeWalkthrough } from '../core/schema';
import { Session } from '../core/session';
import { McpHost } from '../core/tools';
import { OpencodeBridge, extractSessionId } from '../opencode/bridge';
import { FakeOpencode } from './fakeOpencode';

const WT = {
  title: 'Checkout',
  steps: [
    { id: 'intro', title: 'Intro', blocks: [{ type: 'narrate', text: 'hi' }] },
    {
      id: 'quiz',
      title: 'Quiz',
      blocks: [
        { type: 'quiz', question: 'Pick B', options: [{ text: 'A' }, { text: 'B', correct: true }] },
        { type: 'quiz', kind: 'free', question: 'Why?', answer: 'Because' },
      ],
    },
    { id: 'ex', title: 'Add a check', blocks: [{ type: 'exercise', prompt: 'Null-check the cart', rubric: 'must return 400' }] },
  ],
};

const session = new Session();
const host: McpHost = {
  session,
  async loadFromPath(p) {
    const wt = parseWalkthrough(WT);
    session.load(wt, { filePath: p, origin: 'agent' });
    return wt;
  },
  async listWalkthroughs() {
    return [];
  },
  async save(p) {
    serializeWalkthrough(session.walkthrough!);
    return p ?? 'x';
  },
  editorContext: () => ({ activeFile: 'src/cart.ts' }),
  agentCalled: (id, claim) => bridge.agentCalled(id, claim),
  log: () => undefined,
};

const oc = new FakeOpencode();
let bridge: OpencodeBridge;

const until = async (cond: () => boolean, what: string, ms = 3000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
};

before(async () => {
  await oc.start();
  oc.sessions.set('ses_A', { id: 'ses_A', title: 'Learning checkout' });
  oc.sessions.set('ses_B', { id: 'ses_B', title: 'Other work' });
  bridge = new OpencodeBridge(host, { directory: '/ws', serviceFile: oc.serviceFile, retryMs: 50, log: () => undefined });
  bridge.start();
  await oc.waitForMcp();
  await until(() => bridge.state === 'connected' && oc.eventSubscribers > 0, 'connection');
});

after(async () => {
  await bridge.stop();
  await oc.stop();
});

test('discovers the service and registers tools over client-MCP with Basic auth', async () => {
  assert.equal(bridge.version, '2.4.3');
  assert.equal(oc.mcpQuery?.get('name'), 'nautilus');
  assert.equal(oc.mcpQuery?.get('location[directory]'), '/ws');
  assert.match(oc.mcpAuth ?? '', /^Basic /);

  const init = await oc.rpc('initialize', { protocolVersion: '2025-11-25' });
  assert.equal(init.result.serverInfo.name, 'nautilus');
  const { result } = await oc.rpc('tools/list');
  const names = result.tools.map((t: any) => t.name);
  assert.ok(names.includes('load_walkthrough') && names.includes('grade_exercise'));
  assert.ok(!names.includes('wait_for_event'), 'events are pushed, so no polling tool');
  const load = result.tools.find((t: any) => t.name === 'load_walkthrough');
  assert.equal(load.inputSchema.type, 'object');
  assert.ok(load.inputSchema.properties.walkthrough, 'full schema is advertised');
});

test('diagnostics explain where the tools are and what opencode reports', async () => {
  await until(() => bridge.diagnostics().opencodeMcpList !== 'not checked yet', 'registration check', 5000);
  const d = bridge.diagnostics();
  assert.equal(d.state, 'connected');
  assert.equal(d.toolsRegisteredFor, '/ws');
  assert.equal(d.opencodeMcpList, 'connected');
  assert.ok((d.discovery as string[]).some((x) => x.includes('found')));
});

test('the calling session becomes the walkthrough owner', async () => {
  const r = await oc.callTool('load_walkthrough', { path: 'walkthroughs/checkout.walkthrough.json' }, 'ses_A');
  assert.ok(!r.isError, r.text);
  await until(() => bridge.link?.title === 'Learning checkout', 'link title');
  assert.equal(bridge.link?.id, 'ses_A');

  // A non-claiming call from another session does not steal the link…
  await oc.callTool('get_state', {}, 'ses_B');
  assert.equal(bridge.link?.id, 'ses_A');
  // …invalid args are reported as tool errors.
  const bad = await oc.callTool('goto_step', { step: { nope: 1 } }, 'ses_A');
  assert.equal(bad.isError, true);
});

test('learner events are pushed into the linked session as synthetic messages', async () => {
  const before = oc.synthetic().length;
  session.goto('ex', 'user'); // step_changed: policy "off" → stays in the poll queue
  session.submitExercise('ex', 0, '+ if (!cart) return res.status(400)', 'is this right?');
  await until(() => oc.synthetic().length === before + 1, 'exercise synthetic');
  const sent = oc.synthetic().at(-1)!;
  assert.equal(sent.path, '/api/session/ses_A/synthetic');
  assert.equal(sent.body.resume, true);
  assert.equal(sent.body.delivery, 'queue');
  assert.equal(sent.body.description, 'Nautilus: exercise submitted (attempt 1)');
  assert.match(sent.body.text, /nautilus_grade_exercise/);
  assert.match(sent.body.text, /must return 400/);
  assert.match(sent.body.text, /status\(400\)/);
  assert.equal(sent.body.metadata.nautilus.event, 'exercise_submitted');

  const queued = await session.events.wait(0);
  assert.deepEqual(queued.map((e) => e.type), ['step_changed'], 'only the un-pushed event is left for polling');

  // Agent grades through the tool; the panel state updates.
  const g = await oc.callTool('grade_exercise', { stepId: 'ex', blockIndex: 0, passed: true, feedback: 'Nice' }, 'ses_A');
  assert.ok(!g.isError, g.text);
  assert.equal(session.exerciseProgress('ex', 0).status, 'passed');
});

test('choice quizzes go in as context (no wake); free text wakes the agent', async () => {
  const n = oc.synthetic().length;
  session.answerQuiz('quiz', 0, { selected: [0] });
  session.answerQuiz('quiz', 1, { text: 'because of reasons' });
  await until(() => oc.synthetic().length === n + 2, 'quiz synthetics');
  const [choice, free] = oc.synthetic().slice(-2);
  assert.equal(choice.body.resume, false);
  assert.match(choice.body.text, /INCORRECT/);
  assert.equal(free.body.resume, true);
  assert.match(free.body.text, /Reference answer: Because/);
  assert.match(free.body.text, /nautilus_grade_quiz/);
});

test('questions from the panel reach the agent, answers come back', async () => {
  const q = session.ask('Why is the cart validated twice?');
  await until(() => oc.synthetic().some((r) => r.body.text.includes(q.id)), 'question synthetic');
  const r = await oc.callTool('answer_question', { questionId: q.id, answer: 'Once at the edge, once in the domain.' }, 'ses_A');
  assert.ok(!r.isError);
  assert.equal(session.questions.at(-1)!.answer, 'Once at the edge, once in the domain.');
});

test('a detour request round-trips: VS Code → opencode session → add_detour → VS Code', async () => {
  session.goto('quiz', 'user');
  const q = session.ask('Show me how the cart total is computed', { detour: true });
  await until(() => oc.synthetic().some((r) => r.body.text.includes(q.id)), 'detour request');
  const msg = oc.synthetic().find((r) => r.body.text.includes(q.id))!;
  assert.match(msg.body.description, /^Nautilus: detour request/);
  assert.match(msg.body.text, /nautilus_add_detour/);
  assert.equal(msg.body.resume, true);

  session.goto('ex', 'user'); // learner keeps going while the agent works
  const r = await oc.callTool(
    'add_detour',
    {
      title: 'How the total is computed',
      questionId: q.id,
      answer: 'Line items, then discounts, then tax.',
      steps: [{ title: 'cartTotal', blocks: [{ type: 'spotlight', at: { path: 'src/cart.ts', symbol: 'cartTotal' } }, { type: 'narrate', text: 'First the line items…' }] }],
    },
    'ses_A',
  );
  assert.ok(!r.isError, r.text);
  const out = JSON.parse(r.text);
  assert.equal(out.from, 'quiz', 'anchored where the question was asked');
  assert.equal(session.currentStep!.id, 'ex', 'offered, not forced');
  assert.equal(session.notices.at(-1)?.detourId, out.detourId);
  assert.equal(session.questions.find((x) => x.id === q.id)?.detourId, out.detourId);
});

test('linking by pasted id, and from opencode via link_session', async () => {
  assert.equal(extractSessionId('ses_B'), 'ses_B');
  assert.equal(extractSessionId('http://localhost:4096/session/ses_Ab12?x=1'), 'ses_Ab12');
  assert.equal(extractSessionId('nothing here'), undefined);
  assert.equal((await bridge.verifySession('ses_B')).title, 'Other work');
  await assert.rejects(bridge.verifySession('ses_nope'), /no session "ses_nope"/);

  await bridge.setLink(undefined);
  const r = await oc.callTool('link_session', {}, 'ses_B');
  assert.ok(!r.isError, r.text);
  await until(() => bridge.link?.id === 'ses_B', 'linked via tool');
  await bridge.setLink('ses_A');
});

test('busy/idle of the linked session is tracked from the event stream', async () => {
  oc.emit('session.execution.started', { sessionID: 'ses_A' });
  await until(() => bridge.link?.busy === true, 'busy');
  oc.emit('session.execution.started', { sessionID: 'ses_B' }); // other sessions are ignored
  oc.emit('session.idle', { sessionID: 'ses_A' });
  await until(() => bridge.link?.busy === false, 'idle');
  oc.emit('session.renamed', { sessionID: 'ses_A', title: 'Checkout tutoring' });
  await until(() => bridge.link?.title === 'Checkout tutoring', 'rename');
});

test('failed deliveries fall back to the poll queue', async () => {
  await session.events.wait(0); // start from an empty poll queue
  oc.failSynthetic = true;
  session.ask('lost?');
  await until(() => session.events.pending === 1, 'requeue');
  assert.match(bridge.error ?? '', /delivery failed/);
  oc.failSynthetic = false;
  await session.events.wait(0);
});

test('a claiming call from another session moves the link', async () => {
  await oc.callTool('present', { blocks: [{ type: 'markdown', text: 'hello' }] }, 'ses_B');
  await until(() => bridge.link?.id === 'ses_B', 'relink');
  await bridge.setLink('ses_A');
});

test('session list, and starting a tutor session from VS Code', async () => {
  const list = await bridge.listSessions();
  assert.ok(list.some((s) => s.id === 'ses_A'));
  let req = oc.requests.filter((r) => r.path === '/api/session' && r.method === 'GET').at(-1)!;
  assert.equal(req.query.get('directory'), null, 'all folders by default');
  await bridge.listSessions(30, true);
  req = oc.requests.filter((r) => r.path === '/api/session' && r.method === 'GET').at(-1)!;
  assert.equal(req.query.get('directory'), '/ws');

  const created = await bridge.createTutorSession();
  assert.equal(bridge.link?.id, created.id);
  const prompt = oc.requests.find((r) => r.path === `/api/session/${created.id}/prompt`);
  assert.match(prompt!.body.text, /Checkout/);
  assert.match(prompt!.body.text, /nautilus_get_state/);
  await bridge.setLink('ses_A');
});

test('reconnects after the server drops the event stream', async () => {
  oc.endEvents();
  await until(() => bridge.state === 'searching', 'disconnect');
  await until(() => bridge.state === 'connected' && oc.eventSubscribers > 0, 'reconnect');
  // Tools are re-registered on the new socket.
  await oc.waitForMcp();
  const { result } = await oc.rpc('tools/list');
  assert.ok(result.tools.length > 5);
});

test('formatEvent respects the policy', () => {
  const ev = { type: 'step_changed', stepId: 's', index: 0, title: 'T', seq: 1, at: '' } as StampedEvent;
  assert.equal(formatEvent(ev, DEFAULT_POLICY, () => undefined), undefined);
  const msg = formatEvent(ev, { ...DEFAULT_POLICY, step_changed: 'context' }, () => 'T');
  assert.equal(msg?.resume, false);
  assert.match(msg!.text, /^\[Nautilus\]/);
});
