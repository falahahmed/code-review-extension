/** Turns a file's diff into the text of its review document. Nothing here depends on VS Code. */
import { FileDiff, LineKind, decodeText, firstLine, splitLines } from './diffParser';

export interface DocLine {
  kind: LineKind;
  oldLine?: number;
  newLine?: number;
  /** Something about the line that its text cannot show. */
  note?: string;
}

export interface DocBlock {
  key: string;
  startLine: number;
  /** Inclusive. */
  endLine: number;
}

export interface ReviewDocument {
  text: string;
  /** One entry per document line; empty for files that only show a notice. */
  lines: DocLine[];
  blocks: DocBlock[];
  fingerprint: string;
}

/** The staged file does not fit the diff: something changed between reading the two. */
export class OutdatedDiffError extends Error {}

export function noticeDocument(text: string, fingerprint = ''): ReviewDocument {
  return { text, lines: [], blocks: [], fingerprint };
}

/** New and deleted files are fully covered by their hunks; others need the staged content too. */
export function needsIndexContent(file: FileDiff): boolean {
  return file.kind === 'modified' && file.blocks.length > 0;
}

export function buildReviewDocument(file: FileDiff, indexContent: Buffer = Buffer.alloc(0)): ReviewDocument {
  if (!file.blocks.length) {
    return noticeDocument(`${file.path}\n\n${file.notice ?? ''}`, file.fingerprint);
  }
  const base = splitLines(indexContent);
  const text: string[] = [];
  const lines: DocLine[] = [];
  const blocks: DocBlock[] = [];
  let oldLine = 1;
  let newLine = 1;

  const push = (kind: LineKind, raw: string, note?: string) => {
    lines.push({
      kind,
      oldLine: kind === 'add' ? undefined : oldLine++,
      newLine: kind === 'del' ? undefined : newLine++,
      note,
    });
    text.push(displayText(raw));
  };
  const pushUnchangedUntil = (end: number) => {
    while (oldLine < end) {
      const line = base[oldLine - 1];
      if (!line) {
        throw new OutdatedDiffError();
      }
      push('context', line.text);
    }
  };

  file.hunks.forEach((hunk, hunkIndex) => {
    pushUnchangedUntil(firstLine(hunk.oldStart, hunk.oldCount));
    const hunkBlocks = file.blocks.filter((block) => block.hunkIndex === hunkIndex);
    const firstDocLine = lines.length;
    hunk.lines.forEach((line, i) => {
      if (base.length && line.kind !== 'add' && base[oldLine - 1]?.text !== line.text) {
        throw new OutdatedDiffError();
      }
      const block = hunkBlocks.find((b) => i >= b.start && i < b.end);
      push(line.kind, line.text, block && lineNote(hunk.lines.slice(block.start, block.end), line));
    });
    for (const block of hunkBlocks) {
      blocks.push({
        key: block.key,
        startLine: firstDocLine + block.start,
        endLine: firstDocLine + block.end - 1,
      });
    }
  });
  pushUnchangedUntil(base.length + 1);

  if (text[0].startsWith('\uFEFF')) {
    text[0] = text[0].slice(1);
  }
  return { text: text.join('\n'), lines, blocks, fingerprint: file.fingerprint };
}

/** The editor treats every \r as a line break, which would shift all following lines. */
function displayText(raw: string): string {
  return decodeText(raw.replace(/\r$/, '')).replace(/\r/g, '\u240D');
}

function lineNote(blockLines: { kind: LineKind; text: string }[], line: { text: string; noEol: boolean }): string | undefined {
  if (line.noEol) {
    return 'No newline at end of file';
  }
  // Without this, a change from CRLF to LF looks like two identical lines.
  const endings = new Set(blockLines.map((l) => l.text.endsWith('\r')));
  return endings.size > 1 ? (line.text.endsWith('\r') ? 'CRLF' : 'LF') : undefined;
}

/** Index of the block that contains a document line, or -1. */
export function blockAt(doc: ReviewDocument, line: number): number {
  return doc.blocks.findIndex((block) =>
    line >= block.startLine && line <= block.endLine);
}


export function lineCounts(doc: ReviewDocument): { added: number; removed: number } {
  const count = (kind: LineKind) => doc.lines.filter((line) => line.kind === kind).length;
  return { added: count('add'), removed: count('del') };
}

/**
 * Index of the block being looked at: the one at or above the cursor, or the first one on screen
 * once the cursor has been scrolled out of view.
 */
export function currentBlock(doc: ReviewDocument, cursor: number, firstVisible: number, lastVisible: number): number {
  if (cursor < firstVisible || cursor > lastVisible) {
    const onScreen = doc.blocks.findIndex((block) => block.endLine >= firstVisible && block.startLine <= lastVisible);
    if (onScreen >= 0) {
      return onScreen;
    }
  }
  const line = cursor < firstVisible || cursor > lastVisible ? firstVisible : cursor;
  return Math.max(0, doc.blocks.findLastIndex((block) => block.startLine <= line));
}
