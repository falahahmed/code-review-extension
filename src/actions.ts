/** Accepting and rejecting changes. */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FileDiff, buildBlockPatch, findBlock } from './diffParser';
import { applyPatch, forgetFile, getChanges, restoreFile, stageFiles } from './git';
import { ActionInfo, Change, History, HistoryEntry, LIMITS, Target } from './history';
import { Navigation } from './navigation';
import { ReviewFile, ReviewModel, canonicalPath, changeCount, isPending, realPath, reviewUri } from './reviewModel';

export function plural(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

export class Actions {
  constructor(
    private readonly model: ReviewModel,
    private readonly navigation: Navigation,
    private readonly history: History,
  ) {}

  async acceptBlock(file: ReviewFile, key: string): Promise<void> {
    await this.onBlock(file, key, 'accept', true, async (fresh, block) => {
      if (fresh.kind === 'modified') {
        await applyPatch(file.root, buildBlockPatch(fresh, block, 'stage'), 'stage');
      } else {
        await stageFiles(file.root, [fresh]); // The block is the whole new or deleted file.
      }
    });
  }

  async rejectBlock(file: ReviewFile, key: string): Promise<void> {
    if (file.diff.kind !== 'modified') {
      return this.rejectFile(file);
    }
    if (!(await this.ensureSaved([file.root, file.diff.path]))) {
      return;
    }
    const canUndo = await this.canUndoReject(file);
    if (!canUndo && !(await confirmLargeFile(file))) {
      return;
    }
    await this.onBlock(file, key, 'reject', canUndo, (fresh, block) =>
      applyPatch(file.root, buildBlockPatch(fresh, block, 'reject'), 'reject'));
  }

  async acceptFile(file: ReviewFile): Promise<void> {
    if (file.diff.kind === 'conflict') {
      void vscode.window.showWarningMessage(file.diff.notice ?? '');
      return;
    }
    await this.onFile(file, 'accept', true, (fresh) => stageFiles(file.root, [fresh]));
  }

  async rejectFile(file: ReviewFile): Promise<void> {
    const { kind, notice } = file.diff;
    const name = path.basename(file.diff.path);
    if (kind === 'conflict') {
      void vscode.window.showWarningMessage(notice ?? '');
      return;
    }
    if (kind === 'submodule') {
      void vscode.window.showWarningMessage(
        `${name} is a submodule. Use "git submodule update" to go back to the staged commit.`,
      );
      return;
    }
    if (!(await this.ensureSaved([file.root, file.diff.path]))) {
      return;
    }
    const canUndo = await this.canUndoReject(file);
    if (!canUndo && !(await confirmLargeFile(file))) {
      return;
    }
    await this.onFile(file, 'reject', canUndo, (fresh) => this.discard(file, fresh, canUndo));
  }

  async acceptAll(): Promise<void> {
    const shown = this.model.pending;
    if (!shown.length) {
      this.navigation.announceDone();
      return;
    }
    const blocks = shown.reduce((sum, file) => sum + changeCount(file), 0);
    const question = `Accept all changes: ${plural(blocks, 'block')} in ${plural(shown.length, 'file')}?`;
    if (!(await confirm(question, 'Everything listed is staged in git.', 'Accept All'))) {
      return;
    }
    await this.onAll(shown, async () => {
      const byRoot = new Map<string, FileDiff[]>();
      for (const { root, diff } of shown) {
        byRoot.set(root, [...(byRoot.get(root) ?? []), diff]);
      }
      const targets = shown.flatMap(({ root, diff }) => targetsOf(root, diff));
      await this.history.record({ action: 'accept', scope: 'all' }, targets, async () => {
        for (const [root, diffs] of byRoot) {
          await stageFiles(root, diffs);
        }
      });
    });
  }

  async rejectAll(): Promise<void> {
    const shown = this.model.pending.filter((file) => file.diff.kind !== 'submodule');
    if (!shown.length) {
      void vscode.window.showInformationMessage('There are no changes to reject.');
      return;
    }
    const canUndo = new Map<ReviewFile, boolean>();
    for (const file of shown) {
      canUndo.set(file, await this.canUndoReject(file));
    }
    const large = shown.filter((file) => !canUndo.get(file)).length;
    const blocks = shown.reduce((sum, file) => sum + changeCount(file), 0);
    const detail = 'New files are deleted, and all other files go back to their staged version. You can undo this from the History.' +
      (large ? `\n\nThis cannot be undone for ${plural(large, 'file')} over ${LIMITS.fileBytes / 1024 / 1024} MB.` : '');
    const question = `Reject all changes: ${plural(blocks, 'block')} in ${plural(shown.length, 'file')}?`;
    if (!(await confirm(question, detail, 'Reject All'))) {
      return;
    }
    for (const file of shown) {
      if (!(await this.ensureSaved([file.root, file.diff.path]))) {
        return;
      }
    }
    await this.onAll(shown, async () => {
      const targets = shown.filter((file) => canUndo.get(file)).flatMap(({ root, diff }) => targetsOf(root, diff));
      await this.history.record({ action: 'reject', scope: 'all' }, targets, async () => {
        for (const file of shown) {
          await this.discard(file, file.diff, canUndo.get(file)!);
        }
      });
    });
  }

  /** Runs `task` if all files are still what was on screen, and does nothing otherwise. */
  private async onAll(shown: ReviewFile[], task: () => Promise<void>): Promise<void> {
    const done = await this.model.exclusive(async () => {
      try {
        // Check every repo before touching any of them.
        for (const root of new Set(shown.map((file) => file.root))) {
          const fresh = new Map((await getChanges(root)).map((diff) => [diff.path, diff.fingerprint]));
          if (shown.some((file) => file.root === root && fresh.get(file.diff.path) !== file.diff.fingerprint)) {
            return false;
          }
        }
        await task();
        return true;
      } finally {
        await this.model.reload();
      }
    });
    if (!done) {
      showOutdated();
      return;
    }
    await this.navigation.closeFinished();
    if (!this.model.pending.length) {
      this.navigation.announceDone();
    }
  }

  /** Runs `task` on the current version of the block, or does nothing if it has changed. */
  private async onBlock(
    file: ReviewFile,
    key: string,
    action: ActionInfo['action'],
    canUndo: boolean,
    task: (fresh: FileDiff, block: NonNullable<ReturnType<typeof findBlock>>) => Promise<void>,
  ): Promise<void> {
    let index = 0;
    await this.run(file, () => index, async (fresh) => {
      const block = findBlock(fresh, key);
      if (!block || fresh.kind !== file.diff.kind) {
        return false;
      }
      index = fresh.blocks.indexOf(block);
      const info: ActionInfo = { action, scope: fresh.kind === 'modified' ? 'block' : 'file', blockKey: key };
      await this.perform(info, file.root, fresh, canUndo, () => task(fresh, block));
      return true;
    });
  }

  /** Runs `task` on the file, or does nothing if it is no longer what was on screen. */
  private async onFile(
    file: ReviewFile,
    action: ActionInfo['action'],
    canUndo: boolean,
    task: (fresh: FileDiff) => Promise<void>,
  ): Promise<void> {
    await this.run(file, () => 0, async (fresh) => {
      if (fresh.fingerprint !== file.diff.fingerprint) {
        return false;
      }
      await this.perform({ action, scope: 'file' }, file.root, fresh, canUndo, () => task(fresh));
      return true;
    });
  }

  private async perform(
    info: ActionInfo, root: string, fresh: FileDiff, canUndo: boolean, task: () => Promise<void>,
  ): Promise<void> {
    await (canUndo ? this.history.record(info, targetsOf(root, fresh), task) : task());
    const hint = canUndo ? ` · ${process.platform === 'darwin' ? 'Cmd' : 'Ctrl'}+Z in the review to undo` : '';
    const what = `${info.action === 'accept' ? 'Accepted' : 'Rejected'} ${info.scope} in`;
    void vscode.window.setStatusBarMessage(`${what} ${path.basename(fresh.path)}${hint}`, 5000);
  }

  /** Undoes the given action, only its part in one file, or the latest action. */
  async undo(id?: string, only?: Change): Promise<void> {
    // A commit may have happened a moment ago.
    await this.model.exclusive(() => this.history.dropCommitted());
    const entry = id ? this.history.entries.find((e) => e.id === id) : this.history.entries[0];
    if (!entry) {
      void vscode.window.showInformationMessage('There is nothing to undo.');
      return;
    }
    const changes = only ? [only] : entry.changes;
    for (const change of changes) {
      if (change.file && !(await this.ensureSaved([change.root, change.path]))) {
        return;
      }
    }
    const result = await this.model.exclusive(async () => {
      try {
        // A second click may arrive while the first one is still being handled.
        return this.history.entries.some((e) => e.id === entry.id) ? await this.history.undo(entry, only) : 'unchanged';
      } finally {
        await this.model.reload();
      }
    });
    if (typeof result === 'object') {
      await this.explainBlocked(entry, result.blocked);
      return;
    }
    if (result === 'unchanged') {
      void vscode.window.showInformationMessage(`The action on ${path.basename(changes[0].path)} was already undone.`);
      return;
    }
    const file = changes.map((c) => this.model.find(c.root, c.path)).find((f) => f && isPending(f));
    if (file) {
      const block = entry.blockKey && findBlock(file.diff, entry.blockKey);
      await this.navigation.open(file, block ? file.diff.blocks.indexOf(block) : 0);
    }
  }

  private async explainBlocked(entry: HistoryEntry, change: Change): Promise<void> {
    const name = path.basename(change.path);
    const saved = await this.history.savedContent(change);
    const compare = 'Compare With Saved Version';
    const remove = 'Remove From History';
    const answer = await vscode.window.showWarningMessage(
      `Cannot undo this action: ${name} has changed since in the same place. Nothing was changed.` +
        (entry.changes.length > 1 ? ' You can undo the other files one by one in the History.' : ''),
      ...(saved && !saved.includes(0) ? [compare] : []),
      remove,
    );
    if (answer === compare) {
      await vscode.commands.executeCommand('reviewChanges.compareSaved', { entry, change });
    } else if (answer === remove) {
      await this.history.remove(entry, change);
    }
  }

  private async run(
    file: ReviewFile,
    nextBlock: () => number,
    task: (fresh: FileDiff) => Promise<boolean>,
  ): Promise<void> {
    const done = await this.model.exclusive(async () => {
      try {
        const fresh = (await getChanges(file.root)).find((diff) => diff.path === file.diff.path);
        return fresh ? await task(fresh) : false;
      } finally {
        await this.model.reload();
      }
    });
    if (done) {
      await this.navigation.advance(reviewUri(file), nextBlock());
    } else {
      showOutdated();
    }
  }

  private async discard(file: ReviewFile, fresh: FileDiff, canUndo: boolean): Promise<void> {
    const { root } = file;
    if (fresh.oldPath) {
      await restoreFile(root, fresh.oldPath);
    }
    if (fresh.kind === 'untracked' || fresh.kind === 'added' || fresh.kind === 'renamed') {
      // With a copy in the history there is no need for the trash, which not every system has.
      const uri = vscode.Uri.file(realPath(file));
      const deleted = canUndo ? await fs.promises.unlink(uri.fsPath).then(() => true) : await moveToTrash(uri);
      if (deleted && fresh.kind !== 'untracked') {
        await forgetFile(root, fresh.path);
      }
    } else {
      await restoreFile(root, fresh.path);
    }
  }

  private canUndoReject(file: ReviewFile): Promise<boolean> {
    return this.history.canSave(realPath(file));
  }

  /** Unsaved edits would silently overwrite the result on the next save. */
  private async ensureSaved([root, filePath]: [root: string, path: string]): Promise<boolean> {
    const target = canonicalPath(path.join(root, filePath));
    const document = vscode.workspace.textDocuments.find(
      (d) => d.isDirty && d.uri.scheme === 'file' && canonicalPath(d.uri.fsPath) === target,
    );
    if (!document) {
      return true;
    }
    const question = `${path.basename(filePath)} has unsaved edits.`;
    return (await confirm(question, 'Save the file before changing it on disk.', 'Save File')) && document.save();
  }
}

/** The paths an action on a file can change. */
function targetsOf(root: string, diff: FileDiff): Target[] {
  const placeholder = diff.kind === 'added' || diff.kind === 'renamed';
  return [
    { root, path: diff.path, placeholder },
    ...(diff.oldPath ? [{ root, path: diff.oldPath }] : []),
  ];
}

function confirmLargeFile(file: ReviewFile): Promise<boolean> {
  const name = path.basename(file.diff.path);
  return confirm(
    `Reject changes in ${name}?`,
    `The file is larger than ${LIMITS.fileBytes / 1024 / 1024} MB, so this cannot be undone.`,
    'Reject',
  );
}

export async function confirm(message: string, detail: string, button: string): Promise<boolean> {
  return (await vscode.window.showWarningMessage(message, { modal: true, detail }, button)) === button;
}

function showOutdated(): void {
  void vscode.window.showWarningMessage('These changes were updated in the meantime. Nothing was done; please review them again.');
}

async function moveToTrash(uri: vscode.Uri): Promise<boolean> {
  try {
    await vscode.workspace.fs.delete(uri, { useTrash: true });
    return true;
  } catch {
    // Remote machines and some Linux setups have no trash.
    const name = path.basename(uri.fsPath);
    if (!(await confirm(`${name} could not be moved to the trash.`, 'Delete it permanently instead?', 'Delete Permanently'))) {
      return false;
    }
    await vscode.workspace.fs.delete(uri);
    return true;
  }
}
