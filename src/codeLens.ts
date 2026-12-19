import * as vscode from 'vscode';
import { ReviewContent } from './reviewContent';
import { ReviewModel, SCHEME, isPending } from './reviewModel';

export class ReviewCodeLenses implements vscode.CodeLensProvider, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeCodeLenses = this.changeEmitter.event;
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly model: ReviewModel, private readonly content: ReviewContent) {
    this.subscriptions = [
      vscode.languages.registerCodeLensProvider({ scheme: SCHEME }, this),
      content.onDidBecomeReady(() => this.changeEmitter.fire()),
    ];
  }

  provideCodeLenses(document: vscode.TextDocument): vscode.CodeLens[] {
    const doc = this.content.get(document);
    const file = this.model.fromUri(document.uri);
    if (!doc || !file) {
      return [];
    }
    const lens = (line: number, title: string, command: string, ...args: unknown[]) =>
      new vscode.CodeLens(new vscode.Range(line, 0, line, 0), {
        title, command: `reviewChanges.${command}`, arguments: [document.uri, ...args],
      });
    if (!doc.blocks.length) {
      if (!isPending(file)) {
        return [lens(0, 'Open file', 'openFile')];
      }
      return [
        lens(0, '✓ Accept file', 'acceptFile'),
        ...(file.diff.kind === 'submodule' ? [] : [lens(0, '✗ Reject file', 'rejectFile')]),
      ];
    }
    return doc.blocks.flatMap((block) => [
      lens(block.startLine, '✓ Accept block', 'acceptBlock', block.key),
      lens(block.startLine, '✗ Reject block', 'rejectBlock', block.key),
    ]);
  }

  dispose(): void {
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.changeEmitter.dispose();
  }
}
