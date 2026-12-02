import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { after, before, test } from 'node:test';
import { KokoroEngine, ManagedServer, Player } from '../tts/kokoro';
import { kokoroPaths, setupPlan } from '../tts/setup';

/**
 * A fake `mlx_audio.server` executable implementing the endpoints Nautilus
 * uses (per mlx-audio 0.6.9's server.py). It logs requests to a file.
 */
const FAKE_SERVER = String.raw`#!/usr/bin/env node
const http = require('http'), fs = require('fs');
const args = process.argv.slice(2), arg = (n) => args[args.indexOf(n) + 1];
const log = process.env.FAKE_LOG, delay = Number(process.env.FAKE_DELAY || 0);
const rec = (o) => fs.appendFileSync(log, JSON.stringify(o) + '\n');
rec({ argv: args });
if (process.env.FAKE_CRASH_ON_START) { console.error('Traceback: ImportError: misaki'); process.exit(1); }
const wav = (text) => Buffer.concat([Buffer.from('RIFF....WAVEfmt '), Buffer.alloc(28), Buffer.from(text)]);
http.createServer((req, res) => {
  let body = ''; req.on('data', (c) => body += c); req.on('end', () => {
    const url = new URL(req.url, 'http://x');
    if (req.method === 'GET' && url.pathname === '/') return res.end('{"message":"Welcome"}');
    if (req.method === 'POST' && url.pathname === '/v1/models') { rec({ load: url.searchParams.get('model_name') }); return res.end('{"status":"success"}'); }
    if (req.method === 'GET' && url.pathname === '/v1/audio/voices') return res.end(JSON.stringify({ data: [{ id: 'af_heart' }, { id: 'bm_george' }] }));
    if (req.method === 'POST' && url.pathname === '/v1/audio/speech') {
      const p = JSON.parse(body); rec({ speech: p, t: Date.now() });
      if (p.input.includes('FAIL')) { res.writeHead(200, { 'content-type': 'audio/wav' }); return res.end(); }
      if (p.input.includes('CRASH')) process.exit(3);
      return setTimeout(() => { res.writeHead(200, { 'content-type': 'audio/wav' }); res.end(wav(p.input)); }, delay);
    }
    res.writeHead(404); res.end();
  });
}).listen(Number(arg('--port')), arg('--host'));
`;

const until = async (cond: () => boolean, what: string, ms = 10_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) {
      throw new Error(`timed out waiting for ${what}`);
    }
    await new Promise((r) => setTimeout(r, 10));
  }
};

/** Every server started by a test is disposed, even when an assertion fails. */
const servers: ManagedServer[] = [];
const managed = (o: Partial<ConstructorParameters<typeof ManagedServer>[0]> = {}) => {
  const s = new ManagedServer({ exe, cwd: dir, model: 'm', log: () => undefined, ...o });
  servers.push(s);
  return s;
};

let dir: string;
let exe: string;
let logFile: string;
const requests = () =>
  fs.existsSync(logFile) ? fs.readFileSync(logFile, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
const speechRequests = () => requests().filter((r) => r.speech).map((r) => r.speech.input as string);

/** Records what was played; playback takes `ms`. */
function fakePlayer(ms = 30) {
  const played: string[] = [];
  const events: string[] = [];
  const player: Player = (file) => {
    const text = fs.readFileSync(file).subarray(44).toString();
    played.push(text);
    events.push(`play:${text}`);
    let stop!: () => void;
    const done = new Promise<void>((r) => {
      const t = setTimeout(r, ms);
      stop = () => {
        clearTimeout(t);
        events.push(`stop:${text}`);
        r();
      };
    });
    return { done, stop };
  };
  return { player, played, events };
}

function engine(server: ManagedServer, play: Player, cache = fs.mkdtempSync(path.join(dir, 'cache-'))) {
  return new KokoroEngine({ server, model: 'mlx-community/Kokoro-82M-bf16', voice: 'af_heart', speed: 1, langCode: 'a', cacheDir: cache, play, log: () => undefined });
}

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'nautilus-kokoro-'));
  exe = path.join(dir, 'mlx_audio.server');
  fs.writeFileSync(exe, FAKE_SERVER, { mode: 0o755 });
  logFile = path.join(dir, 'requests.log');
  process.env.FAKE_LOG = logFile;
});
after(async () => {
  await Promise.all(servers.map((s) => s.dispose()));
  fs.rmSync(dir, { recursive: true, force: true });
});

test('managed server: starts on localhost with restricted CORS and preloads the model', async () => {
  const statuses: string[] = [];
  const server = managed({ model: 'm/K', onStatus: (s) => statuses.push(s.state) });
  const url = await server.ensure();
  assert.match(url, /^http:\/\/127\.0\.0\.1:\d+$/);
  assert.equal(await server.ensure(), url, 'idempotent');
  const argv = requests().find((r) => r.argv)!.argv;
  assert.deepEqual(argv.slice(0, 2), ['--host', '127.0.0.1']);
  assert.deepEqual(argv.slice(-2), ['--allowed-origins', url]);
  assert.ok(requests().some((r) => r.load === 'm/K'));
  assert.deepEqual(statuses, ['starting', 'starting']);
  await server.dispose();
  await assert.rejects(fetch(url));
});

