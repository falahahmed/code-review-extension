/**
 * Unified diff parsing and single-block patch building.
 *
 * Diff text is handled as latin1 strings, so each character is exactly one byte. That keeps
 * patches byte-for-byte identical to what git printed, whatever the file's encoding or line
 * endings. Use `decodeText` before showing anything to a person.
 */
import { createHash } from 'crypto';

export type LineKind = 'context' | 'add' | 'del';

export interface DiffLine {
  kind: LineKind;
  /** Raw bytes (latin1) without the trailing \n. A CRLF line still ends in \r. */
  text: string;
  /** True when this is the last line of its side and has no trailing newline. */
  noEol: boolean;
}

export interface Hunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  lines: DiffLine[];
}

/** One continuous run of added/removed lines inside a hunk. This is the unit of review. */
export interface Block {
  key: string;
  hunkIndex: number;
  /** Range of `hunk.lines` covered by the block; `end` is exclusive. */
  start: number;
  end: number;
}

export type FileKind =
  | 'modified'
  /** New file registered with `git add -N`. */
  | 'added'
  | 'untracked'
  | 'deleted'
  | 'renamed'
  | 'binary'
  | 'mode'
  | 'typechange'
  | 'submodule'
  | 'conflict';

export interface FileDiff {
  kind: FileKind;
  /** Path relative to the repo root, with forward slashes. */
  path: string;
  /** Previous path, for renames only. */
  oldPath?: string;
  hunks: Hunk[];
  /** Empty when the file can only be accepted or rejected as a whole. */
  blocks: Block[];
  /** Explains a file that has no blocks to show. */
  notice?: string;
  /** Changes whenever the diff changes. */
  fingerprint: string;
  /** Raw `diff --git`, `---` and `+++` lines, for building patches. */
  patchHeader: string[];
}

export type PatchMode = 'stage' | 'reject';

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export function hash(...parts: (string | Buffer)[]): string {
  const h = createHash('sha1');
  for (const part of parts) {
    h.update(typeof part === 'string' ? Buffer.from(part, 'latin1') : part);
    h.update('\0');
  }
  return h.digest('hex');
}

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/** Decodes raw latin1 bytes as UTF-8, or leaves them as latin1 when they are not valid UTF-8. */
export function decodeText(raw: string): string {
  if (!/[\x80-\xff]/.test(raw)) {
    return raw;
  }
  try {
    return utf8.decode(Buffer.from(raw, 'latin1'));
  } catch {
    return raw;
  }
}

/** Undoes git's C-style quoting of unusual paths. */
function unquote(raw: string): string {
  if (!raw.startsWith('"')) {
    return raw;
  }
  const escapes: Record<string, string> = {
    a: '\x07', b: '\b', t: '\t', n: '\n', v: '\v', f: '\f', r: '\r', '"': '"', '\\': '\\',
  };
  return raw
    .slice(1, raw.lastIndexOf('"'))
    .replace(/\\([0-7]{3}|.)/g, (_, e: string) =>
      e.length === 3 ? String.fromCharCode(parseInt(e, 8)) : escapes[e] ?? e);
}

function pathFromHeader(line: string): string | undefined {
  // git appends a tab after names that contain spaces.
  const name = unquote(line.slice(4).replace(/\t$/, ''));
  return name === '/dev/null' ? undefined : decodeText(name.slice(2));
}

/** `diff --git a/P b/P`: both halves have the same length unless the file was renamed. */
function pathFromGitLine(line: string): string {
  const rest = line.slice('diff --git '.length);
  return decodeText(unquote(rest.slice(0, (rest.length - 1) / 2)).slice(2));
}

export function splitBlocks(hunks: Hunk[]): Block[] {
  const blocks: Block[] = [];
  hunks.forEach((hunk, hunkIndex) => {
    let oldLine = firstLine(hunk.oldStart, hunk.oldCount);
    let newLine = firstLine(hunk.newStart, hunk.newCount);
    let i = 0;
    while (i < hunk.lines.length) {
      if (hunk.lines[i].kind === 'context') {
        oldLine++;
        newLine++;
        i++;
        continue;
      }
      const start = i;
      const position = `${oldLine}:${newLine}`;
      const content: string[] = [];
      while (i < hunk.lines.length && hunk.lines[i].kind !== 'context') {
        const line = hunk.lines[i++];
        content.push(`${line.kind}${line.noEol ? '!' : ':'}${line.text}`);
        if (line.kind === 'del') {
          oldLine++;
        } else {
          newLine++;
        }
      }
      blocks.push({ key: `${position}:${hash(...content)}`, hunkIndex, start, end: i });
    }
  });
  return blocks;
}

