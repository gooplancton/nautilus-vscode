import * as vscode from 'vscode';

/** Editor group of the player tab, when it is in the editor area. */
let playerColumn: vscode.ViewColumn | undefined;

export function setPlayerColumn(column: vscode.ViewColumn | undefined): void {
  playerColumn = column;
}

/** Where Nautilus opens code: the first group, unless the player sits there. */
export function codeColumn(): vscode.ViewColumn {
  return playerColumn === vscode.ViewColumn.One ? vscode.ViewColumn.Two : vscode.ViewColumn.One;
}
