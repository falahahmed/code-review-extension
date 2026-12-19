/** The History section in the sidebar, and comparing a file with a saved copy. */
import * as path from 'path';
import * as vscode from 'vscode';
import { decodeText } from './diffParser';
import { Change, History, HistoryEntry } from './history';

const SAVED_SCHEME = 'review-changes-saved';

/** One file of an action that covered several. */
export interface FileNode {
  entry: HistoryEntry;
  change: Change;
}

export type HistoryNode = HistoryEntry | FileNode;

export class HistoryTree implements vscode.TreeDataProvider<HistoryNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly subscriptions: vscode.Disposable[];

  constructor(private readonly history: History) {
    history.onChange = () => this.changeEmitter.fire();
    this.subscriptions = [
      vscode.window.registerTreeDataProvider('reviewChanges.history', this),
      vscode.workspace.registerTextDocumentContentProvider(SAVED_SCHEME, {
        provideTextDocumentContent: async (uri) => {
          const { id, root, path: name } = JSON.parse(uri.query) as { id: string; root: string; path: string };
          const entry = history.entries.find((e) => e.id === id);
          const change = entry?.changes.find((c) => c.root === root && c.path === name);
          const content = change && (await history.savedContent(change));
          return content ? decodeText(content.toString('latin1')) : '';
        },
      }),
      this.changeEmitter,
    ];
  }

  getChildren(node?: HistoryNode): HistoryNode[] {
    if (!node) {
      return this.history.entries;
    }
    return 'entry' in node ? [] : node.changes.map((change) => ({ entry: node, change }));
  }

  getTreeItem(node: HistoryNode): vscode.TreeItem {
    if ('entry' in node) {
      const { entry, change } = node;
      const item = new vscode.TreeItem(vscode.Uri.file(path.join(change.root, change.path)));
      const folder = path.dirname(change.path);
      item.id = [entry.id, change.root, change.path].join('\0');
      item.description = folder === '.' ? undefined : folder;
      item.contextValue = isComparable(change) ? 'file comparable' : 'file';
      item.command = openCommand(node);
      return item;
    }
    const entry = node;
    const { action, scope, changes } = entry;
    const verb = action === 'accept' ? 'Accepted' : 'Rejected';
    const item = new vscode.TreeItem(`${verb} ${scope === 'all' ? 'all files' : scope}`);
    const time = new Date(entry.time);
    const when = time.toDateString() === new Date().toDateString()
      ? time.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
      : time.toLocaleDateString([], { day: 'numeric', month: 'short' });
    item.id = entry.id;
    item.description = scope === 'all' ? when : `${path.basename(changes[0].path)} · ${when}`;
    item.tooltip = [time.toLocaleString(), ...changes.slice(0, 20).map((change) => change.path)].join('\n');
    item.iconPath = new vscode.ThemeIcon(action === 'accept' ? 'check' : 'close');
    if (scope === 'all') {
      item.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
    } else {
      item.command = openCommand(entry);
    }
    item.contextValue = scope !== 'all' && isComparable(changes[0]) ? 'comparable' : 'entry';
    return item;
  }

  /** The current state of a clicked item, or undefined when it is gone. */
  resolve(target: HistoryNode | undefined): { entry: HistoryEntry; change?: Change } | undefined {
    const [id, clicked] = target && 'entry' in target ? [target.entry.id, target.change] : [target?.id];
    const entry = this.history.entries.find((e) => e.id === id);
    const change = clicked && entry?.changes.find((c) => c.root === clicked.root && c.path === clicked.path);
    return entry && (!clicked || change) ? { entry, change } : undefined;
  }

  /** Opens the file of a history item, or its saved version when it is no longer on disk. */
  async openFile(node: HistoryNode | undefined): Promise<void> {
    if (!node) {
      return;
    }
    const [entry, changes] = 'entry' in node ? [node.entry, [node.change]] : [node, node.changes];
    for (const change of changes) {
      const real = vscode.Uri.file(path.join(change.root, change.path));
      if (await exists(real)) {
        await vscode.commands.executeCommand('vscode.open', real);
        return;
      }
    }
    if (await this.history.savedContent(changes[0])) {
      await this.compare({ entry, change: changes[0] });
    } else {
      void vscode.window.showInformationMessage(`${path.basename(changes[0].path)} no longer exists.`);
    }
  }

  async compare(target: HistoryNode): Promise<void> {
    const found = this.resolve(target);
    if (!found) {
      return;
    }
    const { entry, change = entry.changes[0] } = found;
    const real = vscode.Uri.file(path.join(change.root, change.path));
    const saved = real.with({ scheme: SAVED_SCHEME, query: JSON.stringify({ id: entry.id, root: change.root, path: change.path }) });
    if (await exists(real)) {
      const title = `${path.basename(change.path)} (saved ↔ current)`;
      await vscode.commands.executeCommand('vscode.diff', saved, real, title);
    } else {
      await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(saved));
    }
  }

  dispose(): void {
    this.subscriptions.forEach((subscription) => subscription.dispose());
  }
}

function isComparable({ file }: Change): boolean {
  return !!file?.before && !file.before.link;
}

function openCommand(node: HistoryNode): vscode.Command {
  return { command: 'reviewChanges.openFromHistory', title: 'Open File', arguments: [node] };
}

function exists(uri: vscode.Uri): Promise<boolean> {
  return Promise.resolve(vscode.workspace.fs.stat(uri)).then(() => true, () => false);
}
