/**
 * Pluggable text-to-speech.
 *
 *  - `os`: the platform's built-in voice — macOS `say`, Windows SAPI via
 *    PowerShell, Linux `spd-say` / `espeak-ng` / `espeak`. Free and offline.
 *  - `command`: any shell command that reads the text on stdin, e.g. Piper:
 *    `piper --model en_US-amy-medium.onnx --output-raw | aplay -r 22050 -f S16_LE -t raw -`
 *  - `kokoro`: Kokoro-82M via mlx-audio on Apple Silicon (managed install),
 *    or any OpenAI-compatible speech server (`nautilus.tts.kokoro.serverUrl`).
 *    Falls back to the OS voice if it fails.
 *  - `off`.
 *
 * Add a cloud engine by implementing `TtsEngine` and registering it in `createTts`.
 */
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import * as vscode from 'vscode';
import {
  DEFAULT_KOKORO_MODEL,
  DEFAULT_KOKORO_VOICE,
  EngineStatus,
  ExternalServer,
  KokoroEngine,
  ManagedServer,
  SpeakOptions,
  SpeechInput,
  systemPlayer,
  toSentences,
} from '../tts/kokoro';
import { isKokoroInstalled, kokoroPaths, kokoroSupported } from '../tts/setup';

export { toSpeech } from '../core/speech';

export type { SpeakOptions, SpeechInput } from '../tts/kokoro';

export interface TtsEngine {
  readonly name: string;
  /**
   * Speak a string or pre-split sentences. Resolves when speech finishes or is
   * stopped. `opts.onSegment(i)` fires as sentence i starts (subtitles).
   */
  speak(input: SpeechInput, opts?: SpeakOptions): Promise<void>;
  stop(): void;
  /** Prepare audio ahead of time (engines that synthesize to files). */
  prefetch?(input: SpeechInput): void;
  /** Voices offered by the engine, for the picker. */
  voices?(): Promise<string[]>;
  readonly status?: EngineStatus;
  dispose?(): Promise<void>;
}

export interface TtsConfig {
  engine: 'auto' | 'kokoro' | 'os' | 'command' | 'off';
  command: string;
  voice: string;
  rate: number;
  kokoro: { voice: string; model: string; langCode: string; serverUrl: string };
}

export interface TtsEnv {
  /** Extension global storage (venv, audio cache). */
  storageDir: string;
  log(message: string): void;
  onStatus?(status: EngineStatus): void;
}

export function readTtsConfig(): TtsConfig {
  const c = vscode.workspace.getConfiguration('nautilus.tts');
  return {
    engine: c.get('engine', 'auto'),
    command: c.get('command', ''),
    voice: c.get('voice', ''),
    rate: c.get('rate', 1),
    kokoro: {
      voice: c.get('kokoro.voice', DEFAULT_KOKORO_VOICE),
      model: c.get('kokoro.model', DEFAULT_KOKORO_MODEL),
      langCode: c.get('kokoro.langCode', 'a'),
      serverUrl: c.get('kokoro.serverUrl', ''),
    },
  };
}

/** Which engine `auto` resolves to, and whether Kokoro is usable. */
export function kokoroAvailability(cfg: TtsConfig, storageDir: string): 'server' | 'installed' | 'not-installed' | 'unsupported' {
  if (cfg.kokoro.serverUrl) {
    return 'server';
  }
  if (!kokoroSupported().ok) {
    return 'unsupported';
  }
  return isKokoroInstalled(kokoroPaths(storageDir)) ? 'installed' : 'not-installed';
}

export function createTts(cfg: TtsConfig, env: TtsEnv): TtsEngine {
  const log = env.log;
  if (cfg.engine === 'off') {
    return new SilentTts('off');
  }
  const kokoro = kokoroAvailability(cfg, env.storageDir);
  const wantKokoro = cfg.engine === 'kokoro' || (cfg.engine === 'auto' && (kokoro === 'server' || kokoro === 'installed'));
  if (wantKokoro) {
    if (kokoro === 'server' || kokoro === 'installed') {
      return new FallbackTts(makeKokoro(cfg, env), () => createTts({ ...cfg, engine: 'os' }, env), log);
    }
    log(`Kokoro selected but ${kokoro === 'unsupported' ? kokoroSupported().reason : 'not set up yet (run "Nautilus: Set Up Kokoro Voice")'}; using the OS voice.`);
    return createTts({ ...cfg, engine: 'os' }, env);
  }
  if (cfg.engine === 'command' || (cfg.engine === 'auto' && cfg.command)) {
    if (!cfg.command) {
      log('nautilus.tts.engine is "command" but nautilus.tts.command is empty; narration disabled.');
      return new SilentTts('off (no command)');
    }
    return new ProcessTts('command', () => spawn(cfg.command, { shell: true, stdio: ['pipe', 'ignore', 'pipe'] }), true);
  }
  const os = osTts(cfg);
  if (!os) {
    log('No system TTS found (install speech-dispatcher or espeak-ng, or set nautilus.tts.command). Narration is text-only.');
    return new SilentTts('none found');
  }
  return os;
}

