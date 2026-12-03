import * as vscode from 'vscode';
import { ChangedFile } from '../core/schema';
import { GitCheckpoints } from '../task/checkpoints';
import { toUri } from './anchors';

export const CHECKPOINT_SCHEME = 'nautilus-cp';

/** Serves `nautilus-cp:/<commit>/<path>`: a file as it was at a checkpoint (left side of diffs). */
export class CheckpointContentProvider implements vscode.TextDocumentContentProvider {
  constructor(private readonly checkpoints: () => GitCheckpoints | undefined) {}

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    const [, commit, ...rest] = uri.path.split('/');
    return (await this.checkpoints()?.show(commit, rest.join('/'))) ?? '';
  }
}

export function checkpointUri(commit: string, path: string): vscode.Uri {
  return vscode.Uri.from({ scheme: CHECKPOINT_SCHEME, path: `/${commit}/${path}` });
}

/** Open VS Code's diff editor: file at the checkpoint ↔ file now. */
export async function openStepDiff(commit: string, file: ChangedFile | { path: string; status?: string }, label: string): Promise<void> {
  const left = checkpointUri(commit, file.path);
  if (file.status === 'deleted') {
    await vscode.window.showTextDocument(left, { preview: true });
    return;
  }
  await vscode.commands.executeCommand('vscode.diff', left, toUri(file.path), `${file.path} (${label})`, { preview: true });
}

/** Marks the lines a step added/changed, in the real files. */
export class ChangeDecorations implements vscode.Disposable {
  private readonly type = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('diffEditor.insertedLineBackground'),
    overviewRulerColor: new vscode.ThemeColor('editorOverviewRuler.addedForeground'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
    borderWidth: '0 0 0 3px',
    borderStyle: 'solid',
    borderColor: new vscode.ThemeColor('editorGutter.addedBackground'),
  });
  private files = new Map<string, [number, number][]>();
  private readonly sub = vscode.window.onDidChangeVisibleTextEditors(() => this.apply());

  set(files: ChangedFile[] | undefined): void {
    this.files = new Map((files ?? []).filter((f) => f.addedRanges?.length).map((f) => [toUri(f.path).toString(), f.addedRanges!]));
    this.apply();
  }

  /** First added range, to reveal when a change is presented. */
  first(files: ChangedFile[] | undefined): { path: string; line: number } | undefined {
    const f = (files ?? []).find((x) => x.status !== 'deleted' && x.addedRanges?.length);
    return f && { path: f.path, line: f.addedRanges![0][0] };
  }

  private apply(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const ranges = this.files.get(editor.document.uri.toString()) ?? [];
      editor.setDecorations(
        this.type,
        ranges.map(([a, b]) => editor.document.validateRange(new vscode.Range(a - 1, 0, b - 1, Number.MAX_SAFE_INTEGER))),
      );
    }
  }

  dispose(): void {
    this.type.dispose();
    this.sub.dispose();
  }
}
