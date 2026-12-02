/**
 * Kokoro-82M narration via mlx-audio (Apple Silicon), or any server that
 * speaks the OpenAI `POST /v1/audio/speech` API (e.g. Kokoro-FastAPI).
 *
 *  - ManagedServer starts `mlx_audio.server` from Nautilus' own venv on a
 *    free localhost port, keeps the model loaded, and stops it on dispose.
 *  - KokoroEngine splits narration into sentences and pipelines them: chunk
 *    n+1 is synthesized while chunk n plays. Audio is cached on disk, and
 *    upcoming narration can be prefetched at low priority so stepping
 *    forward plays instantly.
 *
 * vscode-free; the player and process spawning are injectable for tests.
 */
import { ChildProcess, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as net from 'node:net';
import * as path from 'node:path';
import { splitForSpeech } from '../core/speech';

export const DEFAULT_KOKORO_MODEL = 'mlx-community/Kokoro-82M-bf16';
export const DEFAULT_KOKORO_VOICE = 'af_heart';

export type EngineStatus =
  | { state: 'idle' }
  | { state: 'starting'; detail?: string }
  | { state: 'ready' }
  | { state: 'error'; message: string };

/** Plays an audio file; `done` resolves when playback ends or is stopped. */
export type Player = (file: string) => { done: Promise<void>; stop(): void };

export interface SpeechServer {
  /** Base URL, starting the server if needed. */
  ensure(): Promise<string>;
  dispose(): Promise<void>;
}

/** A server someone else runs (Kokoro-FastAPI, a shared mlx-audio…). */
export class ExternalServer implements SpeechServer {
  constructor(private readonly url: string) {}
  async ensure(): Promise<string> {
    return this.url.replace(/\/+$/, '');
  }
  async dispose(): Promise<void> {}
}

export interface ManagedServerOptions {
  /** Path to the `mlx_audio.server` executable in the venv. */
  exe: string;
  /** Working directory (mlx-audio writes logs relative to it). */
  cwd: string;
  /** Model to preload so the first narration is fast. */
  model: string;
  log(message: string): void;
  onStatus?(status: EngineStatus): void;
  startTimeoutMs?: number;
}

/** `mlx_audio.server` owned by this VS Code window. */
export class ManagedServer implements SpeechServer {
  private proc?: ChildProcess;
  private starting?: Promise<string>;
  private disposed = false;

  constructor(private readonly opts: ManagedServerOptions) {}

  ensure(): Promise<string> {
    if (this.disposed) {
      return Promise.reject(new Error('speech server disposed'));
    }
    this.starting ??= this.start().catch((err) => {
      this.starting = undefined;
      throw err;
    });
    return this.starting;
  }

  private async start(): Promise<string> {
    const o = this.opts;
    if (!fs.existsSync(o.exe)) {
      throw new Error(`mlx-audio is not installed (${o.exe} missing). Run "Nautilus: Set Up Kokoro Voice".`);
    }
    const port = await freePort();
    const url = `http://127.0.0.1:${port}`;
    o.onStatus?.({ state: 'starting', detail: 'starting mlx-audio' });
    fs.mkdirSync(o.cwd, { recursive: true });
    const proc = spawn(o.exe, ['--host', '127.0.0.1', '--port', String(port), '--allowed-origins', url], {
      cwd: o.cwd,
      env: { ...process.env, PYTHONUNBUFFERED: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.proc = proc;
    let exited = false;
    const tail: string[] = [];
    const onData = (b: Buffer) => {
      for (const line of b.toString().split('\n').filter(Boolean)) {
        tail.push(line);
        tail.splice(0, Math.max(0, tail.length - 20));
        o.log(`[mlx-audio] ${line}`);
      }
    };
    proc.stdout?.on('data', onData);
    proc.stderr?.on('data', onData);
    proc.on('exit', (code) => {
      exited = true;
      if (this.proc === proc) {
        this.proc = undefined;
        this.starting = undefined; // restart on next use
        if (!this.disposed) {
          o.log(`mlx-audio server exited (code ${code}).`);
          o.onStatus?.({ state: 'idle' });
        }
      }
    });

    const deadline = Date.now() + (o.startTimeoutMs ?? 90_000);
    while (true) {
      if (exited) {
        throw new Error(`mlx-audio server failed to start:\n${tail.slice(-8).join('\n')}`);
      }
      if (Date.now() > deadline) {
        proc.kill();
        throw new Error('mlx-audio server did not start in time');
      }
      try {
        const r = await fetch(`${url}/`, { signal: AbortSignal.timeout(1000) });
        if (r.ok) {
          break;
        }
      } catch {
        // not up yet
      }
      await sleep(250);
    }
    o.onStatus?.({ state: 'starting', detail: 'loading Kokoro' });
    // Load the model up front (it stays resident in the server).
    const load = await fetch(`${url}/v1/models?model_name=${encodeURIComponent(o.model)}`, { method: 'POST' });
    if (!load.ok) {
      throw new Error(`could not load ${o.model}: HTTP ${load.status} ${await load.text().catch(() => '')}`);
    }
    o.log(`mlx-audio server ready at ${url} with ${o.model}`);
    return url;
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    const p = this.proc;
    this.proc = undefined;
    if (p && p.exitCode === null) {
      p.kill('SIGTERM');
      await Promise.race([new Promise((r) => p.once('exit', r)), sleep(3000)]);
      if (p.exitCode === null) {
        p.kill('SIGKILL');
      }
    }
  }
}

export interface KokoroOptions {
  server: SpeechServer;
  model: string;
  voice: string;
  /** 1 = normal. */
  speed: number;
  /** Kokoro language code: a = American English, b = British English, … */
  langCode: string;
  cacheDir: string;
  play: Player;
  log(message: string): void;
  onStatus?(status: EngineStatus): void;
  /** Max cached audio files kept on disk. */
  maxCacheFiles?: number;
}

type Task = { text: string; voice: string; file: string; high: boolean; resolve(f: string): void; reject(e: unknown): void };

export class KokoroEngine {
  readonly name: string;
  private token = 0;
  private current?: { stop(): void };
  private queue: Task[] = [];
  private inflight = new Map<string, Promise<string>>();
  private working = false;
  private _status: EngineStatus = { state: 'idle' };

  constructor(private readonly o: KokoroOptions) {
    this.name = `kokoro (${o.voice})`;
    fs.mkdirSync(o.cacheDir, { recursive: true });
    pruneCache(o.cacheDir, o.maxCacheFiles ?? 2000);
  }

  get status(): EngineStatus {
    return this._status;
  }

  private setStatus(s: EngineStatus): void {
    this._status = s;
    this.o.onStatus?.(s);
  }

  /** Speak `text`; resolves when done or stopped. Rejects if synthesis fails. */
  async speak(text: string, voice = this.o.voice): Promise<void> {
    this.stop();
    const token = ++this.token;
    const chunks = splitForSpeech(text);
    if (!chunks.length) {
      return;
    }
    let next: Promise<string> | undefined = this.synth(chunks[0], true, voice);
    for (let i = 0; i < chunks.length; i++) {
      const file = await next!;
      if (token !== this.token) {
        return;
      }
      // Pipeline: generate the next chunk while this one plays.
      next = i + 1 < chunks.length ? this.synth(chunks[i + 1], true, voice) : undefined;
      next?.catch(() => undefined); // surfaced when awaited
      const playing = this.o.play(file);
      this.current = playing;
      await playing.done;
      if (token !== this.token) {
        return;
      }
    }
    this.current = undefined;
  }

  stop(): void {
    this.token++;
    this.current?.stop();
    this.current = undefined;
  }

  /** Synthesize ahead of time at low priority (cached for later). */
  prefetch(text: string): void {
    for (const chunk of splitForSpeech(text)) {
      this.synth(chunk, false).catch(() => undefined);
    }
  }

  /** True when every chunk of `text` is already cached. */
  isCached(text: string): boolean {
    return splitForSpeech(text).every((c) => fs.existsSync(this.fileFor(c)));
  }

  async voices(): Promise<string[]> {
    const url = await this.o.server.ensure();
    const r = await fetch(`${url}/v1/audio/voices?model=${encodeURIComponent(this.o.model)}`);
    if (!r.ok) {
      throw new Error(`voices: HTTP ${r.status}`);
    }
    const body = (await r.json()) as { data?: { id: string }[] };
    return (body.data ?? []).map((v) => v.id);
  }

  private fileFor(text: string, voice = this.o.voice): string {
    const o = this.o;
    const h = createHash('sha1').update(JSON.stringify([o.model, voice, o.speed, o.langCode, text])).digest('hex');
    return path.join(o.cacheDir, `${h}.wav`);
  }

  /** Cached file for `text`, generating it if needed. High priority jumps the queue. */
  synth(text: string, high: boolean, voice = this.o.voice): Promise<string> {
    const file = this.fileFor(text, voice);
    if (fs.existsSync(file)) {
      touch(file);
      return Promise.resolve(file);
    }
    const existing = this.inflight.get(file);
    if (existing) {
      if (high) {
        // Promote a queued prefetch of the same chunk.
        const i = this.queue.findIndex((t) => t.file === file && !t.high);
        if (i >= 0) {
          const [t] = this.queue.splice(i, 1);
          t.high = true;
          this.enqueue(t);
        }
      }
      return existing;
    }
    const p = new Promise<string>((resolve, reject) => this.enqueue({ text, voice, file, high, resolve, reject }));
    this.inflight.set(file, p);
    void p.finally(() => this.inflight.delete(file)).catch(() => undefined);
    void this.work();
    return p;
  }

  private enqueue(t: Task): void {
    if (t.high) {
      const firstLow = this.queue.findIndex((x) => !x.high);
      this.queue.splice(firstLow < 0 ? this.queue.length : firstLow, 0, t);
    } else {
      this.queue.push(t);
    }
  }

  private async work(): Promise<void> {
    if (this.working) {
      return;
    }
    this.working = true;
    try {
      while (this.queue.length) {
        const t = this.queue.shift()!;
        try {
          await this.generate(t.text, t.voice, t.file);
          t.resolve(t.file);
        } catch (err) {
          t.reject(err);
          // A broken server fails everything queued behind it too.
          if (this._status.state === 'error') {
            for (const rest of this.queue.splice(0)) {
              rest.reject(err);
            }
          }
        }
      }
    } finally {
      this.working = false;
    }
  }

  private async generate(text: string, voice: string, file: string): Promise<void> {
    const o = this.o;
    let url: string;
    try {
      if (this._status.state !== 'ready') {
        this.setStatus({ state: 'starting' });
      }
      url = await o.server.ensure();
    } catch (err) {
      this.setStatus({ state: 'error', message: err instanceof Error ? err.message : String(err) });
      throw err;
    }
    const started = Date.now();
    const r = await fetch(`${url}/v1/audio/speech`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: o.model, input: text, voice, speed: o.speed, lang_code: o.langCode, response_format: 'wav' }),
    });
    const audio = Buffer.from(await r.arrayBuffer());
    // mlx-audio reports inference failures as 200 with an empty body.
    if (!r.ok || audio.length <= 44) {
      const msg = `speech synthesis failed (HTTP ${r.status}${audio.length <= 44 ? ', empty audio' : ''}): ${audio.toString('utf8').slice(0, 200)}`;
      throw new Error(msg);
    }
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, audio);
    fs.renameSync(tmp, file);
    if (this._status.state !== 'ready') {
      this.setStatus({ state: 'ready' });
    }
    o.log(`kokoro: ${text.length} chars → ${(audio.length / 1024).toFixed(0)} KB in ${Date.now() - started} ms`);
  }
}

