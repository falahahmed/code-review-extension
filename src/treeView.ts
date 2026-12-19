import * as path from 'path';
import * as vscode from 'vscode';
import { plural } from './actions';
import { ReviewFile, ReviewModel, changeCount, isPending, realPath } from './reviewModel';

export type TreeNode = { file: ReviewFile } | { root: string };

export class ReviewTree implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changeEmitter.event;
  private readonly view: vscode.TreeView<TreeNode>;
  private readonly subscription: vscode.Disposable;

  constructor(private readonly model: ReviewModel) {
    this.view = vscode.window.createTreeView('reviewChanges.files', { treeDataProvider: this });
    this.subscription = model.onDidChange(() => {
      const count = model.pending.reduce((sum, file) => sum + changeCount(file), 0);
      this.view.badge = count ? { value: count, tooltip: `${plural(count, 'block')} to review` } : undefined;
      this.changeEmitter.fire();
    });
  }

  getChildren(node?: TreeNode): TreeNode[] {
    if (!node) {
      const roots = [...new Set(this.model.files.map((file) => file.root))];
      return this.model.repos.length > 1 ? roots.map((root) => ({ root })) : this.filesIn(roots[0]);
    }
    return 'root' in node ? this.filesIn(node.root) : [];
  }

  private filesIn(root: string | undefined): TreeNode[] {
    return this.model.files.filter((file) => file.root === root).map((file) => ({ file }));
  }

  getTreeItem(node: TreeNode): vscode.TreeItem {
    if ('root' in node) {
      const item = new vscode.TreeItem(path.basename(node.root), vscode.TreeItemCollapsibleState.Expanded);
      item.id = node.root;
      item.iconPath = new vscode.ThemeIcon('repo');
      item.tooltip = node.root;
      return item;
    }
    const { file } = node;
    const { kind, blocks, notice } = file.diff;
    const item = new vscode.TreeItem(vscode.Uri.file(realPath(file)));
    item.id = `${file.root}\0${file.diff.path}`;
    item.label = path.basename(file.diff.path);
    const folder = path.dirname(file.diff.path);
    const status = blocks.length
      ? plural(blocks.length, 'block') + (kind === 'modified' ? '' : kind === 'deleted' ? ', deleted' : ', new')
      : kind;
    item.description = folder === '.' ? status : `${status} · ${folder}`;
    item.tooltip = notice ? `${file.diff.path}\n${notice}` : file.diff.path;
    item.contextValue = [
      ...(isPending(file) ? ['acceptable'] : []),
      ...(isPending(file) && kind !== 'submodule' ? ['rejectable'] : []),
      ...(kind === 'deleted' || kind === 'submodule' ? [] : ['openable']),
    ].join(' ');
    item.command = { command: 'reviewChanges.openReview', title: 'Review Changes', arguments: [node] };
    return item;
  }

  dispose(): void {
    this.subscription.dispose();
    this.view.dispose();
    this.changeEmitter.dispose();
  }
}
