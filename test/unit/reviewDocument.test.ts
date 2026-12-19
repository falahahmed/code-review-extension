import * as assert from 'assert/strict';
import { test } from 'node:test';
import { parseDiff, untrackedFile } from '../../src/diffParser';
import { OutdatedDiffError, blockAt, buildReviewDocument, currentBlock, lineCounts } from '../../src/reviewDocument';

const HEADER = 'diff --git a/f b/f\nindex 1..2 100644\n--- a/f\n+++ b/f\n';

test('interleaves removed and added lines with the whole file', () => {
  const [file] = parseDiff(Buffer.from(`${HEADER}@@ -2,3 +2,4 @@\n b\n-c\n+C\n+C2\n d\n`));
  const doc = buildReviewDocument(file, Buffer.from('a\nb\nc\nd\ne\n'));
  assert.equal(doc.text, 'a\nb\nc\nC\nC2\nd\ne');
  assert.deepEqual(doc.lines.map((l) => [l.oldLine, l.newLine]), [
    [1, 1], [2, 2], [3, undefined], [undefined, 3], [undefined, 4], [4, 5], [5, 6],
  ]);
  assert.deepEqual(doc.blocks.map((b) => [b.startLine, b.endLine]), [[2, 4]]);
  assert.deepEqual([1, 2, 4, 5].map((line) => blockAt(doc, line)), [-1, 0, 0, -1]);
});

test('counts lines and finds the current block', () => {
  const [file] = parseDiff(Buffer.from(
    `${HEADER}@@ -1,2 +1,3 @@\n a\n+x\n b\n@@ -9,3 +10,2 @@\n i\n-j\n k\n`));
  const doc = buildReviewDocument(file, Buffer.from('a\nb\nc\nd\ne\nf\ng\nh\ni\nj\nk\n'));
  assert.deepEqual(lineCounts(doc), { added: 1, removed: 1 });
  assert.deepEqual(doc.blocks.map((b) => b.startLine), [1, 10]);
  const at = (cursor: number) => currentBlock(doc, cursor, 0, 11);
  assert.deepEqual([0, 1, 5, 10, 11].map(at), [0, 0, 0, 1, 1]);
  // The cursor is off screen: what is visible counts.
  assert.equal(currentBlock(doc, 1, 8, 11), 1);
  assert.equal(currentBlock(doc, 11, 0, 5), 0);
  assert.equal(currentBlock(doc, 11, 3, 6), 0);
});

test('shows line ending changes, stray \\r and a missing final newline', () => {
  const [file] = parseDiff(Buffer.from(
    `${HEADER}@@ -1,2 +1,2 @@\n-a\r\n-b\rc\n\\ No newline at end of file\n+a\n+b\rc\n`));
  const doc = buildReviewDocument(file, Buffer.from('a\r\nb\rc'));
  assert.equal(doc.text, 'a\nb\u240Dc\na\nb\u240Dc');
  assert.deepEqual(doc.lines.map((l) => l.note), ['CRLF', 'No newline at end of file', 'LF', 'LF']);
});

test('detects a staged file that does not match the diff', () => {
  const [file] = parseDiff(Buffer.from(`${HEADER}@@ -1,2 +1,2 @@\n a\n-b\n+B\n`));
  assert.throws(() => buildReviewDocument(file, Buffer.from('a\nx\n')), OutdatedDiffError);
});

test('new files, with UTF-8, other encodings and a byte order mark', () => {
  const doc = (content: Buffer) => buildReviewDocument(untrackedFile('f', content)).text;
  assert.equal(doc(Buffer.from('\uFEFFé\n')), 'é');
  assert.equal(doc(Buffer.from([0xe9, 0x0a])), 'é');
  assert.equal(doc(Buffer.alloc(0)), 'f\n\nNew empty file.');
});
