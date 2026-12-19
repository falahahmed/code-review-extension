/** Serves review documents to the editor and keeps the open ones up to date. */
import * as vscode from 'vscode';
import { readIndexFile } from './git';
import {
  OutdatedDiffError, ReviewDocument, buildReviewDocument, needsIndexContent, noticeDocument,
} from './reviewDocument';
import { ReviewModel, SCHEME } from './reviewModel';

const SYNC_TIMEOUT_MS = 3000;

export class ReviewContent implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly built = new Map<string, ReviewDocument>();
  private readonly contentEmitter = new vscode.EventEmitter<vscode.Uri>();
  readonly onDidChange = this.contentEmitter.event;
  /** Fires when an open document shows its latest content. */
  private readonly readyEmitter = new vscode.EventEmitter<vscode.TextDocument>();
  readonly onDidBecomeReady = this.readyEmitter.event;
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly model: ReviewModel) {
    this.subscriptions = [
      vscode.workspace.registerTextDocumentContentProvider(SCHEME, this),
      model.onDidChange(() => {
        for (const document of vscode.workspace.textDocuments) {
          if (document.uri.scheme === SCHEME) {
            void this.update(document);
          }
        }
      }),
      vscode.workspace.onDidChangeTextDocument(({ document }) => this.announce(document)),
      vscode.workspace.onDidCloseTextDocument(({ uri }) => this.built.delete(uri.toString())),
    ];
  }

  async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
    return (await this.build(uri)).text;
  }

  /** The review document behind an editor document, once the editor really shows that content. */
  get(document: vscode.TextDocument): ReviewDocument | undefined {
    if (document.uri.scheme !== SCHEME) {
      return undefined;
    }
    const doc = this.built.get(document.uri.toString());
    return doc && document.getText().replace(/\r\n/g, '\n') === doc.text ? doc : undefined;
  }

  /** Brings a document up to date and waits until the editor shows it. */
  async sync(document: vscode.TextDocument): Promise<ReviewDocument | undefined> {
    await this.update(document);
    const current = this.get(document);
    if (current) {
      return current;
    }
    return new Promise((resolve) => {
      const finish = () => {
        clearTimeout(timer);
        listener.dispose();
        resolve(this.get(document));
      };
      const timer = setTimeout(finish, SYNC_TIMEOUT_MS);
      const listener = this.onDidBecomeReady((ready) => {
        if (ready === document) {
          finish();
        }
      });
    });
  }

  private async update(document: vscode.TextDocument): Promise<void> {
    const key = document.uri.toString();
    const before = this.built.get(key);
    const after = await this.build(document.uri);
    if (before !== after) {
      this.contentEmitter.fire(document.uri);
    }
    // Line numbers and blocks can change while the text stays the same.
    this.announce(document);
  }

  private announce(document: vscode.TextDocument): void {
    if (this.get(document)) {
      this.readyEmitter.fire(document);
    }
  }

  private async build(uri: vscode.Uri): Promise<ReviewDocument> {
    const key = uri.toString();
    const file = this.model.fromUri(uri);
    const previous = this.built.get(key);
    if (previous && previous.fingerprint === (file?.diff.fingerprint ?? '')) {
      return previous;
    }
    let doc: ReviewDocument;
    if (!file) {
      doc = noticeDocument('No pending changes in this file.');
    } else {
      try {
        const index = needsIndexContent(file.diff) ? await readIndexFile(file.root, file.diff.path) : undefined;
        doc = buildReviewDocument(file.diff, index);
      } catch (error) {
        // Staged or edited since the diff was read. The next refresh shows the new state.
        this.model.schedule();
        doc = noticeDocument(
          error instanceof OutdatedDiffError ? 'Refreshing…' : `This file cannot be shown.\n\n${(error as Error).message}`,
          'outdated',
        );
      }
    }
    this.built.set(key, doc);
    return doc;
  }

  dispose(): void {
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.contentEmitter.dispose();
    this.readyEmitter.dispose();
  }
}