/** In a hunk header, an empty range names the line *before* it. */
export function firstLine(start: number, count: number): number {
  return count === 0 ? start + 1 : start;
}

/**
 * Finds a block from an earlier diff in a fresh one. Content must be identical. Staging never
 * moves the new-side line number and rejecting never moves the old-side one, so one of the two
 * has to match as well; this stops a stale click from hitting an identical block elsewhere.
 */
export function findBlock(file: FileDiff, key: string): Block | undefined {
  const [oldLine, newLine, content] = key.split(':');
  return file.blocks.find((block) => {
    const other = block.key.split(':');
    return other[2] === content && (other[0] === oldLine || other[1] === newLine);
  });
}

export function parseDiff(output: Buffer): FileDiff[] {
  const lines = output.toString('latin1').split('\n');
  const files = new Map<string, FileDiff>();
  let i = 0;
  while (i < lines.length) {
    // Anything else here belongs to a combined diff of a conflicted file.
    if (!lines[i].startsWith('diff --git ')) {
      i++;
      continue;
    }
    const header = [lines[i++]];
    while (i < lines.length && !/^(diff --|@@ |\* Unmerged)/.test(lines[i])) {
      header.push(lines[i++]);
    }
    const hunks: Hunk[] = [];
    while (i < lines.length) {
      const match = HUNK_HEADER.exec(lines[i]);
      if (!match) {
        break;
      }
      i++;
      const hunk: Hunk = {
        oldStart: Number(match[1]),
        oldCount: Number(match[2] ?? 1),
        newStart: Number(match[3]),
        newCount: Number(match[4] ?? 1),
        lines: [],
      };
      let oldLeft = hunk.oldCount;
      let newLeft = hunk.newCount;
      while (i < lines.length && (oldLeft > 0 || newLeft > 0 || lines[i].startsWith('\\'))) {
        const line = lines[i++];
        if (line.startsWith('\\')) {
          hunk.lines[hunk.lines.length - 1].noEol = true;
          continue;
        }
        const kind: LineKind = line[0] === '+' ? 'add' : line[0] === '-' ? 'del' : 'context';
        if (kind !== 'add') {
          oldLeft--;
        }
        if (kind !== 'del') {
          newLeft--;
        }
        hunk.lines.push({ kind, text: line.slice(1), noEol: false });
      }
      hunks.push(hunk);
    }
    const file = describeFile(header, hunks);
    const earlier = files.get(file.path);
    // A file replaced by a symlink (or the reverse) is printed as a deletion plus a creation.
    files.set(file.path, earlier ? {
      ...file,
      kind: 'typechange',
      hunks: [],
      blocks: [],
      notice: 'The file type changed (for example a regular file became a symbolic link).',
      fingerprint: hash(earlier.fingerprint, file.fingerprint),
    } : file);
  }
  return [...files.values()];
}

