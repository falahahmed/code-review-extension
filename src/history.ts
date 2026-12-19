/**
 * Undo for accepted and rejected changes. Nothing here depends on VS Code.
 *
 * Every action stores what it changed as a before and an after state: index entries for accepts,
 * file copies for rejects. Undoing puts the before state back. If the file has changed since, the
 * action's own change is merged out of it, and the undo is refused when that would overlap.
 */
import { createHash, randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { gunzip, gzip } from 'zlib';
import {
  GitEntry, mergeContent, readBlob, readHeadEntries, readIndexEntries, writeBlob, writeIndexEntries,
} from './git';

const MB = 1024 * 1024;
export const LIMITS = { entries: 50, fileBytes: 20 * MB, totalBytes: 100 * MB };

/** A file on disk. `hash` names the saved copy of its content, or of a symlink's target. */
export interface SavedFile {
  link: boolean;
  executable: boolean;
  hash: string;
}

export interface Change {
  root: string;
  path: string;
  /** Set for accepts. `head` tells whether the change has been committed since. */
  index?: { before: GitEntry; after: GitEntry; head: GitEntry };
  /** Set for rejects. */
  file?: { before: SavedFile | null; after: SavedFile | null };
}

export interface ActionInfo {
  action: 'accept' | 'reject';
  scope: 'block' | 'file' | 'all';
  /** Key of the block, for going back to it after an undo. */
  blockKey?: string;
}

export interface HistoryEntry extends ActionInfo {
  id: string;
  time: number;
  changes: Change[];
}

export interface Target {
  root: string;
  path: string;
  /** The index only holds a `git add -N` placeholder, which counts as "not staged". */
  placeholder?: boolean;
}

/** `unchanged`: there was nothing to undo any more. `blocked`: later edits to this file are in the way. */
export type UndoResult = 'done' | 'unchanged' | { blocked: Change };

export class History {
  /** Newest first. */
  entries: HistoryEntry[] = [];
  onChange: () => void = () => undefined;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly dir: string, private readonly limits = LIMITS) {}

  async load(): Promise<void> {
    try {
      this.entries = JSON.parse(await fs.promises.readFile(this.indexFile, 'utf8')) as HistoryEntry[];
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' && !(error instanceof SyntaxError)) {
        throw error;
      }
    }
    this.onChange();
  }

  /** Whether a file is small enough to keep a copy of. */
  async canSave(file: string): Promise<boolean> {
    const stat = await lstat(file);
    return !stat || stat.size <= this.limits.fileBytes;
  }

  /** Runs `task` and remembers what it changed in `targets`, even if it fails halfway. */
  async record(info: ActionInfo, targets: Target[], task: () => Promise<void>): Promise<void> {
    const before = await this.snapshot(info, targets, true);
    try {
      await task();
    } finally {
      const after = await this.snapshot(info, targets, false);
      const changes = before
        .map((change, i): Change => ({
          ...change,
          index: change.index && { ...change.index, after: after[i].index!.before },
          file: change.file && { ...change.file, after: after[i].file!.before },
        }))
        .filter((c) => (c.index ? c.index.before !== c.index.after : !sameFile(c.file!.before, c.file!.after)));
      if (changes.length) {
        this.entries.unshift({ ...info, id: randomUUID(), time: Date.now(), changes });
        await this.save();
      }
    }
  }

  /** Undoes an action, or only its part in one of the files. */
  async undo(entry: HistoryEntry, only?: Change): Promise<UndoResult> {
    // Work everything out first, so that a blocked undo touches nothing.
    const steps: (() => Promise<void>)[] = [];
    const indexUpdates = new Map<string, Map<string, GitEntry>>();
    for (const change of only ? [only] : entry.changes) {
      if (change.index) {
        const { before, after } = change.index;
        const current = (await readIndexEntries(change.root, [change.path])).get(change.path) ?? null;
        if (current === before) {
          continue;
        }
        const next = current === after ? before : await mergeEntry(change.root, current, after, before);
        if (next === undefined || (next && !(await blobExists(change.root, next)))) {
          return { blocked: change };
        }
        const updates = indexUpdates.get(change.root) ?? new Map<string, GitEntry>();
        indexUpdates.set(change.root, updates.set(change.path, next));
      } else if (change.file) {
        const { before, after } = change.file;
        const target = path.join(change.root, change.path);
        const current = await readFile(target);
        const currentState = current && describe(current);
        if (sameFile(currentState, before)) {
          continue;
        }
        const saved = before && (await this.readObject(before.hash));
        let content = saved;
        if (before && !saved) {
          return { blocked: change };
        }
        if (!sameFile(currentState, after)) {
          const base = after && (await this.readObject(after.hash));
          if (!current || !base || !saved || current.link || after.link || before!.link) {
            return { blocked: change };
          }
          content = await mergeContent(current.content, base, saved);
          if (!content) {
            return { blocked: change };
          }
        }
        steps.push(() => writeFile(target, before && { ...before, content: content! }));
      }
    }
    for (const [root, updates] of indexUpdates) {
      steps.push(() => writeIndexEntries(root, updates));
    }
    for (const step of steps) {
      await step();
    }
    await this.remove(entry, only);
    return steps.length ? 'done' : 'unchanged';
  }

  /** Forgets accepts that have been committed: undoing those would stage a reversal. */
  async dropCommitted(): Promise<void> {
    const byRoot = new Map<string, Set<string>>();
    for (const change of this.entries.flatMap((entry) => entry.changes)) {
      if (change.index) {
        byRoot.set(change.root, (byRoot.get(change.root) ?? new Set()).add(change.path));
      }
    }
    const committed = new Set<Change>();
    for (const [root, paths] of byRoot) {
      if (!fs.existsSync(root)) {
        continue; // Perhaps on a drive that is not mounted right now.
      }
      const head = await readHeadEntries(root, [...paths]);
      for (const change of this.entries.flatMap((entry) => entry.changes)) {
        if (change.root === root && change.index && head.has(change.path) && head.get(change.path) !== change.index.head) {
          committed.add(change);
        }
      }
    }
    if (committed.size) {
      this.entries = this.entries
        .map((entry) => ({ ...entry, changes: entry.changes.filter((change) => !committed.has(change)) }))
        .filter((entry) => entry.changes.length);
      await this.save();
    }
  }

  /** Forgets an action, or only its part in one of the files. */
  async remove(entry: HistoryEntry, only?: Change): Promise<void> {
    this.entries = this.entries
      .map((other) => (other.id !== entry.id ? other : {
        ...other, changes: only ? other.changes.filter((c) => c.root !== only.root || c.path !== only.path) : [],
      }))
      .filter((other) => other.changes.length);
    await this.save();
  }

  async clear(): Promise<void> {
    this.entries = [];
    await this.save();
  }

  /** The saved content of a rejected file, if there is any. */
  savedContent(change: Change): Promise<Buffer | undefined> {
    const before = change.file?.before;
    return before ? this.readObject(before.hash) : Promise.resolve(undefined);
  }

  /** Reads the current state into the `before` fields; `after` is filled in later. */
  private async snapshot(info: ActionInfo, targets: Target[], first: boolean): Promise<Change[]> {
    if (info.action === 'reject') {
      return Promise.all(targets.map(async ({ root, path: name }): Promise<Change> => {
        const file = await readFile(path.join(root, name), this.limits.fileBytes);
        if (file) {
          // Without the copy from before, a reject could not be undone, so a failure stops it.
          // The one from after only helps to merge.
          await this.writeObject(file.content).catch((error) => {
            if (first) {
              throw error;
            }
          });
        }
        return { root, path: name, file: { before: file && describe(file), after: null } };
      }));
    }
    const changes: Change[] = [];
    for (const root of new Set(targets.map((target) => target.root))) {
      const own = targets.filter((target) => target.root === root);
      const paths = own.map((target) => target.path);
      const [index, head] = await Promise.all([
        readIndexEntries(root, paths),
        first ? readHeadEntries(root, paths) : new Map<string, GitEntry>(),
      ]);
      for (const { path: name, placeholder } of own) {
        changes.push({
          root,
          path: name,
          index: {
            before: first && placeholder ? null : index.get(name) ?? null,
            after: null,
            head: head.get(name) ?? null,
          },
        });
      }
    }
    return changes;
  }

  private get indexFile(): string {
    return path.join(this.dir, 'history.json');
  }

  private objectFile(hash: string): string {
    return path.join(this.dir, 'objects', hash);
  }

  private async writeObject(content: Buffer): Promise<void> {
    const file = this.objectFile(hashOf(content));
    if (!fs.existsSync(file)) {
      await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
      await writeAtomically(file, await promisify(gzip)(content));
    }
  }

  private async readObject(hash: string): Promise<Buffer | undefined> {
    try {
      return await promisify(gunzip)(await fs.promises.readFile(this.objectFile(hash)));
    } catch {
      return undefined;
    }
  }

  private save(): Promise<void> {
    const result = this.saving.then(async () => {
      await this.applyLimits();
      await fs.promises.mkdir(this.dir, { recursive: true, mode: 0o700 });
      await writeAtomically(this.indexFile, Buffer.from(JSON.stringify(this.entries)));
      this.onChange();
    });
    this.saving = result.catch(() => undefined);
    return result;
  }

  /** Drops the oldest entries over the limits, then the copies nobody needs any more. */
  private async applyLimits(): Promise<void> {
    const folder = path.join(this.dir, 'objects');
    const names = await fs.promises.readdir(folder).catch(() => [] as string[]);
    const sizes = new Map(await Promise.all(names.map(async (name) =>
      [name, (await lstat(path.join(folder, name)))?.size ?? 0] as const)));
    const kept = new Set<string>();
    let total = 0;
    let count = 0;
    for (const entry of this.entries.slice(0, this.limits.entries)) {
      const hashes = new Set(entry.changes
        .flatMap((change) => [change.file?.before?.hash, change.file?.after?.hash])
        .filter((hash): hash is string => !!hash && !kept.has(hash)));
      const size = [...hashes].reduce((sum, hash) => sum + (sizes.get(hash) ?? 0), 0);
      if (count > 0 && total + size > this.limits.totalBytes) {
        break;
      }
      hashes.forEach((hash) => kept.add(hash));
      total += size;
      count++;
    }
    this.entries = this.entries.slice(0, count);
    await Promise.all(names.filter((name) => !kept.has(name)).map((name) =>
      fs.promises.rm(path.join(folder, name), { force: true })));
  }
}

