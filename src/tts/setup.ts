/**
 * Installing Kokoro (mlx-audio) into a private Python environment owned by
 * Nautilus. Pure planning + discovery; the extension runs the steps.
 *
 * Notes from mlx-audio 0.6.9 / misaki 0.9.4:
 *  - Kokoro's G2P needs `misaki` (not a declared dependency of mlx-audio).
 *  - Without the espeak fallback, words missing from misaki's dictionary are
 *    silently SKIPPED. Code identifiers are exactly such words, so we install
 *    `espeakng-loader` (bundles espeak-ng, has a macOS arm64 wheel).
 *  - misaki pip-installs spaCy's `en_core_web_sm` on first use; a venv
 *    without pip breaks that, so the venv is seeded and the model installed
 *    up front.
 *  - We skip `misaki[en]` because it drags in spacy-curated-transformers
 *    (PyTorch), which Kokoro's default (trf=False) never uses.
 */
import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

export const MLX_AUDIO_SPEC = 'mlx-audio[server]>=0.6.9,<0.7';
export const PYTHON_DEPS = ['misaki>=0.9.4,<0.10', 'espeakng-loader', 'num2words', 'phonemizer-fork', 'spacy>=3.7,<4'];

export interface SetupStep {
  title: string;
  command: string;
  args: string[];
}

export interface KokoroPaths {
  root: string;
  venv: string;
  python: string;
  server: string;
  /** Written after a successful setup. */
  marker: string;
  cache: string;
}

export function kokoroPaths(storageDir: string): KokoroPaths {
  const root = path.join(storageDir, 'kokoro');
  const venv = path.join(root, 'venv');
  return {
    root,
    venv,
    python: path.join(venv, 'bin', 'python'),
    server: path.join(venv, 'bin', 'mlx_audio.server'),
    marker: path.join(root, 'ready.json'),
    cache: path.join(storageDir, 'tts-cache'),
  };
}

export function isKokoroInstalled(p: KokoroPaths): boolean {
  return fs.existsSync(p.marker) && fs.existsSync(p.server);
}

/** MLX needs Apple Silicon. */
export function kokoroSupported(): { ok: boolean; reason?: string } {
  if (process.platform !== 'darwin') {
    return { ok: false, reason: 'mlx-audio runs on macOS with Apple Silicon only. Use "nautilus.tts.kokoro.serverUrl" to point at another Kokoro server.' };
  }
  if (process.arch !== 'arm64') {
    return { ok: false, reason: 'mlx-audio needs an Apple Silicon (arm64) Mac; this VS Code runs as x64 (Rosetta?).' };
  }
  return { ok: true };
}

/** Places GUI-launched apps on macOS don't have on PATH. */
function searchDirs(): string[] {
  const home = os.homedir();
  return [
    ...(process.env.PATH ?? '').split(path.delimiter),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.local', 'bin'),
    path.join(home, '.cargo', 'bin'),
  ].filter(Boolean);
}

export function findExecutable(name: string): string | undefined {
  for (const dir of searchDirs()) {
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      return p;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

/** A Python >= 3.11 (mlx-audio's requirement), when uv isn't available. */
export function findPython(): string | undefined {
  for (const name of ['python3.13', 'python3.12', 'python3.11', 'python3']) {
    const exe = findExecutable(name);
    if (!exe) {
      continue;
    }
    const r = spawnSync(exe, ['-c', 'import sys; print("%d.%d" % sys.version_info[:2])'], { encoding: 'utf8' });
    const [maj, min] = (r.stdout ?? '').trim().split('.').map(Number);
    if (maj === 3 && min >= 11) {
      return exe;
    }
  }
  return undefined;
}

export interface Toolchain {
  uv?: string;
  python?: string;
}

/** The ordered setup steps, or an explanation of what is missing. */
export function setupPlan(p: KokoroPaths, tools: Toolchain): SetupStep[] {
  const venvStep: SetupStep = tools.uv
    ? { title: 'Creating Python 3.12 environment', command: tools.uv, args: ['venv', '--seed', '--python', '3.12', '--allow-existing', p.venv] }
    : tools.python
      ? { title: 'Creating Python environment', command: tools.python, args: ['-m', 'venv', '--upgrade-deps', p.venv] }
      : (() => {
          throw new Error('Neither uv nor Python 3.11+ was found. Install one (e.g. "brew install uv") and run the setup again.');
        })();
  return [
    venvStep,
    { title: 'Installing mlx-audio and Kokoro text processing', command: p.python, args: ['-m', 'pip', 'install', '--upgrade', MLX_AUDIO_SPEC, ...PYTHON_DEPS] },
    { title: 'Installing the English language model', command: p.python, args: ['-m', 'spacy', 'download', 'en_core_web_sm'] },
    {
      title: 'Checking the espeak fallback (for code identifiers)',
      command: p.python,
      args: ['-c', 'from misaki import espeak; espeak.EspeakFallback(british=False); print("espeak ok")'],
    },
  ];
}
