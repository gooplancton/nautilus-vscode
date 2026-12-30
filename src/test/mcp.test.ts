import * as http from 'node:http';
import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { McpHost, RunningMcpServer, startMcpServer } from '../core/mcpServer';
import { parseWalkthrough, serializeWalkthrough } from '../core/schema';
import { Session } from '../core/session';

const session = new Session();
const saved: Record<string, unknown> = {};
const host: McpHost = {
  session,
  async loadFromPath(p) {
    const wt = parseWalkthrough({ title: `from ${p}`, steps: [{ id: 's1', title: 'one', do: [] }] });
    session.load(wt, { filePath: p, origin: 'agent' });
    return wt;
  },
  async listWalkthroughs() {
    return ['a.walkthrough.json'];
  },
  async save(p) {
    const target = p ?? session.filePath ?? 'x.walkthrough.json';
    saved[target] = serializeWalkthrough(session.walkthrough!);
    return target;
  },
  editorContext: () => ({ activeFile: 'src/x.ts' }),
  log: () => undefined,
};

let server: RunningMcpServer;
let authed: RunningMcpServer;
let client: Client;

async function connect(url: string, headers?: Record<string, string>): Promise<Client> {
  const c = new Client({ name: 'test', version: '0' });
  await c.connect(new StreamableHTTPClientTransport(new URL(url), { requestInit: { headers } }));
  return c;
}

async function call(name: string, args: Record<string, unknown> = {}): Promise<any> {
  const r: any = await client.callTool({ name, arguments: args });
  const text = r.content[0].text as string;
  if (r.isError) {
    return { error: text };
  }
  return JSON.parse(text);
}

before(async () => {
  server = await startMcpServer(host, { port: 0 });
  authed = await startMcpServer(host, { port: 0, token: 'sekret' });
  client = await connect(server.url);
});

after(async () => {
  await client.close();
  await server.close();
  await authed.close();
});

test('exposes the expected tools and instructions', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  assert.deepEqual(names, [
    'add_detour', 'answer_question', 'begin_step', 'explore_calls', 'finish_task', 'get_authoring_guide', 'get_state', 'get_walkthrough',
    'goto_step', 'grade_exercise', 'grade_quiz', 'link_session', 'list_walkthroughs', 'load_walkthrough', 'manage_detour', 'prepare_replay', 'present',
    'present_change', 'propose_plan', 'remove_step', 'review_step', 'save_walkthrough', 'snippet_history', 'upsert_step', 'wait_for_event',
  ]);
  assert.match(client.getInstructions() ?? '', /wait_for_event/);
  const guide = await call('get_authoring_guide');
  assert.ok(guide.schema.properties.steps);
});

test('load inline, navigate, edit, save', async () => {
  const st = await call('load_walkthrough', {
    walkthrough: {
      title: 'Inline',
      steps: [
        { id: 'a', title: 'A', do: [{ say: 'hi' }] },
        { id: 'b', title: 'B', do: [{ open: { path: 'src/x.ts', symbol: 'foo' } }] },
      ],
    },
    savePath: 'inline.walkthrough.json',
    startAt: 'b',
  });
  assert.equal(st.currentIndex, 1);
  assert.ok(saved['inline.walkthrough.json']);

  const bad = await call('load_walkthrough', { walkthrough: { title: 'x', steps: [{ title: 'y', do: [{ bogus: true }] }] } });
  assert.ok(bad.error, 'invalid walkthrough rejected');
  assert.equal(session.walkthrough!.title, 'Inline', 'previous walkthrough kept');

  const up = await call('upsert_step', { step: { id: 'c', title: 'C', do: [] }, position: 'after_current', go: true });
  assert.deepEqual([up.index, up.replaced, up.currentIndex], [2, false, 2]);
  assert.equal((await call('goto_step', { step: 'first' })).id, 'a');
  assert.ok((await call('goto_step', { step: 99 })).error);
  await call('remove_step', { id: 'c' });
  assert.equal(session.walkthrough!.steps.length, 2);

  const state = await call('get_state');
  assert.equal(state.editor.activeFile, 'src/x.ts');
  assert.equal(state.session.currentStep.id, 'a');
});

test('long-poll receives learner events; agent grades them', async () => {
  await call('load_walkthrough', {
    walkthrough: {
      title: 'Ex',
      steps: [{ id: 'e', title: 'E', do: [{ exercise: { prompt: 'add a check', rubric: 'must null-check' } }] }],
    },
  });
  const waiting = call('wait_for_event', { timeoutSeconds: 10 });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(session.events.agentListening, true);
  session.submitExercise('e', 0, '+ if (!x) return;', 'first try');
  const { events } = await waiting;
  assert.equal(events.length, 1);
  assert.equal(events[0].type, 'exercise_submitted');
  assert.equal(events[0].rubric, 'must null-check');
  assert.equal(events[0].diff, '+ if (!x) return;');

  await call('grade_exercise', { stepId: 'e', command: 0, passed: true, feedback: 'Good' });
  assert.equal(session.exerciseProgress('e', 0).status, 'passed');

  const empty = await call('wait_for_event', { timeoutSeconds: 0 });
  assert.deepEqual(empty.events, []);
});

test('present and answer_question', async () => {
  const q = session.ask('what does foo do?');
  const { events } = await call('wait_for_event', { timeoutSeconds: 1 });
  assert.equal(events[0].questionId, q.id);
  await call('answer_question', { questionId: q.id, answer: 'It foos.' });
  const p = await call('present', { text: 'Look here', do: [{ open: { path: 'a.ts', lines: [1, 3] } }] });
  assert.equal(p.step, session.currentStep!.id);
  assert.equal(session.questions[0].answer, 'It foos.');
  assert.deepEqual(session.currentStep!.discussion?.map((d) => d.from), ['you', 'agent', 'agent']);
  const bad = await call('present', { do: [{ open: { symbol: 'x' } }] });
  assert.ok(bad.error);
});

test('bearer token is enforced when configured', async () => {
  await assert.rejects(connect(authed.url));
  const ok = await connect(authed.url, { Authorization: 'Bearer sekret' });
  await ok.close();
});

test('rejects foreign Host headers (DNS rebinding)', async () => {
  const body = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  const post = (hostHeader: string) =>
    new Promise<number>((resolve, reject) => {
      const u = new URL(server.url);
      const req = http.request(
        {
          host: u.hostname,
          port: u.port,
          path: u.pathname,
          method: 'POST',
          headers: { host: hostHeader, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        },
        (res) => {
          res.resume();
          resolve(res.statusCode ?? 0);
        },
      );
      req.on('error', reject);
      req.end(body);
    });
  assert.equal(await post('evil.example'), 403);
  assert.equal(await post(new URL(server.url).host), 200);
});
