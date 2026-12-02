import * as vscode from 'vscode';
import { subtitlesHtml } from './subtitlesHtml';

export interface Caption {
  /** Inline HTML of the sentence being spoken. */
  html: string;
  /** Step title, shown small above the caption. */
  context?: string;
}

/**
 * Subtitle bar in VS Code's bottom panel: the sentence being narrated, large,
 * right under the code it talks about.
 */
export class SubtitlesView implements vscode.WebviewViewProvider {
  static readonly viewId = 'nautilus.subtitles';
  private view?: vscode.WebviewView;
  private last: Caption | undefined;
  private revealedFor?: unknown;

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    view.webview.options = { enableScripts: true };
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const size = vscode.workspace.getConfiguration('nautilus.subtitles').get('fontSize', 20);
    view.webview.html = subtitlesHtml(nonce, size);
    view.onDidChangeVisibility(() => view.visible && void view.webview.postMessage(this.last ?? null));
    void view.webview.postMessage(this.last ?? null);
  }

  show(caption: Caption | undefined): void {
    this.last = caption;
    void this.view?.webview.postMessage(caption ?? null);
  }

  /**
   * Bring the subtitle bar into view once per walkthrough (if the learner
   * closes it afterwards, we don't fight them), keeping focus where it is.
   */
  async revealOnce(walkthrough: unknown): Promise<void> {
    if (this.revealedFor === walkthrough || this.view?.visible) {
      this.revealedFor = walkthrough;
      return;
    }
    this.revealedFor = walkthrough;
    if (this.view) {
      this.view.show(true);
      return;
    }
    const editor = vscode.window.activeTextEditor;
    await vscode.commands.executeCommand(`${SubtitlesView.viewId}.focus`);
    if (editor) {
      await vscode.window.showTextDocument(editor.document, { viewColumn: editor.viewColumn, preserveFocus: false, preview: false });
    }
  }
}