test('managed server: reports a failed start with its output, and a missing install', async () => {
  process.env.FAKE_CRASH_ON_START = '1';
  const server = managed();
  await assert.rejects(server.ensure(), /failed to start:[\s\S]*ImportError: misaki/);
  delete process.env.FAKE_CRASH_ON_START;
  await server.dispose();
  const missing = managed({ exe: path.join(dir, 'nope') });
  await assert.rejects(missing.ensure(), /Set Up Kokoro Voice/);
});

test('speaks sentence by sentence, generating the next chunk while the current one plays', async () => {
  fs.rmSync(logFile, { force: true });
  process.env.FAKE_DELAY = '20';
  const server = managed();
  const { player, played } = fakePlayer(80);
  const k = engine(server, player);
  await k.speak('First sentence. Second one here. Third one too.');
  assert.deepEqual(played, ['First sentence.', 'Second one here. Third one too.']);
  const reqs = requests().filter((r) => r.speech);
  assert.equal(reqs[0].speech.response_format, 'wav');
  assert.equal(reqs[0].speech.voice, 'af_heart');
  assert.equal(reqs[0].speech.lang_code, 'a');
  // Chunk 2 was requested well before chunk 1 finished playing (80 ms).
  assert.ok(reqs[1].t - reqs[0].t < 70, `pipelined (${reqs[1].t - reqs[0].t} ms apart)`);
  assert.equal(k.status.state, 'ready');

  // Cached: speaking again makes no requests.
  const before = speechRequests().length;
  await k.speak('First sentence. Second one here. Third one too.');
  assert.equal(speechRequests().length, before);
  await server.dispose();
  delete process.env.FAKE_DELAY;
});

test('stop() cuts playback and nothing further plays', async () => {
  const server = managed();
  const { player, events } = fakePlayer(200);
  const k = engine(server, player);
  const speaking = k.speak('Alpha one. Beta two. Gamma three.');
  await until(() => events.length > 0, 'playback to start');
  await new Promise((r) => setTimeout(r, 50));
  k.stop();
  await speaking;
  await new Promise((r) => setTimeout(r, 250));
  assert.deepEqual(events, ['play:Alpha one.', 'stop:Alpha one.']);
  await server.dispose();
});

test('prefetch runs at low priority; speaking jumps the queue and reuses prefetched audio', async () => {
  fs.rmSync(logFile, { force: true });
  process.env.FAKE_DELAY = '15';
  const server = managed();
  const { player, played } = fakePlayer(5);
  const k = engine(server, player);
  k.prefetch('Later one. Later two. Later three. Later four.');
  await k.speak('Now please.');
  const order = speechRequests();
  assert.ok(order.indexOf('Now please.') <= 1, `spoken text generated first (order: ${order.join(' | ')})`);
  assert.deepEqual(played, ['Now please.']);
  // Wait for the prefetch to finish, then speaking it is instant (no new requests).
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(k.isCached('Later one. Later two. Later three. Later four.'), true);
  const n = speechRequests().length;
  await k.speak('Later one. Later two. Later three. Later four.');
  assert.equal(speechRequests().length, n);
  // A different voice is a different cache entry (voice picker preview).
  await k.speak('Now please.', 'bm_george');
  assert.equal(speechRequests().length, n + 1);
  assert.deepEqual(await k.voices(), ['af_heart', 'bm_george']);
  await server.dispose();
  delete process.env.FAKE_DELAY;
});

test('empty audio (mlx-audio inference failure) is an error, and a crashed server restarts', async () => {
  const server = managed();
  const { player, played } = fakePlayer(5);
  const k = engine(server, player);
  await assert.rejects(k.speak('Please FAIL here.'), /empty audio/);
  await assert.rejects(k.speak('Now CRASH.'));
  await new Promise((r) => setTimeout(r, 100));
  await k.speak('Back again.'); // server restarted on demand
  assert.deepEqual(played, ['Back again.']);
  await server.dispose();
});

test('setup plan: uv preferred, python fallback, clear error otherwise', () => {
  const p = kokoroPaths('/store');
  const uv = setupPlan(p, { uv: '/opt/homebrew/bin/uv', python: '/usr/bin/python3' });
  assert.deepEqual(uv[0].args, ['venv', '--seed', '--python', '3.12', '--allow-existing', '/store/kokoro/venv']);
  const pip = uv[1].args.join(' ');
  assert.match(pip, /mlx-audio\[server\]/);
  assert.match(pip, /misaki/);
  assert.match(pip, /espeakng-loader/);
  assert.doesNotMatch(pip, /misaki\[en\]/, 'avoids pulling in PyTorch');
  assert.deepEqual(uv[2].args, ['-m', 'spacy', 'download', 'en_core_web_sm']);
  assert.equal(setupPlan(p, { python: '/opt/homebrew/bin/python3.12' })[0].args[0], '-m');
  assert.throws(() => setupPlan(p, {}), /brew install uv/);
  assert.equal(p.server, '/store/kokoro/venv/bin/mlx_audio.server');
});