/** Default player: afplay on macOS, paplay/aplay on Linux, SoundPlayer on Windows. */
export function systemPlayer(): Player {
  return (file) => {
    let proc: ChildProcess;
    if (process.platform === 'darwin') {
      proc = spawn('afplay', [file], { stdio: 'ignore' });
    } else if (process.platform === 'win32') {
      proc = spawn('powershell.exe', ['-NoProfile', '-Command', `(New-Object Media.SoundPlayer '${file.replace(/'/g, "''")}').PlaySync()`], {
        stdio: 'ignore',
      });
    } else {
      proc = spawn('sh', ['-c', 'command -v paplay >/dev/null && exec paplay "$0" || exec aplay -q "$0"', file], { stdio: 'ignore' });
    }
    const done = new Promise<void>((resolve) => {
      proc.on('exit', () => resolve());
      proc.on('error', () => resolve());
    });
    return { done, stop: () => proc.kill() };
  };
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

function touch(file: string): void {
  const now = new Date();
  try {
    fs.utimesSync(file, now, now);
  } catch {
    // ignore
  }
}

/** Keep the most recently used `max` files. */
export function pruneCache(dir: string, max: number): void {
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.endsWith('.wav'))
      .map((f) => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.t - a.t);
    for (const { f } of files.slice(max)) {
      fs.rmSync(path.join(dir, f), { force: true });
    }
  } catch {
    // cache is best-effort
  }
}