function describeFile(header: string[], hunks: Hunk[]): FileDiff {
  const find = (prefix: string) => header.find((line) => line.startsWith(prefix));
  const oldHeader = find('--- ');
  const newHeader = find('+++ ');
  const renameFrom = find('rename from ');
  const renameTo = find('rename to ');
  const path = renameTo
    ? decodeText(unquote(renameTo.slice('rename to '.length)))
    : (newHeader && pathFromHeader(newHeader)) ??
      (oldHeader && pathFromHeader(oldHeader)) ??
      pathFromGitLine(header[0]);

  const file: FileDiff = {
    kind: 'modified',
    path,
    hunks,
    blocks: [],
    fingerprint: hash(
      ...header,
      ...hunks.flatMap((h) => [
        `${h.oldStart},${h.oldCount},${h.newStart},${h.newCount}`,
        ...h.lines.map((l) => `${l.kind}${l.noEol ? '!' : ':'}${l.text}`),
      ]),
    ),
    patchHeader: oldHeader && newHeader ? [header[0], oldHeader, newHeader] : [],
  };
  const notice = (kind: FileKind, text: string): FileDiff => ({ ...file, kind, notice: text, hunks: [] });

  if (header.some((line) => /^(index .* |(old|new|new file|deleted file) mode )160000$/.test(line))) {
    return notice('submodule', 'The submodule points to a different commit.');
  }
  if (renameFrom) {
    const oldPath = decodeText(unquote(renameFrom.slice('rename from '.length)));
    return { ...notice('renamed', `Renamed from ${oldPath}${hunks.length ? ', with edits' : ''}.`), oldPath };
  }
  const isBinary = header.some((line) => /^(Binary files |GIT binary patch)/.test(line));
  if (find('new file mode')) {
    file.kind = 'added';
  } else if (find('deleted file mode')) {
    file.kind = 'deleted';
  } else if (isBinary) {
    file.kind = 'binary';
  } else if (!hunks.length) {
    const mode = (prefix: string) => find(prefix)?.slice(prefix.length);
    return notice('mode', `File mode changed from ${mode('old mode ')} to ${mode('new mode ')}.`);
  }
  if (isBinary) {
    const what = { added: 'New binary', deleted: 'Deleted binary' }[file.kind as string] ?? 'Binary';
    file.notice = `${what} file. Its contents cannot be shown.`;
  } else if (!hunks.length) {
    file.notice = file.kind === 'added' ? 'New empty file.' : 'Deleted empty file.';
  }
  file.blocks = splitBlocks(hunks);
  return file;
}

/**
 * Builds a patch that contains only `block`.
 *
 * Other blocks in the same hunk are folded into the context, as they look in the file the patch
 * is applied to: the index when staging (their change has not happened yet), or the working tree
 * when rejecting (it has).
 */
export function buildBlockPatch(file: FileDiff, block: Block, mode: PatchMode): Buffer {
  const hunk = file.hunks[block.hunkIndex];
  const dropped: LineKind = mode === 'stage' ? 'add' : 'del';
  const body: string[] = [];
  let oldCount = 0;
  let newCount = 0;
  hunk.lines.forEach((line, i) => {
    const inBlock = i >= block.start && i < block.end;
    if (!inBlock && line.kind === dropped) {
      return;
    }
    const kind = inBlock ? line.kind : 'context';
    if (kind !== 'add') {
      oldCount++;
    }
    if (kind !== 'del') {
      newCount++;
    }
    body.push((kind === 'add' ? '+' : kind === 'del' ? '-' : ' ') + line.text);
    if (line.noEol) {
      body.push('\\ No newline at end of file');
    }
  });
  // The patch holds a single hunk, so both sides begin at the same line.
  const first = mode === 'stage'
    ? firstLine(hunk.oldStart, hunk.oldCount)
    : firstLine(hunk.newStart, hunk.newCount);
  const range = (count: number) => `${count === 0 ? first - 1 : first},${count}`;
  const header = [...file.patchHeader, `@@ -${range(oldCount)} +${range(newCount)} @@`];
  return Buffer.from([...header, ...body].join('\n') + '\n', 'latin1');
}

/** Describes an untracked file as one fully added block. */
export function untrackedFile(path: string, content: Buffer): FileDiff {
  const file: FileDiff = {
    kind: 'untracked', path, hunks: [], blocks: [], patchHeader: [], fingerprint: hash('untracked', content),
  };
  if (content.length === 0) {
    return { ...file, notice: 'New empty file.' };
  }
  // The same test git uses to decide that a file is binary.
  if (content.subarray(0, 8000).includes(0)) {
    return { ...file, notice: 'New binary file. Its contents cannot be shown.' };
  }
  const lines = splitLines(content).map((line): DiffLine => ({ kind: 'add', ...line }));
  file.hunks = [{ oldStart: 0, oldCount: 0, newStart: 1, newCount: lines.length, lines }];
  file.blocks = splitBlocks(file.hunks);
  return file;
}

export function splitLines(content: Buffer): { text: string; noEol: boolean }[] {
  if (content.length === 0) {
    return [];
  }
  const lines = content.toString('latin1').split('\n');
  const endsWithNewline = lines[lines.length - 1] === '';
  if (endsWithNewline) {
    lines.pop();
  }
  return lines.map((text, i) => ({ text, noEol: !endsWithNewline && i === lines.length - 1 }));
}
