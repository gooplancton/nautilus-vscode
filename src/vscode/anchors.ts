import * as path from 'node:path';
import * as vscode from 'vscode';
import { Location } from '../core/schema';

export interface ResolvedLocation {
  location: Location;
  uri: vscode.Uri;
  range: vscode.Range;
  /** Which anchor actually matched. */
  resolvedBy: 'symbol' | 'match' | 'lines' | 'file';
  /** Set when a preferred anchor failed and we fell back (code probably drifted). */
  warning?: string;
}

export function workspaceRoot(): vscode.Uri | undefined {
  return vscode.workspace.workspaceFolders?.[0]?.uri;
}

export function toUri(p: string): vscode.Uri {
  if (path.isAbsolute(p)) {
    return vscode.Uri.file(p);
  }
  const root = workspaceRoot();
  if (!root) {
    throw new Error('Open a folder/workspace first: walkthrough paths are workspace-relative.');
  }
  return vscode.Uri.joinPath(root, p);
}

export function toRelative(uri: vscode.Uri): string {
  return vscode.workspace.asRelativePath(uri, false);
}

/**
 * @param within search `match` inside this range first (narration focus
 *   points inside the spotlighted section; short snippets stay unambiguous).
 */
export async function resolveLocation(loc: Location, within?: vscode.Range, at?: vscode.Uri): Promise<ResolvedLocation> {
  const uri = at ?? toUri(loc.path);
  let doc: vscode.TextDocument;
  try {
    doc = await vscode.workspace.openTextDocument(uri);
  } catch {
    throw new Error(uri.scheme === 'file' ? `File not found: ${loc.path}` : `${loc.path} doesn't exist in that version`);
  }
  const problems: string[] = [];
  const lastLine = doc.lineCount - 1;
  const wholeLines = (a: number, b: number) =>
    new vscode.Range(a, 0, b, doc.lineAt(Math.min(b, lastLine)).range.end.character);

  if (loc.symbol && uri.scheme !== 'file') {
    problems.push(`symbols can't be looked up in an old version of the file; use match or lines`);
  } else if (loc.symbol) {
    const range = await findSymbol(uri, loc.symbol);
    if (range) {
      return { location: loc, uri, range: wholeLines(range.start.line, range.end.line), resolvedBy: 'symbol' };
    }
    problems.push(`symbol "${loc.symbol}" not found`);
  }

  if (loc.match) {
    const text = doc.getText();
    const scoped = within ? text.indexOf(loc.match, doc.offsetAt(doc.validateRange(within).start)) : -1;
    const at = scoped >= 0 && scoped <= doc.offsetAt(doc.validateRange(within!).end) ? scoped : text.indexOf(loc.match);
    if (at >= 0) {
      const start = doc.positionAt(at).line;
      let end = doc.positionAt(at + loc.match.length).line;
      if (loc.endMatch) {
        const endAt = text.indexOf(loc.endMatch, at + loc.match.length);
        if (endAt >= 0) {
          end = doc.positionAt(endAt + loc.endMatch.length).line;
        } else {
          problems.push(`endMatch "${truncate(loc.endMatch)}" not found`);
        }
      } else if (loc.lines) {
        // Keep the authored span length, re-based onto where the text is now.
        end = Math.min(lastLine, start + (loc.lines[1] - loc.lines[0]));
      }
      return withWarning({ location: loc, uri, range: wholeLines(start, end), resolvedBy: 'match' }, problems);
    }
    problems.push(`text "${truncate(loc.match)}" not found`);
  }

  if (loc.lines) {
    const a = clamp(loc.lines[0] - 1, 0, lastLine);
    const b = clamp(loc.lines[1] - 1, a, lastLine);
    return withWarning({ location: loc, uri, range: wholeLines(a, b), resolvedBy: 'lines' }, problems);
  }

  return withWarning({ location: loc, uri, range: wholeLines(0, lastLine), resolvedBy: 'file' }, problems);
}

function withWarning(r: ResolvedLocation, problems: string[]): ResolvedLocation {
  if (problems.length) {
    r.warning = `Anchor drifted (${problems.join('; ')}); fell back to ${r.resolvedBy}.`;
  }
  return r;
}

/**
 * Find a symbol by dotted path ("Outer.inner.method") using the language
 * server. Language servers may need a moment after a file is opened, so retry
 * briefly when no symbols are returned at all.
 */
async function findSymbol(uri: vscode.Uri, dotted: string): Promise<vscode.Range | undefined> {
  const parts = dotted.split('.').filter(Boolean);
  for (let attempt = 0; attempt < 6; attempt++) {
    const symbols = await vscode.commands.executeCommand<(vscode.DocumentSymbol | vscode.SymbolInformation)[] | undefined>(
      'vscode.executeDocumentSymbolProvider',
      uri,
    );
    if (symbols && symbols.length > 0) {
      if (!('children' in symbols[0])) {
        // Flat SymbolInformation: match on last segment (+ container if given).
        const flat = symbols as vscode.SymbolInformation[];
        const name = parts[parts.length - 1];
        const container = parts.length > 1 ? parts[parts.length - 2] : undefined;
        const hit = flat.find((s) => norm(s.name) === name && (!container || norm(s.containerName) === container));
        return hit?.location.range;
      }
      return findInTree(symbols as vscode.DocumentSymbol[], parts)?.range;
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  return undefined;
}

function findInTree(roots: vscode.DocumentSymbol[], parts: string[]): vscode.DocumentSymbol | undefined {
  // Exact path from any depth: find first segment anywhere, then descend.
  const queue = [...roots];
  while (queue.length) {
    const node = queue.shift()!;
    if (norm(node.name) === parts[0]) {
      let cur: vscode.DocumentSymbol | undefined = node;
      for (const p of parts.slice(1)) {
        cur = cur?.children.find((c) => norm(c.name) === p);
      }
      if (cur) {
        return cur;
      }
    }
    queue.push(...node.children);
  }
  return undefined;
}

/** Language servers decorate names: "submit()", "submit(order)", "'route' callback". Normalise. */
function norm(name: string): string {
  return name.replace(/\(.*$/, '').replace(/^['"`]|['"`]$/g, '').trim();
}

function clamp(n: number, lo: number, hi: number): number {
  return Math.max(lo, Math.min(hi, n));
}

function truncate(s: string): string {
  return s.length > 40 ? `${s.slice(0, 37)}…` : s;
}

/** A whole-line location from 1-based lines, in any document (e.g. a file at an old commit). */
export function linesAt(uri: vscode.Uri, path: string, [a, b]: [number, number]): ResolvedLocation {
  return { location: { path, lines: [a, b] }, uri, range: new vscode.Range(a - 1, 0, b - 1, Number.MAX_SAFE_INTEGER), resolvedBy: 'lines' };
}
