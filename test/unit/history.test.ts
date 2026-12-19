import * as assert from 'assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import { buildBlockPatch } from '../../src/diffParser';
import * as git from '../../src/git';
import { History, LIMITS } from '../../src/history';
import { TempRepo } from './repo';

async function withRepo(run: (repo: TempRepo, history: History, dir: string) => Promise<void>, limits = LIMITS): Promise<void> {
  const repo = new TempRepo();
  const dir = path.join(repo.root, '.git', 'test-history');
  try {
    await run(repo, new History(dir, limits), dir);
  } finally {
    repo.dispose();
  }
}

const numbers = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);

async function act(repo: TempRepo, history: History, action: 'accept' | 'reject', index = 0): Promise<void> {
  const [file] = await git.getChanges(repo.root);
  const mode = action === 'accept' ? 'stage' : 'reject';
  await history.record({ action, scope: 'block' }, [{ root: repo.root, path: file.path }], () =>
    git.applyPatch(repo.root, buildBlockPatch(file, file.blocks[index], mode), mode));
}

const rejectFile = (repo: TempRepo, history: History, name: string, task: () => void | Promise<void>) =>
  history.record({ action: 'reject', scope: 'file' }, [{ root: repo.root, path: name }], async () => task());

test('actions can be undone in any order', () => withRepo(async (repo, history) => {
  let seed = 7;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  for (let round = 0; round < 12; round++) {
    const eol = round % 2 ? '\r\n' : '\n';
    const base = numbers(30).join(eol);
    repo.write('f', base);
    repo.git('add', 'f');
    const edited = numbers(30).flatMap((line, i) =>
      i % 3 ? [line] : [[`${line} edited`], [], [line, `added ${i}`]][random(3)]).join(eol) + eol;
    repo.write('f', edited);
    const steps = 6;
    for (let i = 0; i < steps; i++) {
      const [file] = await git.getChanges(repo.root);
      await act(repo, history, random(2) ? 'accept' : 'reject', random(file.blocks.length));
    }
    assert.equal(history.entries.length, steps);
    while (history.entries.length) {
      assert.equal(await history.undo(history.entries[random(history.entries.length)]), 'done');
    }
    assert.equal(repo.staged('f'), base, `round ${round}`);
    assert.equal(repo.read('f'), edited, `round ${round}`);
  }
}));

test('undoing keeps unrelated later edits and refuses overlapping ones', () => withRepo(async (repo, history) => {
  repo.commit({ f: numbers(20).join('\n') + '\n' });
  repo.write('f', repo.read('f').replace('line 3\n', 'THREE\n'));
  await act(repo, history, 'reject');
  repo.write('f', repo.read('f').replace('line 15\n', 'FIFTEEN\n'));
  const [entry] = history.entries;
  const changed = repo.read('f').replace('line 3\n', 'OTHER\n');
  const unrelated = repo.read('f');
  repo.write('f', changed);
  assert.deepEqual(await history.undo(entry), { blocked: entry.changes[0] });
  assert.equal(repo.read('f'), changed);
  assert.equal(history.entries.length, 1);
  assert.match(String(await history.savedContent(entry.changes[0])), /THREE/);
  repo.write('f', unrelated);
  assert.equal(await history.undo(entry), 'done');
  assert.equal(repo.read('f'), unrelated.replace('line 3\n', 'THREE\n'));
}));

test('an identical block elsewhere is never touched', () => withRepo(async (repo, history) => {
  const part = 'a\nb\nc\nd\n';
  repo.commit({ f: part.repeat(6) });
  const edited = ('a\nb\nX\nc\nd\n').repeat(6);
  repo.write('f', edited);
  await act(repo, history, 'reject', 4);
  await act(repo, history, 'reject', 0);
  assert.equal(await history.undo(history.entries[1]), 'done');
  assert.equal(repo.read('f'), part + edited.slice(part.length + 2));
}));

