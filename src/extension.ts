import * as path from 'path';
import * as vscode from 'vscode';
import { Actions, confirm } from './actions';
import { ReviewCodeLenses } from './codeLens';
import { Counters } from './counters';
import { Decorations } from './decorations';
import { GitNotFoundError, setGitPath } from './git';
import { History } from './history';
import { HistoryNode, HistoryTree } from './historyView';
import { Navigation } from './navigation';
import { ReviewContent } from './reviewContent';
import { blockAt } from './reviewDocument';
import { ReviewFile, ReviewModel, SCHEME, State, realPath } from './reviewModel';
import { createStatusBar } from './statusBar';
import { ReviewTree } from './treeView';

const STATE_MESSAGES: Partial<Record<State, string>> = {
  noGit: new GitNotFoundError().message,
  noRepo: 'This folder is not in a git repository, so there are no changes to review.',
  noFolder: 'Open a folder that contains a git repository to review its changes.',
  error: 'Git reported an error. See the "Review Changes" output channel.',
};

export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('Review Changes', { log: true });
  const model = new ReviewModel(log);
  const content = new ReviewContent(model);
  const storage = context.storageUri ?? vscode.Uri.joinPath(context.globalStorageUri, 'no-workspace');
  const history = new History(path.join(storage.fsPath, 'history'));
  const historyTree = new HistoryTree(history);
  const navigation = new Navigation(model, content, history);
  const actions = new Actions(model, navigation, history);

  const updateState = () => vscode.commands.executeCommand('setContext', 'reviewChanges.state', model.state);
  const readGitPath = () => {
    const value = vscode.workspace.getConfiguration('git').get<string | string[] | null>('path');
    setGitPath((Array.isArray(value) ? value[0] : value) ?? undefined);
  };
  readGitPath();

  /** Registers a command that reports why it cannot run instead of failing silently. */
  const command = (name: string, run: (...args: any[]) => Promise<void> | void) =>
    vscode.commands.registerCommand(`reviewChanges.${name}`, async (...args: unknown[]) => {
      try {
        if (model.state !== 'ready') {
          await model.refresh();
        }
        const problem = STATE_MESSAGES[model.state];
        if (problem) {
          void vscode.window.showWarningMessage(problem);
          return;
        }
        await run(...args);
      } catch (error) {
        log.error(error as Error);
        void vscode.window.showErrorMessage(`Review Changes: ${(error as Error).message}`);
      }
    });

  /** Commands get a tree node, a URI (editor title, CodeLens), or nothing (command palette). */
  const onFile = (run: (file: ReviewFile) => Promise<void> | void) => async (target?: unknown) => {
    if (target && typeof target === 'object' && 'file' in target) {
      const { root, diff } = (target as { file: ReviewFile }).file;
      const file = model.find(root, diff.path);
      return file && run(file);
    }
    const uri = target instanceof vscode.Uri ? target : vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme === 'file' && !model.fromUri(uri)) {
      await model.addRepoOf(uri.fsPath);
    }
    const file = uri && model.fromUri(uri);
    if (file) {
      return run(file);
    }
    void vscode.window.showInformationMessage(uri ? 'This file has no pending changes.' : 'Open a file first.');
  };

  const onBlock = (run: (file: ReviewFile, key: string) => Promise<void>) => async (uri?: vscode.Uri, key?: string) => {
    const editor = vscode.window.activeTextEditor;
    const target = uri ?? editor?.document.uri;
    const file = target?.scheme === SCHEME ? model.fromUri(target) : undefined;
    if (!file) {
      void vscode.window.showInformationMessage('Open the review of a file with pending changes first.');
      return;
    }
    const doc = editor && content.get(editor.document);
    const blockKey = key ?? (doc && editor && doc.blocks[blockAt(doc, editor.selection.active.line)]?.key);
    if (blockKey) {
      await run(file, blockKey);
    } else {
      void vscode.window.showInformationMessage('Put the cursor on an added or removed line first.');
    }
  };

  context.subscriptions.push(
    log,
    model,
    content,
    new Decorations(content),
    new Counters(content),
    new ReviewCodeLenses(model, content),
    new ReviewTree(model),
    createStatusBar(model),
    historyTree,
    model.onDidReload(() => {
      history.dropCommitted().catch((error) => log.error(error as Error));
    }),
    model.onDidChange(updateState),
    vscode.workspace.onDidChangeConfiguration((event) => {
      if (event.affectsConfiguration('git.path')) {
        readGitPath();
        model.schedule();
      }
    }),
    command('start', async () => {
      await vscode.commands.executeCommand('workbench.view.extension.reviewChanges');
      await navigation.start();
    }),
    command('undo', (target?: HistoryNode) => {
      const found = historyTree.resolve(target);
      // A history item that is gone must not undo the latest action instead.
      return target && !found ? undefined : actions.undo(found?.entry.id, found?.change);
    }),
    command('openFromHistory', (node) => historyTree.openFile(node)),
    command('compareSaved', (target: HistoryNode) => historyTree.compare(target)),
    command('removeFromHistory', async (target?: HistoryNode) => {
      const found = historyTree.resolve(target);
      if (found) {
        await history.remove(found.entry, found.change);
      }
    }),
    command('clearHistory', async () => {
      if (await confirm('Clear the review history?', 'Rejected changes can then no longer be brought back.', 'Clear History')) {
        await history.clear();
      }
    }),
    command('openReview', onFile((file) => navigation.open(file))),
    command('acceptBlock', onBlock((file, key) => actions.acceptBlock(file, key))),
    command('rejectBlock', onBlock((file, key) => actions.rejectBlock(file, key))),
    command('acceptFile', onFile((file) => actions.acceptFile(file))),
    command('rejectFile', onFile((file) => actions.rejectFile(file))),
    command('acceptAll', () => actions.acceptAll()),
    command('rejectAll', () => actions.rejectAll()),
    command('nextBlock', () => navigation.moveBlock(1)),
    command('previousBlock', () => navigation.moveBlock(-1)),
    command('nextFile', () => navigation.moveFile(1)),
    command('previousFile', () => navigation.moveFile(-1)),
    command('openFile', onFile(async (file) => {
      if (file.diff.kind === 'deleted') {
        void vscode.window.showInformationMessage('This file was deleted.');
        return;
      }
      await vscode.commands.executeCommand('vscode.open', vscode.Uri.file(realPath(file)));
    })),
    command('refresh', () => model.refresh()),
  );
  void updateState();
  // Inside the queue, so that no action runs before the history is there.
  model.exclusive(() => history.load()).catch((error) => log.error(error as Error));
  model.refresh().catch((error) => log.error(error as Error));
}
