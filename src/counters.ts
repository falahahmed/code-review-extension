/**
 * The two boxes in the corners of a review: changed lines (top right) and current block (bottom
 * right).
 *
 * VS Code has no API for this. Decorations accept CSS, though, and this one carries a nested rule
 * that draws the boxes on the editor's frame. If a future version drops support for that, the
 * boxes disappear and nothing else is affected.
 */
import * as vscode from 'vscode';
import { ReviewContent } from './reviewContent';
import { currentBlock, lineCounts } from './reviewDocument';

const BOX_STYLE = [
  'position:absolute', 'right:16px', 'z-index:30', 'padding:2px 10px', 'border-radius:3px',
  'font-size:12px', 'line-height:18px', 'white-space:pre', 'pointer-events:none',
  'color:var(--vscode-editorWidget-foreground)',
  'background:var(--vscode-editorWidget-background)',
  'border:1px solid var(--vscode-widget-border, var(--vscode-focusBorder))',
].join(';');

export class Counters implements vscode.Disposable {
  private readonly shown = new Map<vscode.TextEditor, { text: string; type: vscode.TextEditorDecorationType }>();
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly content: ReviewContent) {
    const updateAll = () => vscode.window.visibleTextEditors.forEach((editor) => this.update(editor));
    this.subscriptions = [
      content.onDidBecomeReady(updateAll),
      vscode.window.onDidChangeTextEditorSelection(({ textEditor }) => this.update(textEditor)),
      vscode.window.onDidChangeTextEditorVisibleRanges(({ textEditor }) => this.update(textEditor)),
      vscode.window.onDidChangeVisibleTextEditors((editors) => {
        for (const editor of this.shown.keys()) {
          if (!editors.includes(editor)) {
            this.hide(editor);
          }
        }
        updateAll();
      }),
    ];
  }

  private update(editor: vscode.TextEditor): void {
    const doc = this.content.get(editor.document);
    if (!doc?.blocks.length) {
      this.hide(editor);
      return;
    }
    const { added, removed } = lineCounts(doc);
    const total = added + removed;
    const lines = `${total} ${total === 1 ? 'line' : 'lines'}  +${added} \u2212${removed}`;
    const visible = editor.visibleRanges[0];
    const index = currentBlock(doc, editor.selection.active.line, visible?.start.line ?? 0, visible?.end.line ?? 0);
    const block = `Block ${index + 1} of ${doc.blocks.length}`;
    const text = `${lines}|${block}`;
    if (this.shown.get(editor)?.text !== text) {
      const type = vscode.window.createTextEditorDecorationType({
        textDecoration: `none;${box('before', 'top', lines)}${box('after', 'bottom', block)}`,
      });
      // On every line, because only lines on screen take part in the styling.
      editor.setDecorations(type, [new vscode.Range(0, 0, editor.document.lineCount, 0)]);
      this.hide(editor);
      this.shown.set(editor, { text, type });
    }
  }

  private hide(editor: vscode.TextEditor): void {
    this.shown.get(editor)?.type.dispose();
    this.shown.delete(editor);
  }

  dispose(): void {
    this.subscriptions.forEach((subscription) => subscription.dispose());
    [...this.shown.keys()].forEach((editor) => this.hide(editor));
  }
}

function box(element: 'before' | 'after', side: 'top' | 'bottom', text: string): string {
  return `.overflow-guard:has(&)::${element}{content:"${text}";${side}:10px;${BOX_STYLE}}`;
}
