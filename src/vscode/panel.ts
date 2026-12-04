import * as vscode from 'vscode';

/** Messages from the webview. */
export type PanelMessage =
  | { kind: 'ready' }
  | { kind: 'nav'; target: 'next' | 'prev' | number | string }
  | { kind: 'open'; path?: string }
  | { kind: 'reveal'; block: number; target: number }
  | { kind: 'speak'; block?: number }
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
  | { kind: 'hop'; block: number; hop: number }
  | { kind: 'nextHop'; block: number }
  | { kind: 'prevHop'; block: number }
  | { kind: 'toggleSpotlight' }
  | { kind: 'playTrace'; block: number }
  | { kind: 'diagramNode'; block: number; node: string }
  | { kind: 'openRangeDiff'; block: number; path: string }
  | { kind: 'checkoutPin' }
  | { kind: 'returnFromPin' }
  | { kind: 'fetchPin' }
  | { kind: 'dismissPin' }
  | { kind: 'close' };

export class WalkthroughPanel implements vscode.WebviewViewProvider {
  static readonly viewId = 'nautilus.player';
  private view?: vscode.WebviewView;
  private lastModel: unknown;

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly onMessage: (msg: PanelMessage) => void,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view;
    const media = vscode.Uri.joinPath(this.extensionUri, 'media');
    view.webview.options = { enableScripts: true, localResourceRoots: [media] };
    const nonce = Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
    const css = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.css'));
    const js = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'panel.js'));
    // Loaded lazily by the panel, only when a step has a diagram.
    const mermaid = view.webview.asWebviewUri(vscode.Uri.joinPath(media, 'vendor', 'mermaid.min.js'));
    view.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${view.webview.cspSource} https: data:; style-src ${view.webview.cspSource} 'unsafe-inline'; font-src ${view.webview.cspSource} data:; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
</head>
<body data-mermaid="${mermaid}">
<div id="app"></div>
<script nonce="${nonce}" src="${js}"></script>
</body>
</html>`;
    view.webview.onDidReceiveMessage((m: PanelMessage) => this.onMessage(m));
    view.onDidChangeVisibility(() => {
      if (view.visible && this.lastModel) {
        void view.webview.postMessage({ kind: 'model', model: this.lastModel });
      }
    });
  }

  /** Lightweight message (e.g. caption updates) without a full re-render. */
  post(message: unknown): void {
    void this.view?.webview.postMessage(message);
  }

  render(model: unknown): void {
    this.lastModel = model;
    void this.view?.webview.postMessage({ kind: 'model', model });
  }

  reveal(): void {
    if (this.view) {
      this.view.show(true);
    } else {
      void vscode.commands.executeCommand(`${WalkthroughPanel.viewId}.focus`);
    }
  }
}
