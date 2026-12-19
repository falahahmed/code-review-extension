import * as assert from 'assert/strict';
import * as fs from 'fs';
import * as path from 'path';
import { test } from 'node:test';
import { Block, buildBlockPatch, FileDiff, splitLines } from '../../src/diffParser';
import * as git from '../../src/git';
import { TempRepo } from './repo';

async function withRepo(run: (repo: TempRepo) => Promise<void>): Promise<void> {
  const repo = new TempRepo();
  try {
    await run(repo);
  } finally {
    repo.dispose();
  }
}

const numbers = (count: number) => Array.from({ length: count }, (_, i) => `line ${i + 1}`);
const apply = (repo: TempRepo, file: FileDiff, block: Block, mode: 'stage' | 'reject') =>
  git.applyPatch(repo.root, buildBlockPatch(file, block, mode), mode);

for (const eol of ['\n', '\r\n']) {
  test(`stages and rejects one of two neighbouring blocks (${JSON.stringify(eol)})`, () => withRepo(async (repo) => {
    const lines = numbers(10);
    const text = (l: string[]) => l.join(eol) + eol;
    repo.commit({ 'dir/é file.txt': text(lines) });
    const [a, b] = [[...lines], [...lines]];
    a[4] = 'A';
    b[6] = 'B';
    const both = [...a];
    both[6] = 'B';
    repo.write('dir/é file.txt', text(both));

    let [file] = await git.getChanges(repo.root);
    assert.equal(file.path, 'dir/é file.txt');
    assert.equal(file.blocks.length, 2);
    await apply(repo, file, file.blocks[1], 'stage');
    assert.equal(repo.staged('dir/é file.txt'), text(b));

    [file] = await git.getChanges(repo.root);
    assert.equal(file.blocks.length, 1);
    await apply(repo, file, file.blocks[0], 'reject');
    assert.equal(repo.read('dir/é file.txt'), text(b));
    assert.deepEqual(await git.getChanges(repo.root), []);
  }));
}

/** Replaces the block's old lines by its new ones (or the reverse), independently of git. */
function expectedContent(file: FileDiff, block: Block, index: Buffer, work: Buffer, mode: 'stage' | 'reject'): string {
  const [oldLine, newLine] = block.key.split(':').map(Number);
  const lines = file.hunks[block.hunkIndex].lines.slice(block.start, block.end);
  const raw = (kind: string) => lines.filter((l) => l.kind === kind).map((l) => l.text + (l.noEol ? '' : '\n'));
  const base = splitLines(mode === 'stage' ? index : work).map((l) => l.text + (l.noEol ? '' : '\n'));
  const [from, to] = mode === 'stage' ? [raw('del'), raw('add')] : [raw('add'), raw('del')];
  base.splice((mode === 'stage' ? oldLine : newLine) - 1, from.length, ...to);
  return base.join('');
}

test('random edits: every action changes exactly its own block', () => withRepo(async (repo) => {
  let seed = 42;
  const random = (n: number) => (seed = (seed * 1103515245 + 12345) % 2147483648) % n;
  // Few distinct lines, so patches applied at the wrong place would be noticed.
  const randomLine = () => ['', 'a', 'b', '  a', '-a', '+b', 'caf\xe9', 'x\r'][random(8)];
  const content = (lines: string[]) => Buffer.from(lines.join('\n') + (lines.length && random(3) ? '\n' : ''), 'latin1');
  for (let round = 0; round < 40; round++) {
    const base = Array.from({ length: random(25) }, randomLine);
    repo.write('f', content(base));
    repo.git('add', 'f');
    const edited = [...base];
    for (let edits = random(6) + 1; edits > 0; edits--) {
      edited.splice(random(edited.length + 1), random(3), ...Array.from({ length: random(3) }, randomLine));
    }
    repo.write('f', content(edited));
    for (let [file] = await git.getChanges(repo.root); file; [file] = await git.getChanges(repo.root)) {
      const block = file.blocks[random(file.blocks.length)];
      const mode = random(2) ? 'stage' : 'reject';
      const index = Buffer.from(repo.staged('f'), 'latin1');
      const work = Buffer.from(repo.read('f'), 'latin1');
      const expected = expectedContent(file, block, index, work, mode);
      await apply(repo, file, block, mode);
      assert.equal(repo.staged('f'), mode === 'stage' ? expected : index.toString('latin1'), `round ${round}`);
      assert.equal(repo.read('f'), mode === 'reject' ? expected : work.toString('latin1'), `round ${round}`);
    }
  }
}));

test('autocrlf: LF in the index, CRLF on disk', () => withRepo(async (repo) => {
  repo.git('config', 'core.autocrlf', 'true');
  repo.commit({ 'f.txt': numbers(5).join('\r\n') + '\r\n' });
  repo.write('f.txt', ['X', ...numbers(5), 'Y'].join('\r\n') + '\r\n');
  let [file] = await git.getChanges(repo.root);
  await apply(repo, file, file.blocks[0], 'stage');
  [file] = await git.getChanges(repo.root);
  await apply(repo, file, file.blocks[0], 'reject');
  assert.equal(repo.read('f.txt'), ['X', ...numbers(5)].join('\r\n') + '\r\n');
  assert.equal(repo.staged('f.txt'), ['X', ...numbers(5)].join('\n') + '\n');
}));

