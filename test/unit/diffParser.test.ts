import * as assert from 'assert/strict';
import { test } from 'node:test';
import { buildBlockPatch, findBlock, parseDiff, untrackedFile } from '../../src/diffParser';

const HEADER = ['diff --git a/f.txt b/f.txt', 'index 1111111..2222222 100644', '--- a/f.txt', '+++ b/f.txt'];
const diff = (...lines: string[]) => Buffer.from([...lines, ''].join('\n'), 'latin1');
const patch = (...args: Parameters<typeof buildBlockPatch>) => buildBlockPatch(...args).toString('latin1');
const expected = (...lines: string[]) => [HEADER[0], HEADER[2], HEADER[3], ...lines, ''].join('\n');

test('added-only hunk', () => {
  const [file] = parseDiff(diff(...HEADER, '@@ -1,2 +1,3 @@', ' a', '+new', ' b'));
  assert.equal(file.kind, 'modified');
  assert.equal(file.path, 'f.txt');
  assert.equal(file.blocks.length, 1);
  assert.equal(patch(file, file.blocks[0], 'stage'), expected('@@ -1,2 +1,3 @@', ' a', '+new', ' b'));
});

test('removed-only hunk', () => {
  const [file] = parseDiff(diff(...HEADER, '@@ -1,3 +1,2 @@ section', ' a', '-gone', ' b'));
  assert.equal(file.blocks.length, 1);
  assert.equal(patch(file, file.blocks[0], 'reject'), expected('@@ -1,3 +1,2 @@', ' a', '-gone', ' b'));
});

test('lines that look like diff headers are content', () => {
  const [file, second] = parseDiff(diff(...HEADER, '@@ -1,2 +1,2 @@', '--- a/x', '+++ b/x', ' diff --git a/y b/y'));
  assert.equal(second, undefined);
  assert.deepEqual(file.hunks[0].lines.map((l) => [l.kind, l.text]), [
    ['del', '-- a/x'], ['add', '++ b/x'], ['context', 'diff --git a/y b/y'],
  ]);
});

test('mixed hunk splits into blocks; the other block becomes context', () => {
  const [file] = parseDiff(diff(...HEADER, '@@ -10,4 +12,5 @@', ' a', '-b', '+B', ' c', '+c2', ' d'));
  assert.equal(file.blocks.length, 2);
  const [first, second] = file.blocks;
  assert.equal(patch(file, first, 'stage'), expected('@@ -10,4 +10,4 @@', ' a', '-b', '+B', ' c', ' d'));
  assert.equal(patch(file, second, 'stage'), expected('@@ -10,4 +10,5 @@', ' a', ' b', ' c', '+c2', ' d'));
  assert.equal(patch(file, first, 'reject'), expected('@@ -12,5 +12,5 @@', ' a', '-b', '+B', ' c', ' c2', ' d'));
  assert.equal(patch(file, second, 'reject'), expected('@@ -12,4 +12,5 @@', ' a', ' B', ' c', '+c2', ' d'));
});

test('no newline at end of file, on either side', () => {
  const marker = '\\ No newline at end of file';
  const body = ['@@ -1,2 +1,2 @@', ' a', '-b', marker, '+b'];
  const [file] = parseDiff(diff(...HEADER, ...body));
  assert.deepEqual(file.hunks[0].lines.map((l) => l.noEol), [false, true, false]);
  assert.equal(patch(file, file.blocks[0], 'stage'), expected(...body));

  const added = ['@@ -1,2 +1,2 @@', ' a', '-b', '+b', marker];
  const [other] = parseDiff(diff(...HEADER, ...added));
  assert.equal(patch(other, other.blocks[0], 'stage'), expected(...added));
});

test('several hunks and several files', () => {
  const files = parseDiff(diff(
    ...HEADER, '@@ -1 +1 @@', '-a', '+A', '@@ -20,0 +21,2 @@', '+x', '+y',
    'diff --git a/g.txt b/g.txt', 'deleted file mode 100644', 'index 1..0', '--- a/g.txt', '+++ /dev/null',
    '@@ -1 +0,0 @@', '-bye',
  ));
  assert.deepEqual(files.map((f) => [f.path, f.kind, f.blocks.length]), [['f.txt', 'modified', 2], ['g.txt', 'deleted', 1]]);
  assert.equal(patch(files[0], files[0].blocks[1], 'stage'), expected('@@ -20,0 +21,2 @@', '+x', '+y'));
});

test('quoted, spaced and unicode paths', () => {
  const files = parseDiff(Buffer.from([
    'diff --git "a/q\\"\\t.txt" "b/q\\"\\t.txt"', 'index 1..2 100644', '--- "a/q\\"\\t.txt"', '+++ "b/q\\"\\t.txt"', '@@ -1 +1 @@', '-a', '+b',
    'diff --git a/my b/é.txt b/my b/é.txt', 'old mode 100644', 'new mode 100755',
    'diff --git a/a b.txt b/a b.txt', 'index 1..2 100644', '--- a/a b.txt\t', '+++ b/a b.txt\t', '@@ -1 +1 @@', '-a', '+b', '',
  ].join('\n')));
  assert.deepEqual(files.map((f) => [f.path, f.kind]), [['q"\t.txt', 'modified'], ['my b/é.txt', 'mode'], ['a b.txt', 'modified']]);
});

test('renames, binary files and submodules get a notice and no blocks', () => {
  const files = parseDiff(diff(
    'diff --git a/old.txt b/new.txt', 'similarity index 90%', 'rename from old.txt', 'rename to new.txt', 'index 1..2 100644', '--- a/old.txt', '+++ b/new.txt', '@@ -1 +1 @@', '-a', '+b',
    'diff --git a/i.png b/i.png', 'index 1..2 100644', 'Binary files a/i.png and b/i.png differ',
    'diff --git a/sub b/sub', 'index 1..2 160000', '--- a/sub', '+++ b/sub', '@@ -1 +1 @@', '-Subproject commit 1', '+Subproject commit 2',
  ));
  assert.deepEqual(files.map((f) => [f.path, f.kind, f.blocks.length, !!f.notice]), [
    ['new.txt', 'renamed', 0, true], ['i.png', 'binary', 0, true], ['sub', 'submodule', 0, true],
  ]);
  assert.equal(files[0].oldPath, 'old.txt');
});

test('a stale block only matches itself, not an identical block elsewhere', () => {
  const before = parseDiff(diff(...HEADER, '@@ -1,2 +1,3 @@', '+x', ' a', ' b', '@@ -20,2 +21,3 @@', ' c', '+x', ' d'))[0];
  // The first block was staged meanwhile, which shifts the old side of the second.
  const after = parseDiff(diff(...HEADER, '@@ -21,2 +21,3 @@', ' c', '+x', ' d'))[0];
  assert.equal(findBlock(after, before.blocks[0].key), undefined);
  assert.equal(findBlock(after, before.blocks[1].key), after.blocks[0]);
});

test('untracked files', () => {
  assert.equal(untrackedFile('a', Buffer.from('x\ny')).blocks.length, 1);
  assert.equal(untrackedFile('a', Buffer.from('x\ny')).hunks[0].lines[1].noEol, true);
  assert.equal(untrackedFile('a', Buffer.from('')).blocks.length, 0);
  assert.match(untrackedFile('a', Buffer.from([1, 0, 2])).notice!, /binary/);
});
