import * as vscode from 'vscode';
import { plural } from './actions';
import { ReviewModel, changeCount } from './reviewModel';

export function createStatusBar(model: ReviewModel): vscode.Disposable {
  const item = vscode.window.createStatusBarItem('reviewChanges.status', vscode.StatusBarAlignment.Left, 0);
  item.name = 'Review Changes';
  item.command = 'reviewChanges.nextBlock';
  const update = () => {
    const files = model.pending;
    if (model.state !== 'ready') {
      item.hide();
      return;
    }
    const blocks = files.reduce((sum, file) => sum + changeCount(file), 0);
    item.text = files.length
      ? `$(git-compare) Review: ${plural(files.length, 'file')} · ${plural(blocks, 'block')} left`
      : '$(check) Review: nothing left';
    item.tooltip = files.length ? 'Go to the next pending block' : 'All changes reviewed';
    item.show();
  };
  update();
  return vscode.Disposable.from(item, model.onDidChange(update));
}
