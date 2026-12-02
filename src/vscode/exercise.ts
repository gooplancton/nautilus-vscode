import { execFile } from 'node:child_process';
import { createTwoFilesPatch } from 'diff';
import * as vscode from 'vscode';
import { toUri, workspaceRoot } from './anchors';

const MAX_DIFF = 60_000;

/**
 * Captures a baseline of exercise files when the exercise step is first shown,
 * so the submission diff contains only the learner's changes.
 */
export class ExerciseTracker {
  private baselines = new Map<string, Map<string, string>>();

  reset(): void {
    this.baselines.clear();
  }

  async snapshot(key: string, files: string[] | undefined): Promise<void> {
    if (!files?.length || this.baselines.has(key)) {
      return;
    }
    const snap = new Map<string, string>();
    for (const f of files) {
      snap.set(f, await readText(f));
    }
    this.baselines.set(key, snap);
  }

  async diff(key: string, files: string[] | undefined): Promise<string> {
    if (!files?.length) {
      return truncate(await gitDiff());
    }
    const base = this.baselines.get(key) ?? new Map<string, string>();
    const parts: string[] = [];
    for (const f of files) {
      // Include unsaved editor content: openTextDocument returns the live buffer.
      const now = await readText(f);
      const before = base.get(f) ?? '';
      if (now !== before) {
        parts.push(createTwoFilesPatch(`a/${f}`, `b/${f}`, before, now, undefined, undefined, { context: 3 }));
      }
    }
    return truncate(parts.join('\n') || '(no changes in the exercise files)');
  }
}

async function readText(rel: string): Promise<string> {
  try {
    const doc = await vscode.workspace.openTextDocument(toUri(rel));
    return doc.getText();
  } catch {
    return ''; // file does not exist yet (exercise may ask to create it)
  }
}

function gitDiff(): Promise<string> {
  const root = workspaceRoot();
  if (!root) {
    return Promise.resolve('(no workspace)');
  }
  return new Promise((resolve) => {
    execFile('git', ['diff', 'HEAD', '--no-color'], { cwd: root.fsPath, maxBuffer: 10_000_000 }, (err, stdout) => {
      if (err && !stdout) {
        resolve(`(git diff unavailable: ${err.message})`);
        return;
      }
      execFile('git', ['ls-files', '--others', '--exclude-standard'], { cwd: root.fsPath }, (_e, untracked) => {
        const extra = untracked?.trim() ? `\n# Untracked files:\n${untracked}` : '';
        resolve((stdout || '(no changes)') + extra);
      });
    });
  });
}

function truncate(s: string): string {
  return s.length > MAX_DIFF ? `${s.slice(0, MAX_DIFF)}\n… (diff truncated, ${s.length - MAX_DIFF} more characters)` : s;
}
