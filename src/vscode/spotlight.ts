import * as vscode from 'vscode';
import { codeColumn } from './columns';
import { ResolvedLocation } from './anchors';
import { COLORS, HighlightColor } from '../core/schema';

interface FileDecorations {
  dimRanges: vscode.Range[];
  dimOpacity: number;
  focusRanges: vscode.Range[];
  /** The area under discussion: kept bright (not dimmed), marked with a thin bar. */
  areaRanges: vscode.Range[];
  /** Color of each focus range (same order). */
  colors: HighlightColor[];
  notes: { range: vscode.Range; text: string }[];
}

const RULER: Record<HighlightColor, string> = {
  focus: 'focusBorder',
  added: 'editorOverviewRuler.addedForeground',
  removed: 'editorOverviewRuler.deletedForeground',
  warning: 'editorOverviewRuler.warningForeground',
  info: 'editorOverviewRuler.infoForeground',
};

/**
 * Editor decorations for spotlight / highlight blocks. Decorations are kept
 * per file and re-applied whenever editors become visible, so switching tabs
 * and coming back keeps the spotlight.
 */
export class Spotlight implements vscode.Disposable {
  /** Tinted backgrounds, one type per named color (no bar: a whole-line border is drawn over the text). */
  private readonly colorTypes = new Map<HighlightColor, vscode.TextEditorDecorationType>(
    COLORS.map((c) => [
      c,
      vscode.window.createTextEditorDecorationType({
        isWholeLine: true,
        backgroundColor: new vscode.ThemeColor(`nautilus.highlight.${c}`),
        overviewRulerColor: new vscode.ThemeColor(RULER[c]),
        overviewRulerLane: vscode.OverviewRulerLane.Full,
      }),
    ]),
  );
  private readonly noteType = vscode.window.createTextEditorDecorationType({});
  /** The area: no tint (the text stays readable for the highlights inside it), a bar on the left. */
  private readonly areaType = vscode.window.createTextEditorDecorationType({
    isWholeLine: true,
    borderWidth: '0 0 0 2px',
    borderStyle: 'solid',
    borderColor: new vscode.ThemeColor('focusBorder'),
    overviewRulerColor: new vscode.ThemeColor('focusBorder'),
    overviewRulerLane: vscode.OverviewRulerLane.Left,
  });
  /** One dim type per opacity value (opacity is fixed at type creation). */
  private readonly dimTypes = new Map<number, vscode.TextEditorDecorationType>();
  private files = new Map<string, FileDecorations>();
  /** Temporarily off (to look around): decorations are kept but not drawn. */
  private enabled = true;

  /** Something is spotlighted or highlighted. */
  get hasFocus(): boolean {
    return [...this.files.values()].some((f) => f.focusRanges.length > 0 || f.areaRanges.length > 0);
  }

  get isEnabled(): boolean {
    return this.enabled;
  }

  setEnabled(on: boolean): void {
    this.enabled = on;
    this.applyAll();
  }
  private readonly subs: vscode.Disposable[] = [];

  constructor() {
    this.subs.push(
      vscode.window.onDidChangeVisibleTextEditors(() => this.applyAll()),
    );
  }

  clear(): void {
    this.files.clear();
    this.applyAll();
  }

  /** Dim everything in the files of `targets` except the target ranges. */
  spotlight(targets: ResolvedLocation[], dim: number, note?: string, color: HighlightColor = 'focus'): void {
    for (const [i, t] of targets.entries()) {
      const f = this.file(t.uri);
      f.dimOpacity = dim;
      f.focusRanges.push(t.range);
      f.colors.push(color);
      if (i === 0 && note) {
        f.notes.push({ range: t.range, text: note });
      }
    }
    for (const [key, f] of this.files) {
      if (f.focusRanges.length && targets.some((t) => t.uri.toString() === key)) {
        f.dimRanges = complement([...f.focusRanges, ...f.areaRanges]);
      }
    }
    this.applyAll();
  }

  /** Mark targets (each with its own note; color "area" marks the area under discussion); with `dim`, also dim the rest of their files. */
  highlight(targets: { loc: ResolvedLocation; note?: string; color?: HighlightColor | 'area' }[], dim?: number): void {
    for (const { loc, note, color } of targets) {
      const f = this.file(loc.uri);
      if (color === 'area') {
        f.areaRanges.push(loc.range);
      } else {
        f.focusRanges.push(loc.range);
        f.colors.push(color ?? 'focus');
      }
      if (dim !== undefined) {
        f.dimOpacity = dim;
      }
      if (note) {
        f.notes.push({ range: loc.range, text: note });
      }
    }
    if (dim !== undefined) {
      for (const { loc } of targets) {
        const f = this.file(loc.uri);
        f.dimRanges = complement([...f.focusRanges, ...f.areaRanges]);
      }
    }
    this.applyAll();
  }

