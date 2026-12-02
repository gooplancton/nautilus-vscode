import { spawn } from 'node:child_process';
import * as fs from 'node:fs';
import * as vscode from 'vscode';
import { DEFAULT_KOKORO_MODEL } from '../tts/kokoro';
import { MLX_AUDIO_SPEC, findExecutable, findPython, kokoroPaths, kokoroSupported, setupPlan } from '../tts/setup';

/**
 * Install mlx-audio + Kokoro's text processing into Nautilus' own venv.
 * Every command and its output goes to the Nautilus log. Returns true on success.
 */
export async function runKokoroSetup(storageDir: string, log: (m: string) => void, showLog: () => void): Promise<boolean> {
  const supported = kokoroSupported();
  if (!supported.ok) {
    void vscode.window.showErrorMessage(`Nautilus: ${supported.reason}`);
    return false;
  }
  const paths = kokoroPaths(storageDir);
  const tools = { uv: findExecutable('uv'), python: findPython() };
  let steps;
  try {
    steps = setupPlan(paths, tools);
  } catch (err) {
    const pick = await vscode.window.showErrorMessage(`Nautilus: ${(err as Error).message}`, 'Copy "brew install uv"');
    if (pick) {
      await vscode.env.clipboard.writeText('brew install uv');
    }
    return false;
  }

  const go = await vscode.window.showInformationMessage(
    'Set up Kokoro narration?',
    {
      modal: true,
      detail: [
        `Installs ${MLX_AUDIO_SPEC.split('[')[0]} (Apple MLX), Kokoro's text processing (misaki, spaCy, espeak-ng) and the Kokoro-82M model (${DEFAULT_KOKORO_MODEL}) into a private Python environment:`,
        paths.venv,
        '',
        `Uses ${tools.uv ? `uv (${tools.uv})` : `Python (${tools.python})`}. Downloads a few hundred MB; the model goes into the Hugging Face cache. Everything runs locally; narration text never leaves your Mac.`,
      ].join('\n'),
    },
    'Install',
  );
  if (go !== 'Install') {
    return false;
  }
  showLog();
  fs.mkdirSync(paths.root, { recursive: true });

  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Nautilus: setting up Kokoro', cancellable: true },
    async (progress, token) => {
      for (const [i, step] of steps.entries()) {
        progress.report({ message: `${step.title} (${i + 1}/${steps.length})`, increment: 100 / (steps.length + 1) });
        log(`$ ${[step.command, ...step.args].map((a) => (/\s/.test(a) ? JSON.stringify(a) : a)).join(' ')}`);
        const code = await run(step.command, step.args, paths.root, log, token);
        if (token.isCancellationRequested) {
          log('Kokoro setup cancelled.');
          return false;
        }
        if (code !== 0) {
          const pick = await vscode.window.showErrorMessage(`Nautilus: Kokoro setup failed at "${step.title}" (exit ${code}).`, 'Show Log');
          if (pick) {
            showLog();
          }
          return false;
        }
      }
      fs.writeFileSync(paths.marker, JSON.stringify({ installedAt: new Date().toISOString(), spec: MLX_AUDIO_SPEC }, null, 2));
      log('Kokoro setup complete.');
      return true;
    },
  );
}

function run(cmd: string, args: string[], cwd: string, log: (m: string) => void, token: vscode.CancellationToken): Promise<number> {
  return new Promise((resolve) => {
    const proc = spawn(cmd, args, { cwd, env: { ...process.env, PIP_DISABLE_PIP_VERSION_CHECK: '1' } });
    const sub = token.onCancellationRequested(() => proc.kill());
    const out = (b: Buffer) => b.toString().split('\n').filter((l) => l.trim()).forEach((l) => log(`  ${l}`));
    proc.stdout.on('data', out);
    proc.stderr.on('data', out);
    proc.on('error', (e) => {
      log(`  ${e.message}`);
      sub.dispose();
      resolve(-1);
    });
    proc.on('exit', (code) => {
      sub.dispose();
      resolve(code ?? -1);
    });
  });
}
