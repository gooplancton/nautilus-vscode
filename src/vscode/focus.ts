import * as vscode from 'vscode';

/**
 * The "reading cursor": a second, stronger highlight inside the spotlight that
 * moves with the narration, so the learner can follow the explanation in code.
 *
 *  - lines: authored focus (`at` on a narration line), whole lines;
 *  - words: automatic focus, identifiers from the subtitle found in the
 *    spotlighted code.
 */
export class NarrationFocus implements vscode.Disposable {
  private readonly lineType = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
    borderWidth: '0 0 0 3px',
    borderStyle: 'solid',
    borderColor: new vscode.ThemeColor('editorCursor.foreground'),
    overviewRulerColor: new vscode.ThemeColor('editorCursor.foreground'),
    overviewRulerLane: vscode.OverviewRulerLane.Right,
  });
  private readonly wordType = vscode.window.createTextEditorDecorationType({
    backgroundColor: new vscode.ThemeColor('editor.findMatchHighlightBackground'),
    borderWidth: '1px',
    borderStyle: 'solid',
    borderColor: new vscode.ThemeColor('editor.findMatchBorder'),
    borderRadius: '2px',
  });
  private current?: { uri: string; ranges: vscode.Range[]; kind: 'lines' | 'words' };
  private enabled = true;

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.apply(false);
  }
  private readonly sub = vscode.window.onDidChangeVisibleTextEditors(() => this.apply(false));

  show(uri: vscode.Uri, ranges: vscode.Range[], kind: 'lines' | 'words'): void {
    this.current = ranges.length ? { uri: uri.toString(), ranges, kind } : undefined;
    this.apply(true);
  }

  clear(): void {
    if (this.current) {
      this.current = undefined;
      this.apply(false);
    }
  }

  private apply(reveal: boolean): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const mine = this.enabled && this.current && editor.document.uri.toString() === this.current.uri ? this.current : undefined;
      const ranges = (mine?.ranges ?? []).map((r) => editor.document.validateRange(r));
      editor.setDecorations(this.lineType, mine?.kind === 'lines' ? ranges : []);
      editor.setDecorations(this.wordType, mine?.kind === 'words' ? ranges : []);
      // Follow along: scroll only when the focus is off-screen.
      if (reveal && ranges.length && !editor.visibleRanges.some((v) => v.contains(ranges[0].start))) {
        editor.revealRange(ranges[0], vscode.TextEditorRevealType.InCenterIfOutsideViewport);
      }
    }
  }

  dispose(): void {
    this.lineType.dispose();
    this.wordType.dispose();
    this.sub.dispose();
  }
}

/**
 * Occurrences of each identifier group inside `within` (whole-word; for each
 * group the most specific alternative that is present; at most `perWord`
 * occurrences each), for the automatic focus.
 */
export function findWords(doc: vscode.TextDocument, within: vscode.Range, groups: string[][], perWord = 3): vscode.Range[] {
  const start = doc.offsetAt(within.start);
  const text = doc.getText(within);
  const out: vscode.Range[] = [];
  for (const group of groups) {
    for (const w of group) {
      const re = new RegExp(`(?<![\\w$])${escapeRegExp(w)}(?![\\w$])`, 'g');
      const hits = [...text.matchAll(re)].slice(0, perWord);
      for (const m of hits) {
        out.push(new vscode.Range(doc.positionAt(start + m.index!), doc.positionAt(start + m.index! + w.length)));
      }
      if (hits.length) {
        break;
      }
    }
  }
  return out;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