test('whole files: new, deleted, binary, executable and linked', () => withRepo(async (repo, history) => {
  repo.commit({ 'bin': Buffer.from([0, 1]), 'run.sh': 'x\n', 'gone': 'g\n', 'was file': 'f\n' });
  const at = (name: string) => path.join(repo.root, name);
  repo.write('bin', Buffer.from([0, 2]));
  fs.chmodSync(at('run.sh'), 0o755);
  fs.rmSync(at('gone'));
  fs.rmSync(at('was file'));
  fs.symlinkSync('bin', at('was file'));
  repo.write('dir/é new', 'new');
  const status = () => repo.git('status', '--porcelain');
  const before = status();
  for (const name of ['bin', 'run.sh', 'gone', 'was file']) {
    await rejectFile(repo, history, name, () => git.restoreFile(repo.root, name));
  }
  await rejectFile(repo, history, 'dir/é new', () => fs.rmSync(at('dir'), { recursive: true }));
  assert.equal(status(), '');
  for (const entry of [...history.entries]) {
    assert.equal(await history.undo(entry), 'done');
  }
  assert.equal(status(), before);
  assert.equal(repo.read('dir/é new'), 'new');
  assert.equal(fs.readlinkSync(at('was file')), 'bin');

  const files = await git.getChanges(repo.root);
  const targets = files.map((file) => ({ root: repo.root, path: file.path }));
  await history.record({ action: 'accept', scope: 'all' }, targets, () => git.stageFiles(repo.root, files));
  assert.equal(repo.git('diff'), '');
  const single = history.entries[0].changes.find((change) => change.path === 'bin')!;
  assert.equal(await history.undo(history.entries[0], single), 'done');
  assert.equal(repo.git('diff', '--name-only'), 'bin\n');
  assert.equal(history.entries[0].changes.length, targets.length - 1);
  assert.equal(await history.undo(history.entries[0]), 'done');
  assert.equal(status(), before);
}));

test('committed accepts are forgotten, the rest stays', () => withRepo(async (repo, history) => {
  repo.commit({ a: 'a\n', b: 'b\n' });
  repo.write('a', 'A\n');
  repo.write('b', 'B\n');
  await act(repo, history, 'accept');
  await act(repo, history, 'reject');
  repo.git('commit', '-q', '--allow-empty', '--only', '-m', 'unrelated');
  await history.dropCommitted();
  assert.equal(history.entries.length, 2);
  repo.git('commit', '-q', '-m', 'a');
  await history.dropCommitted();
  assert.deepEqual(history.entries.map((e) => e.action), ['reject']);
}));

test('accepts in a repo without commits; already undone by hand', () => withRepo(async (repo, history) => {
  repo.write('a', 'a\n');
  const files = await git.getChanges(repo.root);
  await history.record({ action: 'accept', scope: 'file' }, [{ root: repo.root, path: 'a' }], () => git.stageFiles(repo.root, files));
  await history.dropCommitted();
  repo.git('rm', '-q', '--cached', 'a');
  assert.equal(await history.undo(history.entries[0]), 'unchanged');
  assert.equal(history.entries.length, 0);
}));

test('history survives a restart and stays within its limits', () => withRepo(async (repo, history, dir) => {
  const content = (i: number) => Buffer.from(Array.from({ length: 300 }, (_, n) => (n * 7919 * (i + 1) + i) % 251));
  for (let i = 0; i < 5; i++) {
    repo.write('new', content(i));
    await rejectFile(repo, history, 'new', () => fs.rmSync(path.join(repo.root, 'new')));
  }
  assert.equal(history.entries.length, 3);
  assert.equal(fs.readdirSync(path.join(dir, 'objects')).length, 3);
  const reloaded = new History(dir);
  await reloaded.load();
  assert.deepEqual(reloaded.entries, JSON.parse(JSON.stringify(history.entries)));
  assert.equal(await reloaded.undo(reloaded.entries[0]), 'done');
  assert.deepEqual(fs.readFileSync(path.join(repo.root, 'new')), content(4));

  const small = new History(path.join(dir, 'small'), { entries: 50, fileBytes: 400, totalBytes: 500 });
  for (let i = 0; i < 3; i++) {
    repo.write('new', content(i));
    await rejectFile(repo, small, 'new', () => fs.rmSync(path.join(repo.root, 'new')));
  }
  assert.equal(small.entries.length, 1);

  repo.write('new', Buffer.alloc(401));
  assert.equal(await small.canSave(path.join(repo.root, 'new')), false);
  await assert.rejects(rejectFile(repo, small, 'new', () => fs.rmSync(path.join(repo.root, 'new'))), /too large/);
  assert.ok(fs.existsSync(path.join(repo.root, 'new')));
}, { ...LIMITS, entries: 3 }));