function osTts(cfg: TtsConfig): TtsEngine | undefined {
  if (process.platform === 'darwin') {
    const args = ['-r', String(Math.round(185 * cfg.rate)), ...(cfg.voice ? ['-v', cfg.voice] : [])];
    return new ProcessTts('say', () => spawn('say', [...args, '-f', '-'], { stdio: ['pipe', 'ignore', 'pipe'] }), true);
  }
  if (process.platform === 'win32') {
    const rate = Math.max(-10, Math.min(10, Math.round((cfg.rate - 1) * 10)));
    const voice = cfg.voice ? `$s.SelectVoice('${cfg.voice.replace(/'/g, "''")}');` : '';
    const script = `Add-Type -AssemblyName System.Speech; $s = New-Object System.Speech.Synthesis.SpeechSynthesizer; ${voice} $s.Rate = ${rate}; $s.Speak([Console]::In.ReadToEnd())`;
    return new ProcessTts(
      'sapi',
      () => spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], { stdio: ['pipe', 'ignore', 'pipe'] }),
      true,
    );
  }
  // Linux / BSD
  if (has('spd-say')) {
    const rate = String(Math.max(-100, Math.min(100, Math.round((cfg.rate - 1) * 100))));
    const voice = cfg.voice ? ['-y', cfg.voice] : [];
    return new ProcessTts(
      'spd-say',
      (text) => spawn('spd-say', ['-w', '-r', rate, ...voice, '--', text], { stdio: ['ignore', 'ignore', 'pipe'] }),
      false,
      () => spawnSync('spd-say', ['-C']),
    );
  }
  for (const bin of ['espeak-ng', 'espeak']) {
    if (has(bin)) {
      const args = ['-s', String(Math.round(170 * cfg.rate)), ...(cfg.voice ? ['-v', cfg.voice] : []), '--stdin'];
      return new ProcessTts(bin, () => spawn(bin, args, { stdio: ['pipe', 'ignore', 'pipe'] }), true);
    }
  }
  return undefined;
}

function has(bin: string): boolean {
  return spawnSync('sh', ['-c', `command -v ${bin}`]).status === 0;
}

function makeKokoro(cfg: TtsConfig, env: TtsEnv): KokoroEngine & { dispose(): Promise<void> } {
  const paths = kokoroPaths(env.storageDir);
  const server = cfg.kokoro.serverUrl
    ? new ExternalServer(cfg.kokoro.serverUrl)
    : new ManagedServer({ exe: paths.server, cwd: paths.root, model: cfg.kokoro.model, log: env.log, onStatus: env.onStatus });
  const engine = new KokoroEngine({
    server,
    model: cfg.kokoro.model,
    voice: cfg.kokoro.voice,
    speed: cfg.rate,
    langCode: cfg.kokoro.langCode,
    cacheDir: paths.cache,
    play: systemPlayer(),
    log: env.log,
    onStatus: env.onStatus,
  });
  return Object.assign(engine, { dispose: () => server.dispose() });
}

/** Kokoro with the OS voice as a safety net: narration never goes silent. */
class FallbackTts implements TtsEngine {
  private fallback?: TtsEngine;
  private warned = false;

  constructor(
    private readonly primary: KokoroEngine & { dispose(): Promise<void> },
    private readonly makeFallback: () => TtsEngine,
    private readonly log: (m: string) => void,
  ) {}

  get name(): string {
    return this.primary.name;
  }
  get status(): EngineStatus {
    return this.primary.status;
  }

  async speak(text: SpeechInput, opts: SpeakOptions = {}): Promise<void> {
    try {
      await this.primary.speak(text, opts);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.log(`Kokoro failed, using the OS voice: ${msg}`);
      if (!this.warned) {
        this.warned = true;
        void vscode.window.showWarningMessage(`Nautilus: Kokoro narration failed (${msg.split('\n')[0]}). Using the system voice for now; see "Nautilus: Show Log".`);
      }
      this.fallback ??= this.makeFallback();
      await this.fallback.speak(text, { onSegment: opts.onSegment });
    }
  }

  stop(): void {
    this.primary.stop();
    this.fallback?.stop();
  }

  prefetch(text: SpeechInput): void {
    this.primary.prefetch(text);
  }

  voices(): Promise<string[]> {
    return this.primary.voices();
  }

  /** Speak with another voice (voice picker preview). */
  preview(text: string, voice: string): Promise<void> {
    return this.primary.speak(text, { voice });
  }

  async dispose(): Promise<void> {
    this.stop();
    await this.primary.dispose();
  }
}

class SilentTts implements TtsEngine {
  constructor(readonly name: string) {}
  async speak(): Promise<void> {}
  stop(): void {}
}

/** Runs one process per utterance; text goes to stdin (no shell injection) or as an argv entry. */
class ProcessTts implements TtsEngine {
  private current?: ChildProcess;
  private token = 0;

  constructor(
    readonly name: string,
    private readonly start: (text: string) => ChildProcess,
    private readonly viaStdin: boolean,
    private readonly onStop?: () => void,
  ) {}

  /** One process per sentence, so subtitle boundaries are exact. */
  async speak(input: SpeechInput, opts: SpeakOptions = {}): Promise<void> {
    this.stop();
    const token = ++this.token;
    const sentences = toSentences(input);
    for (const [i, sentence] of sentences.entries()) {
      opts.onSegment?.(i);
      await this.speakOne(sentence);
      if (token !== this.token) {
        return;
      }
    }
  }

  private speakOne(text: string): Promise<void> {
    return new Promise((resolve) => {
      let proc: ChildProcess;
      try {
        proc = this.start(text);
      } catch {
        resolve();
        return;
      }
      this.current = proc;
      proc.on('error', () => resolve());
      proc.on('exit', () => {
        if (this.current === proc) {
          this.current = undefined;
        }
        resolve();
      });
      if (this.viaStdin && proc.stdin) {
        proc.stdin.on('error', () => undefined);
        proc.stdin.end(text);
      }
    });
  }

  stop(): void {
    this.token++;
    if (this.current) {
      this.current.kill();
      this.current = undefined;
      this.onStop?.();
    }
  }
}