test('a partly staged file only shows its unstaged part', () => withRepo(async (repo) => {
  repo.commit({ f: 'a\nb\nc\n' });
  repo.write('f', 'A\nb\nc\n');
  repo.git('add', 'f');
  repo.write('f', 'A\nb\nC\n');
  const [file] = await git.getChanges(repo.root);
  assert.deepEqual(file.hunks[0].lines.filter((l) => l.kind !== 'context').map((l) => l.text), ['c', 'C']);
}));

test('file-level kinds, staging and restoring', () => withRepo(async (repo) => {
  repo.commit({
    'gone [1]*.txt': 'bye\n', 'bin.dat': Buffer.from([0, 1]), 'mode.sh': 'x\n', 'old.txt': numbers(9).join('\n'), 'type.txt': 'x\n',
  });
  fs.rmSync(path.join(repo.root, 'gone [1]*.txt'));
  repo.write('bin.dat', Buffer.from([0, 2]));
  fs.chmodSync(path.join(repo.root, 'mode.sh'), 0o755);
  fs.renameSync(path.join(repo.root, 'old.txt'), path.join(repo.root, 'renamed.txt'));
  repo.git('add', '-N', 'renamed.txt');
  fs.rmSync(path.join(repo.root, 'type.txt'));
  fs.symlinkSync('mode.sh', path.join(repo.root, 'type.txt'));
  repo.write('sub dir/new.txt', 'new');
  repo.write('intent.txt', 'intent\n');
  repo.git('add', '-N', 'intent.txt');
  repo.write('.gitignore', 'ignored\n');
  repo.write('ignored', 'x');

  const files = await git.getChanges(repo.root);
  assert.deepEqual(Object.fromEntries(files.map((f) => [f.path, f.kind])), {
    '.gitignore': 'untracked', 'bin.dat': 'binary', 'gone [1]*.txt': 'deleted', 'intent.txt': 'added', 'mode.sh': 'mode',
    'renamed.txt': 'renamed', 'sub dir/new.txt': 'untracked', 'type.txt': 'typechange',
  });

  await git.restoreFile(repo.root, 'gone [1]*.txt');
  assert.equal(repo.read('gone [1]*.txt'), 'bye\n');
  fs.rmSync(path.join(repo.root, 'intent.txt'));
  await git.forgetFile(repo.root, 'intent.txt');
  await git.stageFiles(repo.root, (await git.getChanges(repo.root)));
  assert.deepEqual(await git.getChanges(repo.root), []);
  assert.equal(repo.git('diff', '--cached', '--name-status', '-M').trim().split('\n').length, 6);
}));

test('merge conflicts are reported once and without blocks', () => withRepo(async (repo) => {
  repo.commit({ f: 'base\n', g: 'g\n' });
  repo.git('checkout', '-q', '-b', 'other');
  repo.commit({ f: 'other\n' });
  repo.git('checkout', '-q', '-');
  repo.commit({ f: 'mine\n' });
  assert.throws(() => repo.git('merge', 'other'));
  repo.write('g', 'G\n');
  const files = await git.getChanges(repo.root);
  assert.deepEqual(files.map((f) => [f.path, f.kind, f.blocks.length]), [['f', 'conflict', 0], ['g', 'modified', 1]]);
}));

test("the user's git config does not change the result", () => withRepo(async (repo) => {
  repo.commit({ 'd/f': numbers(20).join('\n') + '\n' });
  repo.write('d/f', numbers(20).join('\n') + '\nextra \n');
  const plain = await git.getChanges(repo.root);
  for (const [key, value] of [
    ['diff.noprefix', 'true'], ['diff.mnemonicPrefix', 'true'], ['color.ui', 'always'], ['diff.external', 'false'],
    ['diff.context', '0'], ['diff.interHunkContext', '50'], ['apply.whitespace', 'error'],
  ]) {
    repo.git('config', key, value);
  }
  assert.deepEqual(await git.getChanges(repo.root), plain);
  await apply(repo, plain[0], plain[0].blocks[0], 'stage');
  assert.equal(repo.staged('d/f'), repo.read('d/f'));
}));

test('finds repos, and tells "no repo" from "no git"', () => withRepo(async (repo) => {
  repo.write('a/b/c.txt', '');
  assert.equal((await git.findRepo(path.join(repo.root, 'a/b')))?.root, repo.root);
  assert.equal(await git.findRepo(path.parse(repo.root).root), undefined);
  git.setGitPath('/does/not/exist');
  await assert.rejects(git.findRepo(repo.root), git.GitNotFoundError);
  git.setGitPath(undefined);
}));
