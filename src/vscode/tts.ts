/**
 * Pluggable text-to-speech.
 *
 *  - `os`: the platform's built-in voice — macOS `say`, Windows SAPI via
 *    PowerShell, Linux `spd-say` / `espeak-ng` / `espeak`. Free and offline.
 *  - `command`: any shell command that reads the text on stdin, e.g. Piper:
 *    `piper --model en_US-amy-medium.onnx --output-raw | aplay -r 22050 -f S16_LE -t raw -`
 *  - `off`.
 *
 * Add a cloud engine by implementing `TtsEngine` and registering it in `createTts`.
 */
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import * as vscode from 'vscode';

export interface TtsEngine {
  readonly name: string;
  /** Resolves when speech finishes or is stopped. */
  speak(text: string): Promise<void>;
  stop(): void;
}

interface TtsConfig {
  engine: 'auto' | 'os' | 'command' | 'off';
  command: string;
  voice: string;
  rate: number;
}

export function readTtsConfig(): TtsConfig {
  const c = vscode.workspace.getConfiguration('nautilus.tts');
  return {
    engine: c.get('engine', 'auto'),
    command: c.get('command', ''),
    voice: c.get('voice', ''),
    rate: c.get('rate', 1),
  };
}

export function createTts(cfg: TtsConfig, log: (m: string) => void): TtsEngine {
  if (cfg.engine === 'off') {
    return new SilentTts('off');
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

class SilentTts implements TtsEngine {
  constructor(readonly name: string) {}
  async speak(): Promise<void> {}
  stop(): void {}
}

/** Runs one process per utterance; text goes to stdin (no shell injection) or as an argv entry. */
class ProcessTts implements TtsEngine {
  private current?: ChildProcess;

  constructor(
    readonly name: string,
    private readonly start: (text: string) => ChildProcess,
    private readonly viaStdin: boolean,
    private readonly onStop?: () => void,
  ) {}

  speak(text: string): Promise<void> {
    this.stop();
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
    if (this.current) {
      this.current.kill();
      this.current = undefined;
      this.onStop?.();
    }
  }
}

/** Turn Markdown into something pleasant to listen to. */
export function toSpeech(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, ' (see the code block) ')
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s+/gm, '')
    .replace(/^\s*[-*+]\s+/gm, '')
    .replace(/(\*\*|__|\*|_|~~)(.+?)\1/g, '$2')
    .replace(/<[^>]+>/g, '')
    .replace(/\s+\n/g, '\n')
    .trim();
}
