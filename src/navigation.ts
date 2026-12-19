/** Opening reviews and moving between blocks and files. */
import * as vscode from 'vscode';
import { History } from './history';
import { ReviewContent } from './reviewContent';
import { DocBlock, ReviewDocument } from './reviewDocument';
import { ReviewFile, ReviewModel, SCHEME, canonicalPath, compareFiles, realPath, reviewUri } from './reviewModel';

export class Navigation {
  constructor(
    private readonly model: ReviewModel,
    private readonly content: ReviewContent,
    private readonly history: History,
  ) {}

  async open(file: ReviewFile, block = 0): Promise<void> {
    let document = await vscode.workspace.openTextDocument(reviewUri(file));
    const target = canonicalPath(realPath(file));
    const real = vscode.workspace.textDocuments.find(
      (d) => d.uri.scheme === 'file' && canonicalPath(d.uri.fsPath) === target,
    );
    if (real && real.languageId !== document.languageId) {
      document = await vscode.languages.setTextDocumentLanguage(document, real.languageId);
    }
    const doc = await this.content.sync(document);
    const existing = vscode.window.visibleTextEditors.find((e) => e.document.uri.scheme === SCHEME);
    const editor = await vscode.window.showTextDocument(document, {
      preview: true,
      viewColumn: existing?.viewColumn,
    });
    if (doc) {
      reveal(editor, doc, block);
    }
  }

  async moveBlock(step: 1 | -1): Promise<void> {
    const editor = vscode.window.activeTextEditor;
    const doc = editor && this.content.get(editor.document);
    if (!editor || !doc) {
      return this.start();
    }
    if (!doc.blocks.length) {
      return;
    }
    const line = editor.selection.active.line;
    const index = step === 1
      ? doc.blocks.findIndex((block) => block.startLine > line)
      : doc.blocks.findLastIndex((block) => block.endLine < line);
    // Past either end, start over in the same file.
    reveal(editor, doc, index >= 0 ? index : step === 1 ? 0 : doc.blocks.length - 1);
  }

  async moveFile(step: 1 | -1): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme !== SCHEME) {
      return this.start();
    }
    const next = this.neighbour(uri, step);
    if (next) {
      await this.open(next);
    } else {
      this.announceDone();
    }
  }

  /** Opens the active file's review if it has one, otherwise the first pending file. */
  async start(): Promise<void> {
    const uri = vscode.window.activeTextEditor?.document.uri;
    const current = uri && this.model.fromUri(uri);
    const pending = this.model.pending;
    const file = current && pending.includes(current) ? current : pending[0];
    if (file) {
      await this.open(file);
    } else {
      this.announceDone();
    }
  }

  /** After an action on `uri`: go to the block that took its place, or to the next file. */
  async advance(uri: vscode.Uri, block: number): Promise<void> {
    const pending = this.model.pending;
    const editor = vscode.window.visibleTextEditors.find((e) => e.document.uri.toString() === uri.toString());
    const file = this.model.fromUri(uri);
    if (editor && file && pending.includes(file)) {
      await this.open(file, block < file.diff.blocks.length ? block : 0);
      return;
    }
    const next = this.neighbour(uri, 1);
    if (editor && next) {
      await this.open(next);
    }
    await this.closeFinished();
    if (!next) {
      this.announceDone();
    }
  }

  async closeFinished(): Promise<void> {
    const tabs = vscode.window.tabGroups.all.flatMap((group) => group.tabs).filter((tab) =>
      tab.input instanceof vscode.TabInputText &&
      tab.input.uri.scheme === SCHEME &&
      !this.model.fromUri(tab.input.uri));
    if (tabs.length) {
      await vscode.window.tabGroups.close(tabs, true);
    }
  }

  announceDone(): void {
    const conflicts = this.model.files.length - this.model.pending.length;
    const message = conflicts
      ? `All changes reviewed, except ${conflicts} ${conflicts === 1 ? 'file' : 'files'} with merge conflicts.`
      : 'All changes reviewed';
    // The review is closed now, so its undo key no longer works.
    const buttons = this.history.entries.length ? ['Undo Last Action'] : [];
    void vscode.window.showInformationMessage(message, ...buttons).then((button) => {
      if (button) {
        void vscode.commands.executeCommand('reviewChanges.undo');
      }
    });
  }

  /** The next or previous pending file, wrapping around. The current one may be gone already. */
  private neighbour(uri: vscode.Uri, step: 1 | -1): ReviewFile | undefined {
    const { root, path } = JSON.parse(uri.query) as { root: string; path: string };
    const current = { root, diff: { path } } as ReviewFile;
    const pending = this.model.pending;
    return step === 1
      ? pending.find((file) => compareFiles(file, current) > 0) ?? pending[0]
      : pending.findLast((file) => compareFiles(file, current) < 0) ?? pending[pending.length - 1];
  }
}

function reveal(editor: vscode.TextEditor, doc: ReviewDocument, index: number): void {
  const block = doc.blocks[index] as DocBlock | undefined;
  const start = new vscode.Position(block?.startLine ?? 0, 0);
  editor.selection = new vscode.Selection(start, start);
  editor.revealRange(
    new vscode.Range(start, new vscode.Position(block?.endLine ?? 0, 0)),
    vscode.TextEditorRevealType.InCenterIfOutsideViewport,
  );
}