  /** Dim the rest of a file even if nothing in it is highlighted (e.g. the other side of a diff). */
  dimFile(uri: vscode.Uri, dim: number): void {
    const f = this.file(uri);
    f.dimOpacity = dim;
    f.dimRanges = complement([...f.focusRanges, ...f.areaRanges]);
    this.applyAll();
  }

  async reveal(loc: ResolvedLocation, preserveFocus = true): Promise<void> {
    const editor = await vscode.window.showTextDocument(loc.uri, {
      preview: false,
      preserveFocus,
      viewColumn: codeColumn(),
    });
    const lines = loc.range.end.line - loc.range.start.line;
    const visible = editor.visibleRanges[0];
    const fits = visible ? lines < visible.end.line - visible.start.line - 2 : true;
    editor.revealRange(loc.range, fits ? vscode.TextEditorRevealType.InCenter : vscode.TextEditorRevealType.AtTop);
    editor.selection = new vscode.Selection(loc.range.start, loc.range.start);
    this.applyAll();
  }

  private file(uri: vscode.Uri): FileDecorations {
    const k = uri.toString();
    let f = this.files.get(k);
    if (!f) {
      f = { dimRanges: [], dimOpacity: 0.3, focusRanges: [], areaRanges: [], colors: [], notes: [] };
      this.files.set(k, f);
    }
    return f;
  }

  private dimType(opacity: number): vscode.TextEditorDecorationType {
    const rounded = round(opacity);
    let t = this.dimTypes.get(rounded);
    if (!t) {
      t = vscode.window.createTextEditorDecorationType({ opacity: String(rounded) });
      this.dimTypes.set(rounded, t);
    }
    return t;
  }

  private applyAll(): void {
    for (const editor of vscode.window.visibleTextEditors) {
      const doc = editor.document;
      const f = this.enabled ? this.files.get(doc.uri.toString()) : undefined;
      const fit = (r: vscode.Range) => doc.validateRange(r);
      if (f?.dimRanges.length) {
        this.dimType(f.dimOpacity); // make sure the type exists
      }
      for (const [op, type] of this.dimTypes) {
        editor.setDecorations(type, f && round(f.dimOpacity) === op ? f.dimRanges.map(fit) : []);
      }
      for (const [color, type] of this.colorTypes) {
        editor.setDecorations(type, (f?.focusRanges ?? []).filter((_, i) => f!.colors[i] === color).map(fit));
      }
      editor.setDecorations(this.areaType, (f?.areaRanges ?? []).map(fit));
      editor.setDecorations(
        this.noteType,
        (f?.notes ?? []).map((n) => {
          const line = Math.min(n.range.start.line, doc.lineCount - 1);
          const end = doc.lineAt(line).range.end;
          return {
            range: new vscode.Range(end, end),
            renderOptions: {
              after: {
                contentText: `◀ ${n.text}`,
                color: new vscode.ThemeColor('editorCodeLens.foreground'),
                fontStyle: 'italic',
                margin: '0 0 0 2em',
              },
            },
          };
        }),
      );
    }
  }

  dispose(): void {
    this.colorTypes.forEach((t) => t.dispose());
    this.noteType.dispose();
    this.areaType.dispose();
    for (const t of this.dimTypes.values()) {
      t.dispose();
    }
    this.subs.forEach((d) => d.dispose());
  }
}

/** Whole-line ranges covering everything outside `focus`. */
function complement(focus: vscode.Range[]): vscode.Range[] {
  const sorted = [...focus].sort((a, b) => a.start.line - b.start.line);
  const out: vscode.Range[] = [];
  let next = 0;
  for (const r of sorted) {
    if (r.start.line > next) {
      out.push(new vscode.Range(next, 0, r.start.line - 1, Number.MAX_SAFE_INTEGER));
    }
    next = Math.max(next, r.end.line + 1);
  }
  out.push(new vscode.Range(next, 0, Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER));
  return out;
}

function round(n: number): number {
  return Math.round(n * 100) / 100;
}

