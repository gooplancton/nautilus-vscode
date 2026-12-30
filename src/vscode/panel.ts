import * as vscode from 'vscode';
import { setPlayerColumn } from './columns';

/** Messages from the webview. */
export type PanelMessage =
  | { kind: 'ready' }
  | { kind: 'nav'; target: 'next' | 'prev' | number }
  /** Jump to a transcript row and play on from there. */
  | { kind: 'seek'; i: number }
  /** Play (from the start when the step is done). */
  | { kind: 'play' }
  /** Run a discussion entry's commands again. */
  | { kind: 'showAside'; entry: number }
  | { kind: 'open'; path?: string }
  | { kind: 'speak' }
  | { kind: 'stopSpeaking' }
  | { kind: 'quiz'; block: number; selected?: number[]; text?: string }
  | { kind: 'submitExercise'; block: number; note?: string }
  | { kind: 'hint'; block: number }
  | { kind: 'solution'; block: number }
  | { kind: 'runCommand'; block: number }
  | { kind: 'ask'; text: string; detour?: boolean }
  | { kind: 'takeDetour'; detourId: string }
  | { kind: 'returnFromDetour' }
  | { kind: 'keepDetour'; detourId: string }
  | { kind: 'dropDetour'; detourId: string }
  | { kind: 'dismissNotice'; id: string }
  | { kind: 'copyAgentPrompt'; block?: number }
  | { kind: 'linkSession' }
  | { kind: 'retryOpencode' }
  | { kind: 'link'; href: string }
  | { kind: 'setAuthor'; stepId: string; author: import('../core/schema').TaskAuthor }
  | { kind: 'decide'; decisionId: string; choice: string; comment?: string }
  | { kind: 'approvePlan'; comment?: string }
  | { kind: 'requestPlanChanges'; comment: string }
  | { kind: 'approveStep' }
  | { kind: 'requestChanges'; comment: string }
  | { kind: 'submitStep'; note?: string }
  | { kind: 'revertStep'; comment?: string }
  | { kind: 'openDiff'; stepId: string; path: string }
  | { kind: 'copyPr' }
  /** Replays: stop playing to write a comment; comment on a transcript row (none: the whole step); send them all. */
  | { kind: 'stopToComment' }
  | { kind: 'comment'; i?: number; text: string }
  | { kind: 'removeComment'; id: string }
  | { kind: 'showComment'; id: string }
  | { kind: 'sendReview'; note?: string }
  | { kind: 'copyReviewPrompt' }
  | { kind: 'openReplayDiff'; path: string }
  | { kind: 'toggleSpotlight' }
  | { kind: 'diagramNode'; block: number; node: string }
  | { kind: 'checkoutPin' }
  | { kind: 'returnFromPin' }
  | { kind: 'fetchPin' }
  | { kind: 'dismissPin' }
  | { kind: 'openInEditor' }
  | { kind: 'openInSidebar' }
  | { kind: 'close' };

/**
 * The walkthrough player. It lives in the side bar (a webview view, which the
 * user can also drag to the secondary side bar) or in an editor tab beside the
 * code. Only one is active: while the editor tab is open, the side bar view
 * shows a pointer to it.
 */
export class WalkthroughPanel implements vscode.WebviewViewProvider, vscode.WebviewPanelSerializer, vscode.Disposable {
  static readonly viewId = 'nautilus.player';
  static readonly editorViewType = 'nautilus.playerEditor';
  private view?: vscode.WebviewView;
  private editor?: vscode.WebviewPanel;
  private lastModel: unknown;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (msg: PanelMessage) => void,
  ) {}

  /** Whether the player is in an editor tab. */
  get inEditor(): boolean {
    return !!this.editor;
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    this.setup(view.webview, 'sidebar');
    view.onDidChangeVisibility(() => view.visible && this.repost());
    view.onDidDispose(() => (this.view = undefined));
  }

  /** Restores the editor tab after a window reload. */
  async deserializeWebviewPanel(panel: vscode.WebviewPanel): Promise<void> {
    this.adoptEditor(panel);
  }

  /** Move the player into an editor tab beside the code. */
  openInEditor(): void {
    if (this.editor) {
      this.editor.reveal(undefined, true);
      return;
    }
    const panel = vscode.window.createWebviewPanel(
      WalkthroughPanel.editorViewType,
      'Walkthrough',
      { viewColumn: vscode.ViewColumn.Beside, preserveFocus: true },
      { enableScripts: true, retainContextWhenHidden: true, localResourceRoots: [this.media] },
    );
    this.adoptEditor(panel);
  }

  /** Close the editor tab; the side bar view takes over. */
  openInSidebar(): void {
    this.editor?.dispose(); // onDidDispose re-posts to the side bar
    void vscode.commands.executeCommand(`${WalkthroughPanel.viewId}.focus`);
  }

  private adoptEditor(panel: vscode.WebviewPanel): void {
    this.editor = panel;
    panel.iconPath = vscode.Uri.joinPath(this.media, 'nautilus.svg');
    panel.webview.options = { enableScripts: true, localResourceRoots: [this.media] };
    this.setup(panel.webview, 'editor');
    setPlayerColumn(panel.viewColumn);
    panel.onDidChangeViewState(() => setPlayerColumn(panel.viewColumn));
    panel.onDidDispose(() => {
      if (this.editor === panel) {
        this.editor = undefined;
        setPlayerColumn(undefined);
        this.repost();
      }
    });
    this.repost();
  }

  private get media(): vscode.Uri {
    return vscode.Uri.joinPath(this.extensionUri, 'media');
  }

  private setup(webview: vscode.Webview, host: 'sidebar' | 'editor'): void {
    webview.options = { enableScripts: true, localResourceRoots: [this.media] };
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const css = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'panel.css'));
    const js = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'panel.js'));
    // Loaded lazily by the panel, only when a step has a diagram.
    const mermaid = webview.asWebviewUri(vscode.Uri.joinPath(this.media, 'vendor', 'mermaid.min.js'));
    webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} https: data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body data-mermaid="${mermaid}" data-host="${host}">
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
    webview.onDidReceiveMessage((m: PanelMessage) => this.onMessage(m));
  }

  /** The webview that shows the walkthrough. */
  private get active(): vscode.Webview | undefined {
    return (this.editor ?? this.view)?.webview;
  }

  private repost(): void {
    if (this.lastModel) {
      void this.active?.postMessage({ kind: 'model', model: this.lastModel });
    }
    if (this.editor && this.view) {
      void this.view.webview.postMessage({ kind: 'model', model: { elsewhere: true } });
    }
  }

  /** Lightweight message (e.g. caption updates) without a full re-render. */
  post(message: unknown): void {
    void this.active?.postMessage(message);
  }

  render(model: unknown): void {
    this.lastModel = model;
    this.repost();
  }

  reveal(): void {
    if (this.editor) {
      this.editor.reveal(undefined, true);
    } else if (vscode.workspace.getConfiguration('nautilus.player').get('location') === 'editor') {
      this.openInEditor();
    } else if (this.view) {
      this.view.show(true);
    } else {
      void vscode.commands.executeCommand(`${WalkthroughPanel.viewId}.focus`);
    }
  }

  dispose(): void {
    this.editor?.dispose();
  }
}
