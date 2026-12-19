/** Runs inside VS Code, against two real git repos opened as a multi-root workspace. */
import * as assert from 'assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

const [repoA, repoB] = JSON.parse(process.env.REVIEW_TEST_REPOS ?? '[]') as string[];
const SCHEME = 'review-changes';

const git = (root: string, ...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
const write = (root: string, name: string, content: string) => {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
  fs.writeFileSync(path.join(root, name), content);
};
const read = (root: string, name: string) => fs.readFileSync(path.join(root, name), 'utf8');
const command = (name: string, ...args: unknown[]) => vscode.commands.executeCommand(`reviewChanges.${name}`, ...args);
const review = (root: string, name: string) => command('openReview', vscode.Uri.file(path.join(root, name)));
const numbers = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

/** Messages shown by the extension, and the button to press on the next modal dialogs. */
const messages: string[] = [];
let press: string | undefined;
for (const name of ['showInformationMessage', 'showWarningMessage', 'showErrorMessage'] as const) {
  (vscode.window as any)[name] = async (message: string, ...items: unknown[]) => {
    messages.push(message);
    return items.find((item) => item === press);
  };
}

async function until(what: string, check: () => unknown): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    let error: unknown;
    try {
      if (await check()) {
        return;
      }
    } catch (e) {
      error = e;
    }
    if (Date.now() > deadline) {
      throw new Error(`Timed out: ${what}. ${error ?? ''} Messages: ${messages.join(' | ')}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function active(): vscode.TextEditor {
  assert.ok(vscode.window.activeTextEditor, 'no active editor');
  return vscode.window.activeTextEditor;
}

const shownFile = () => {
  const { uri } = active().document;
  return uri.scheme === SCHEME ? JSON.parse(uri.query).path : undefined;
};

async function lenses(): Promise<vscode.CodeLens[]> {
  return vscode.commands.executeCommand('vscode.executeCodeLensProvider', active().document.uri, 100);
}

async function clickLens(title: string, index = 0): Promise<void> {
  const lens = (await lenses()).filter((lens) => lens.command?.title === title)[index];
  await vscode.commands.executeCommand(lens.command!.command, ...lens.command!.arguments!);
}

/** Brings both repos to a clean state with the given committed files. */
async function reset(a: Record<string, string>, b: Record<string, string> = {}): Promise<void> {
  for (const [root, files] of [[repoA, a], [repoB, b]] as const) {
    for (const entry of fs.readdirSync(root)) {
      if (entry !== '.git') {
        fs.rmSync(path.join(root, entry), { recursive: true });
      }
    }
    for (const [name, content] of Object.entries(files)) {
      write(root, name, content);
    }
    git(root, 'add', '-A');
    git(root, 'commit', '-q', '--allow-empty', '-m', 'reset');
  }
  await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  await command('refresh');
  messages.length = 0;
  press = undefined;
}

const tests: Record<string, () => Promise<void>> = {
  async 'the review view interleaves the changes, read-only and with the right language'() {
    await reset({ 'a.ts': 'const a = 1;\nconst b = 2;\nconst c = 3;\n' });
    write(repoA, 'a.ts', 'const a = 1;\nconst b = 20;\nconst c = 3;\n');
    await command('refresh');
    await review(repoA, 'a.ts');
    const { document, options } = active();
    assert.equal(document.getText(), 'const a = 1;\nconst b = 2;\nconst b = 20;\nconst c = 3;');
    assert.equal(document.languageId, 'typescript');
    assert.equal(active().selection.active.line, 1);
    assert.equal(options.lineNumbers, vscode.TextEditorLineNumbersStyle.Off);
    await vscode.commands.executeCommand('type', { text: 'x' });
    assert.equal(document.isDirty, false);
    assert.deepEqual((await lenses()).map((l) => [l.range.start.line, l.command?.title]), [
      [1, '✓ Accept block'], [1, '✗ Reject block'],
    ]);
  },

  async 'line numbers come back when the editor is reused for a real file'() {
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(repoA, 'a.ts')), { preview: true });
    await until('line numbers restored', () =>
      active().options.lineNumbers === vscode.TextEditorLineNumbersStyle.Relative);
  },

  async 'accepting one block stages only that block'() {
    const lines = numbers(30);
    await reset({ 'my é file.txt': lines.join('\n') + '\n' });
    const edited = [...lines];
    edited[2] = 'FIRST';
    edited[4] = 'SECOND';
    edited[25] = 'THIRD';
    write(repoA, 'my é file.txt', edited.join('\n') + '\n');
    await command('refresh');
    await review(repoA, 'my é file.txt');
    assert.equal((await lenses()).length, 6);
    await clickLens('✓ Accept block', 1);

    const staged = git(repoA, 'diff', '--cached', '-U0').split('\n').filter((line) => /^[+-](?![+-])/.test(line));
    assert.deepEqual(staged, ['-line 5', '+SECOND']);
    assert.equal(read(repoA, 'my é file.txt'), edited.join('\n') + '\n');
    assert.equal((await lenses()).length, 4);
    assert.ok(!active().document.getText().includes('line 5\n'));
    assert.equal(active().document.lineAt(active().selection.active.line).text, 'line 26');
  },

  async 'rejecting reverts only that block without asking, and can be undone'() {
    const before = read(repoA, 'my é file.txt');
    await clickLens('✗ Reject block', 0);
    assert.deepEqual(messages, []);
    assert.equal(read(repoA, 'my é file.txt'), before.replace('FIRST', 'line 3'));
    assert.equal((await lenses()).length, 2);

    await command('undo');
    assert.equal(read(repoA, 'my é file.txt'), before);
    assert.equal((await lenses()).length, 4);
    assert.equal(active().document.lineAt(active().selection.active.line).text, 'line 3');
    await command('undo'); // the accept from the previous test
    assert.equal(git(repoA, 'diff', '--cached'), '');
    assert.equal((await lenses()).length, 6);
    assert.equal(active().document.lineAt(active().selection.active.line).text, 'line 5');
    await clickLens('✓ Accept block', 1);
    await clickLens('✗ Reject block', 0);
    assert.equal((await lenses()).length, 2);
  },

  async 'a block that changed in the meantime is left alone'() {
    const stale = (await lenses())[0].command!;
    write(repoA, 'my é file.txt', read(repoA, 'my é file.txt').replace('THIRD', 'CHANGED'));
    const index = git(repoA, 'diff', '--cached');
    await vscode.commands.executeCommand(stale.command, ...stale.arguments!);
    assert.equal(git(repoA, 'diff', '--cached'), index);
    assert.match(messages.at(-1)!, /updated in the meantime/);
    await until('the new text is shown', () => active().document.getText().includes('CHANGED'));
  },

  async 'moves through blocks and files, then advances until everything is reviewed'() {
    const text = numbers(20).join('\n') + '\n';
    await reset({ 'a.txt': text, 'b.txt': text }, { 'c.txt': text });
    for (const [root, name] of [[repoA, 'a.txt'], [repoA, 'b.txt'], [repoB, 'c.txt']]) {
      write(root, name, text.replace('line 2\n', 'TWO\n').replace('line 15\n', ''));
    }
    await command('refresh');
    const order = (repoA < repoB ? ['a.txt', 'b.txt', 'c.txt'] : ['c.txt', 'a.txt', 'b.txt']);
    const at = () => [shownFile(), active().selection.active.line];
    await command('start');
    assert.deepEqual(at(), [order[0], 1]);
    await command('nextBlock');
    assert.deepEqual(at(), [order[0], 15]);
    await command('nextBlock');
    assert.deepEqual(at(), [order[0], 1]);
    await command('previousBlock');
    assert.deepEqual(at(), [order[0], 15]);
    await command('previousFile');
    assert.deepEqual(at(), [order[2], 1]);
    await command('nextFile');
    assert.deepEqual(at(), [order[0], 1]);

    await command('acceptBlock');
    assert.deepEqual(at(), [order[0], 14]);
    await command('acceptBlock');
    assert.deepEqual(at(), [order[1], 1]);
    await command('acceptFile');
    assert.deepEqual(at(), [order[2], 1]);
    await command('rejectFile');
    assert.equal(messages.at(-1), 'All changes reviewed');
    assert.equal(git(repoA, 'diff') + git(repoB, 'diff'), '');
    await until('review tabs are closed', () => vscode.window.tabGroups.all.every((g) => g.tabs.length === 0));
    // The message offers an undo, because the review and its Ctrl+Z are gone.
    press = 'Undo Last Action';
    await command('start');
    await until('the rejected file is back', () => shownFile() === order[2]);
    assert.equal((await lenses()).length, 4);
  },

  async 'new and deleted files can be accepted and rejected'() {
    await reset({ 'gone1.txt': 'x\n', 'gone2.txt': 'y\n' });
    fs.rmSync(path.join(repoA, 'gone1.txt'));
    fs.rmSync(path.join(repoA, 'gone2.txt'));
    write(repoA, 'new 1.txt', 'no newline');
    write(repoA, 'new 2.txt', 'new\n');
    await command('refresh');
    await review(repoA, 'gone1.txt');
    assert.equal(active().document.getText(), 'x');
    await clickLens('✓ Accept block');
    assert.equal(shownFile(), 'gone2.txt');
    await clickLens('✗ Reject block');
    assert.equal(read(repoA, 'gone2.txt'), 'y\n');
    assert.equal(shownFile(), 'new 1.txt');
    await clickLens('✓ Accept block');
    assert.equal(shownFile(), 'new 2.txt');
    await clickLens('✗ Reject block');
    assert.equal(fs.existsSync(path.join(repoA, 'new 2.txt')), false);
    assert.equal(git(repoA, 'status', '--porcelain'), 'D  gone1.txt\nA  "new 1.txt"\n');
    assert.deepEqual(messages, ['All changes reviewed']);
    await command('undo');
    assert.equal(read(repoA, 'new 2.txt'), 'new\n');
    assert.equal(shownFile(), 'new 2.txt');
    await command('undo');
    await command('undo');
    await command('undo');
    assert.equal(git(repoA, 'status', '--porcelain'), ' D gone1.txt\n D gone2.txt\n?? "new 1.txt"\n?? "new 2.txt"\n');
  },

  async 'files without blocks show a notice with file-level actions'() {
    await reset({ 'image.png': 'a\0b', 'run.sh': 'x\n' });
    write(repoA, 'image.png', 'a\0c');
    fs.chmodSync(path.join(repoA, 'run.sh'), 0o755);
    await command('refresh');
    await review(repoA, 'image.png');
    assert.match(active().document.getText(), /Binary file/);
    assert.deepEqual((await lenses()).map((l) => l.command?.title), ['✓ Accept file', '✗ Reject file']);
    await clickLens('✓ Accept file');
    assert.equal(shownFile(), 'run.sh');
    assert.match(active().document.getText(), /100644 to 100755/);
    await clickLens('✗ Reject file');
    assert.equal(git(repoA, 'status', '--porcelain'), 'M  image.png\n');
  },

  async 'accept all asks with the counts and stages every repo'() {
    await reset({ 'a.txt': numbers(9).join('\n') }, { 'b.txt': 'b\n' });
    write(repoA, 'a.txt', numbers(9).join('\n').replace('line 2', 'x').replace('line 5', 'y'));
    write(repoB, 'b.txt', 'B\n');
    write(repoB, 'new.txt', 'n\n');
    await command('refresh');
    await command('acceptAll');
    assert.equal(messages.at(-1), 'Accept all changes: 4 blocks in 3 files?');
    assert.equal(git(repoA, 'diff', '--cached'), '');
    press = 'Accept All';
    await command('acceptAll');
    assert.equal(git(repoA, 'status', '--porcelain'), 'M  a.txt\n');
    assert.equal(git(repoB, 'status', '--porcelain'), 'M  b.txt\nA  new.txt\n');
    assert.equal(messages.at(-1), 'All changes reviewed');
    await command('undo');
    assert.equal(git(repoA, 'status', '--porcelain'), ' M a.txt\n');
    assert.equal(git(repoB, 'status', '--porcelain'), ' M b.txt\n?? new.txt\n');
  },

  async 'history items open their file, or the saved version of a file that is gone'() {
    const change = (name: string) => ({ root: repoA, path: name });
    const opened = () => (vscode.window.tabGroups.activeTabGroup.activeTab?.input as vscode.TabInputText).uri.fsPath;
    await reset({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    const entry = { id: 'x', changes: [change('gone.txt'), change('a.txt')] };
    await command('openFromHistory', entry);
    assert.equal(opened(), path.join(repoA, 'a.txt'));
    await command('openFromHistory', { entry, change: change('b.txt') });
    assert.equal(opened(), path.join(repoA, 'b.txt'));
    await command('openFromHistory', { entry, change: change('gone.txt') });
    assert.equal(messages.at(-1), 'gone.txt no longer exists.');
  },

  async 'reject all asks with the counts, and files can be brought back one by one'() {
    await reset({ 'a.txt': 'a\n', 'gone.txt': 'g\n' }, { 'b.txt': 'b\n' });
    write(repoA, 'a.txt', 'A\n');
    fs.rmSync(path.join(repoA, 'gone.txt'));
    write(repoB, 'b.txt', 'B\n');
    write(repoB, 'new.txt', 'n\n');
    await command('refresh');
    await command('rejectAll');
    assert.equal(messages.at(-1), 'Reject all changes: 4 blocks in 4 files?');
    assert.equal(read(repoA, 'a.txt'), 'A\n');
    press = 'Reject All';
    await command('rejectAll');
    assert.equal(git(repoA, 'status', '--porcelain') + git(repoB, 'status', '--porcelain'), '');
    assert.equal(messages.at(-1), 'All changes reviewed');

    // A later edit blocks the group as a whole, and names the right file.
    write(repoB, 'b.txt', 'later\n');
    await command('undo');
    assert.match(messages.at(-1)!, /b\.txt has changed since.*one by one/);
    assert.equal(git(repoA, 'status', '--porcelain'), '');
    press = 'Remove From History';
    await command('undo');
    await command('undo');
    assert.equal(git(repoA, 'status', '--porcelain'), ' M a.txt\n D gone.txt\n');
    assert.equal(git(repoB, 'status', '--porcelain'), ' M b.txt\n?? new.txt\n');
    assert.equal(read(repoB, 'b.txt'), 'later\n');
  },

  async 'a blocked undo changes nothing and offers the saved version'() {
    await reset({ 'a.txt': 'one\n' });
    write(repoA, 'a.txt', 'ONE\n');
    await command('refresh');
    await review(repoA, 'a.txt');
    await command('rejectBlock');
    write(repoA, 'a.txt', 'other\n');
    press = 'Compare With Saved Version';
    await command('undo');
    assert.match(messages.at(-1)!, /Cannot undo this action/);
    assert.equal(read(repoA, 'a.txt'), 'other\n');
    const input = vscode.window.tabGroups.activeTabGroup.activeTab?.input as vscode.TabInputTextDiff;
    assert.equal((await vscode.workspace.openTextDocument(input.original)).getText(), 'ONE\n');
    press = 'Remove From History';
    await command('undo');
    messages.length = 0;
  },

  async 'a committed accept cannot be undone'() {
    await reset({ 'a.txt': 'one\n' });
    press = 'Clear History';
    await command('clearHistory');
    write(repoA, 'a.txt', 'ONE\n');
    await command('refresh');
    await review(repoA, 'a.txt');
    await command('acceptBlock');
    git(repoA, 'commit', '-qm', 'done');
    press = undefined;
    await command('undo');
    assert.equal(messages.at(-1), 'There is nothing to undo.');
    assert.equal(git(repoA, 'status', '--porcelain'), '');
  },

  async 'the open command shows the review of the file being edited'() {
    await reset({ 'a.txt': 'a\n', 'b.txt': 'b\n' });
    write(repoA, 'a.txt', 'A\n');
    write(repoA, 'b.txt', 'B\n');
    await command('refresh');
    await vscode.window.showTextDocument(vscode.Uri.file(path.join(repoA, 'b.txt')));
    await command('start');
    assert.equal(shownFile(), 'b.txt');
  },

  async 'edits and staging from outside show up on their own'() {
    await reset({ 'a.txt': 'one\ntwo\n' });
    write(repoA, 'a.txt', 'ONE\ntwo\n');
    await command('refresh');
    await review(repoA, 'a.txt');
    write(repoA, 'a.txt', 'ONE\ntwo\nthree\n');
    await until('outside edit', () => active().document.getText() === 'one\nONE\ntwo\nthree');
    await until('new lenses', async () => (await lenses()).length === 4);
    git(repoA, 'add', 'a.txt');
    await until('outside staging', () => active().document.getText().startsWith('No pending changes'));
  },

  async 'renames can be undone, and conflicts are left to the user'() {
    await reset({ 'old.txt': numbers(9).join('\n'), 'conflict.txt': 'base\n' });
    const branch = git(repoA, 'branch', '--show-current').trim();
    git(repoA, 'checkout', '-q', '-B', 'other');
    write(repoA, 'conflict.txt', 'other\n');
    git(repoA, 'commit', '-qam', 'other');
    git(repoA, 'checkout', '-q', branch);
    write(repoA, 'conflict.txt', 'mine\n');
    git(repoA, 'commit', '-qam', 'mine');
    assert.throws(() => execFileSync('git', ['merge', 'other'], { cwd: repoA, stdio: 'pipe' }));
    fs.renameSync(path.join(repoA, 'old.txt'), path.join(repoA, 'new.txt'));
    git(repoA, 'add', '-N', 'new.txt');
    await command('refresh');
    await review(repoA, 'new.txt');
    assert.match(active().document.getText(), /Renamed from old\.txt/);
    await clickLens('✗ Reject file');
    assert.equal(git(repoA, 'status', '--porcelain'), 'UU conflict.txt\n');
    assert.equal(messages.at(-1), 'All changes reviewed, except 1 file with merge conflicts.');

    await review(repoA, 'conflict.txt');
    await command('acceptFile');
    assert.equal(git(repoA, 'status', '--porcelain'), 'UU conflict.txt\n');
    git(repoA, 'merge', '--abort');
  },

  async 'unsaved edits must be saved before rejecting'() {
    await reset({ 'a.txt': 'one\n' });
    write(repoA, 'a.txt', 'ONE\n');
    await command('refresh');
    const document = await vscode.workspace.openTextDocument(path.join(repoA, 'a.txt'));
    await until('editor has the new content', () => document.getText() === 'ONE\n');
    const edit = new vscode.WorkspaceEdit();
    edit.insert(document.uri, new vscode.Position(1, 0), 'unsaved\n');
    await vscode.workspace.applyEdit(edit);
    await review(repoA, 'a.txt');
    await clickLens('✗ Reject block');
    assert.match(messages.at(-1)!, /unsaved edits/);
    assert.equal(read(repoA, 'a.txt'), 'ONE\n');
    await document.save();
  },
};

export async function run(): Promise<void> {
  let failed = 0;
  for (const [name, test] of Object.entries(tests)) {
    try {
      await test();
      console.log(`ok - ${name}`);
    } catch (error) {
      failed++;
      console.error(`NOT OK - ${name}\n${(error as Error).stack}`);
    }
  }
  console.log(`${Object.keys(tests).length - failed} passed, ${failed} failed`);
  if (failed) {
    throw new Error(`${failed} integration tests failed`);
  }
}