interface FileContent {
  link: boolean;
  executable: boolean;
  content: Buffer;
}

function hashOf(content: Buffer): string {
  return createHash('sha1').update(content).digest('hex');
}

function describe({ link, executable, content }: FileContent): SavedFile {
  return { link, executable, hash: hashOf(content) };
}

function sameFile(a: SavedFile | null, b: SavedFile | null): boolean {
  return a === b || (!!a && !!b && a.hash === b.hash && a.link === b.link && a.executable === b.executable);
}

async function lstat(file: string): Promise<fs.Stats | undefined> {
  try {
    return await fs.promises.lstat(file);
  } catch (error) {
    if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) {
      return undefined;
    }
    throw error;
  }
}

async function readFile(file: string, maxBytes = Infinity): Promise<FileContent | null> {
  const stat = await lstat(file);
  if (!stat) {
    return null;
  }
  if (stat.size > maxBytes) {
    throw new Error(`${path.basename(file)} is too large to keep a copy for undo.`);
  }
  const link = stat.isSymbolicLink();
  return {
    link,
    executable: !link && (stat.mode & 0o111) !== 0,
    content: link ? Buffer.from(await fs.promises.readlink(file)) : await fs.promises.readFile(file),
  };
}

async function writeFile(file: string, next: FileContent | null): Promise<void> {
  const stat = await lstat(file);
  if (stat && (!next || next.link || stat.isSymbolicLink())) {
    await fs.promises.unlink(file);
  }
  if (!next) {
    return;
  }
  await fs.promises.mkdir(path.dirname(file), { recursive: true });
  if (next.link) {
    await fs.promises.symlink(next.content.toString(), file);
    return;
  }
  await fs.promises.writeFile(file, next.content);
  const { mode } = await fs.promises.stat(file);
  if (process.platform !== 'win32' && ((mode & 0o111) !== 0) !== next.executable) {
    // Like git: executable for everyone who may read it.
    await fs.promises.chmod(file, next.executable ? mode | ((mode & 0o444) >> 2) : mode & ~0o111);
  }
}

