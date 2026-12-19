/** Colours, +/- markers and real line numbers for review documents. */
import * as vscode from 'vscode';
import { LineKind } from './diffParser';
import { ReviewContent } from './reviewContent';
import { DocLine } from './reviewDocument';
import { SCHEME } from './reviewModel';

const MARKERS: Record<LineKind, string> = { add: '+', del: '-', context: ' ' };

export class Decorations implements vscode.Disposable {
  private readonly types: Record<LineKind, vscode.TextEditorDecorationType>;
  /** Editor columns whose built-in line numbers we turned off. */
  private readonly changedColumns = new Set<vscode.ViewColumn>();
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly content: ReviewContent) {
    const line = (name: string) => vscode.window.createTextEditorDecorationType({
      isWholeLine: true,
      backgroundColor: new vscode.ThemeColor(`reviewChanges.${name}LineBackground`),
      overviewRulerColor: new vscode.ThemeColor(`reviewChanges.${name}MarkerForeground`),
      overviewRulerLane: vscode.OverviewRulerLane.Full,
      before: { color: new vscode.ThemeColor(`reviewChanges.${name}MarkerForeground`) },
      after: { color: new vscode.ThemeColor('reviewChanges.lineNumberForeground') },
    });
    this.types = {
      add: line('added'),
      del: line('removed'),
      context: vscode.window.createTextEditorDecorationType({
        before: { color: new vscode.ThemeColor('reviewChanges.lineNumberForeground') },
      }),
    };
    this.subscriptions = [
      ...Object.values(this.types),
      content.onDidBecomeReady((document) => {
        vscode.window.visibleTextEditors.filter((e) => e.document === document).forEach((e) => this.decorate(e));
      }),
      vscode.window.onDidChangeVisibleTextEditors((editors) => this.onEditorsChanged(editors)),
    ];
    this.onEditorsChanged(vscode.window.visibleTextEditors);
  }

  private onEditorsChanged(editors: readonly vscode.TextEditor[]): void {
    for (const editor of editors) {
      if (editor.document.uri.scheme === SCHEME) {
        this.decorate(editor);
      } else if (editor.viewColumn !== undefined && this.changedColumns.delete(editor.viewColumn)) {
        // VS Code reuses the editor for the next file, and would keep the numbers hidden there.
        editor.options = { ...editor.options, lineNumbers: configuredLineNumbers(editor.document) };
      }
    }
  }

  private decorate(editor: vscode.TextEditor): void {
    // These numbers would count removed lines too; the real ones are drawn as decorations.
    if (editor.viewColumn !== undefined) {
      this.changedColumns.add(editor.viewColumn);
    }
    if (editor.options.lineNumbers !== vscode.TextEditorLineNumbersStyle.Off) {
      editor.options = { ...editor.options, lineNumbers: vscode.TextEditorLineNumbersStyle.Off };
    }
    const doc = this.content.get(editor.document);
    if (!doc) {
      return; // The text is about to be replaced; `onDidBecomeReady` follows.
    }
    const width = String(doc.lines.reduce((max, l) => Math.max(max, l.oldLine ?? 0, l.newLine ?? 0), 0)).length;
    const options: Record<LineKind, vscode.DecorationOptions[]> = { add: [], del: [], context: [] };
    doc.lines.forEach((line, i) => {
      const end = editor.document.lineAt(i).range.end;
      options[line.kind].push({
        range: new vscode.Range(new vscode.Position(i, 0), end),
        renderOptions: {
          before: { contentText: gutterText(line, width) },
          after: line.note ? { contentText: `\u00a0\u00a0${line.note}` } : undefined,
        },
      });
    });
    for (const kind of ['add', 'del', 'context'] as const) {
      editor.setDecorations(this.types[kind], options[kind]);
    }
  }

  dispose(): void {
    this.subscriptions.forEach((subscription) => subscription.dispose());
  }
}

function gutterText(line: DocLine, width: number): string {
  const number = (value: number | undefined) => String(value ?? '').padStart(width);
  const text = `${number(line.oldLine)} ${number(line.newLine)} ${MARKERS[line.kind]} `;
  return text.replace(/ /g, '\u00a0'); // Ordinary spaces would collapse.
}

function configuredLineNumbers(document: vscode.TextDocument): vscode.TextEditorLineNumbersStyle {
  switch (vscode.workspace.getConfiguration('editor', document).get<string>('lineNumbers')) {
    case 'off': return vscode.TextEditorLineNumbersStyle.Off;
    case 'relative': return vscode.TextEditorLineNumbersStyle.Relative;
    // "interval" has no counterpart in VS Code 1.85.
    default: return vscode.TextEditorLineNumbersStyle.On;
  }
}