async function writeAtomically(file: string, content: Buffer): Promise<void> {
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    await fs.promises.writeFile(temporary, content, { mode: 0o600 });
    await fs.promises.rename(temporary, file);
  } catch (error) {
    await fs.promises.rm(temporary, { force: true });
    throw error;
  }
}

async function mergeEntry(
  root: string, current: GitEntry, base: GitEntry, target: GitEntry,
): Promise<GitEntry | undefined> {
  const isFile = (entry: GitEntry): entry is string => !!entry?.startsWith('100');
  if (!isFile(current) || !isFile(base) || !isFile(target)) {
    return undefined;
  }
  const [[mode, ...a], [baseMode, ...b], [targetMode, ...c]] = [current, base, target].map((entry) => entry.split(' '));
  try {
    const [x, y, z] = await Promise.all([a[0], b[0], c[0]].map((oid) => readBlob(root, oid)));
    const merged = await mergeContent(x, y, z);
    return merged && `${mode === baseMode ? targetMode : mode} ${await writeBlob(root, merged)}`;
  } catch {
    return undefined;
  }
}

/** Unstaged blobs disappear when git cleans up, usually after two weeks. */
async function blobExists(root: string, entry: string): Promise<boolean> {
  const [mode, oid] = entry.split(' ');
  return mode === '160000' || readBlob(root, oid).then(() => true, () => false);
}
