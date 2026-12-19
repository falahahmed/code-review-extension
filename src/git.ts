/** Everything that talks to git. Nothing here depends on VS Code. */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { FileDiff, PatchMode, hash, parseDiff, untrackedFile } from './diffParser';

export class GitError extends Error {
  constructor(readonly args: readonly string[], readonly stderr: string) {
    super(stderr.trim() || `git ${args[0]} failed`);
  }
}

export class GitNotFoundError extends Error {
  constructor() {
    super('Git was not found. Install git, or set its location in the "git.path" setting.');
  }
}

let gitPath = 'git';

export function setGitPath(value: string | undefined): void {
  gitPath = value || 'git';
}

/** Config that would otherwise change the output we parse or how patches are applied. */
const FIXED_CONFIG = [
  'core.quotePath=false',
  'diff.noprefix=false',
  'diff.mnemonicPrefix=false',
  'diff.suppressBlankEmpty=false',
  'apply.ignoreWhitespace=no',
].flatMap((entry) => ['-c', entry]);

function gitEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    LC_ALL: 'C',
    // Reading must not rewrite the index: that would wake our own file watcher.
    GIT_OPTIONAL_LOCKS: '0',
    // File names such as "a[1]*.txt" are names, not patterns.
    GIT_LITERAL_PATHSPECS: '1',
    GIT_TERMINAL_PROMPT: '0',
  };
  // Set when the editor is started from a git hook; they would point us at the wrong repo.
  for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_PREFIX']) {
    delete env[name];
  }
  return env;
}

export function runGit(cwd: string, args: string[], input?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      gitPath,
      [...FIXED_CONFIG, ...args],
      { cwd, env: gitEnv(), encoding: 'buffer', maxBuffer: 512 * 1024 * 1024, windowsHide: true },
      (error, stdout, stderr) => {
        if (!error) {
          resolve(stdout);
        } else if ((error as NodeJS.ErrnoException).code === 'ENOENT' && fs.existsSync(cwd)) {
          reject(new GitNotFoundError());
        } else {
          reject(new GitError(args, stderr.toString('utf8') || error.message));
        }
      },
    );
    // git may exit before it has read everything; its exit code already reports that.
    child.stdin?.on('error', () => undefined);
    child.stdin?.end(input);
  });
}

export interface Repo {
  root: string;
  /** Where the index lives. Outside `root` for linked worktrees and submodules. */
  gitDir: string;
}

/** The repo that contains `dir`, or undefined when it is not in one. */
export async function findRepo(dir: string): Promise<Repo | undefined> {
  try {
    const one = async (flag: string) =>
      path.normalize((await runGit(dir, ['rev-parse', flag])).toString('utf8').replace(/\r?\n$/, ''));
    return { root: await one('--show-toplevel'), gitDir: await one('--absolute-git-dir') };
  } catch (error) {
    if (error instanceof GitError && /not a git repository|must be run in a work tree/.test(error.stderr)) {
      return undefined;
    }
    throw error;
  }
}

/** Unstaged changes and untracked files: everything still waiting for review. */
export async function getChanges(root: string): Promise<FileDiff[]> {
  const [diff, untracked, unmerged] = await Promise.all([
    runGit(root, [
      'diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-relative', '--full-index',
      '--src-prefix=a/', '--dst-prefix=b/', '-U3', '--inter-hunk-context=0', '-M',
      '--submodule=short', '--ignore-submodules=dirty',
    ]),
    runGit(root, ['ls-files', '--others', '--exclude-standard', '-z']),
    runGit(root, ['ls-files', '--unmerged', '-z']),
  ]);
  const conflicted = new Set(splitNul(unmerged).map((entry) => entry.slice(entry.indexOf('\t') + 1)));
  const files = [
    ...parseDiff(diff).filter((file) => !conflicted.has(file.path)),
    ...[...conflicted].map(conflictFile),
    ...(await readUntracked(root, splitNul(untracked))),
  ];
  return files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
}

function splitNul(output: Buffer): string[] {
  return output.toString('utf8').split('\0').filter(Boolean);
}

function conflictFile(filePath: string): FileDiff {
  return {
    kind: 'conflict', path: filePath, hunks: [], blocks: [], patchHeader: [], fingerprint: hash('conflict'),
    notice: 'This file has merge conflicts. Resolve them and stage the file yourself: staging marks it as resolved.',
  };
}

const MAX_UNTRACKED_BYTES = 5 * 1024 * 1024;
const untrackedCache = new Map<string, Map<string, { stamp: string; file: FileDiff }>>();

async function readUntracked(root: string, paths: string[]): Promise<FileDiff[]> {
  const previous = untrackedCache.get(root);
  const next = new Map<string, { stamp: string; file: FileDiff }>();
  const queue = [...paths];
  const worker = async () => {
    for (let item = queue.pop(); item !== undefined; item = queue.pop()) {
      const filePath = item;
      const absolute = path.join(root, filePath);
      try {
        // Nested repositories are listed as "dir/"; they are reviewed on their own.
        const stat = await fs.promises.lstat(absolute);
        if (stat.isDirectory()) {
          continue;
        }
        const stamp = `${stat.size}:${stat.mtimeMs}:${stat.ctimeMs}:${stat.ino}`;
        const cached = previous?.get(filePath);
        if (cached?.stamp === stamp) {
          next.set(filePath, cached);
        } else if (stat.size > MAX_UNTRACKED_BYTES) {
          const file = untrackedFile(filePath, Buffer.alloc(0));
          file.notice = 'New file, too large to show.';
          file.fingerprint = hash('large', stamp);
          next.set(filePath, { stamp, file });
        } else {
          const content = stat.isSymbolicLink()
            ? Buffer.from(await fs.promises.readlink(absolute))
            : await fs.promises.readFile(absolute);
          next.set(filePath, { stamp, file: untrackedFile(filePath, content) });
        }
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code !== 'ENOENT') {
          const file = untrackedFile(filePath, Buffer.alloc(0));
          file.notice = `New file that cannot be read (${code}).`;
          next.set(filePath, { stamp: '', file });
        } // else: it was removed after git listed it
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, worker));
  untrackedCache.set(root, next);
  return [...next.values()].map((entry) => entry.file);
}

/** The staged version of a file. */
export function readIndexFile(root: string, filePath: string): Promise<Buffer> {
  return runGit(root, ['cat-file', 'blob', `:0:${filePath}`]);
}

export async function applyPatch(root: string, patch: Buffer, mode: PatchMode): Promise<void> {
  const target = mode === 'stage' ? '--cached' : '--reverse';
  await runGit(root, ['apply', target, '--whitespace=nowarn', '-'], patch);
}

/** Stages files as they are on disk, including deletions. */
export async function stageFiles(root: string, files: FileDiff[]): Promise<void> {
  const paths = files.flatMap((file) => (file.oldPath ? [file.oldPath, file.path] : [file.path]));
  if (paths.length) {
    await runGit(
      root,
      ['add', '-A', '--pathspec-from-file=-', '--pathspec-file-nul'],
      Buffer.from(paths.join('\0')),
    );
  }
}

/** Overwrites the working tree file with the staged version. */
export async function restoreFile(root: string, filePath: string): Promise<void> {
  await runGit(root, ['checkout', '--', filePath]);
}

/** Drops the placeholder entry that `git add -N` creates. */
export async function forgetFile(root: string, filePath: string): Promise<void> {
  await runGit(root, ['rm', '--cached', '--force', '--quiet', '--', filePath]);
}

/** An index or tree entry as "mode oid", or null when the path is not there. */
export type GitEntry = string | null;

/** Beyond this many paths, listing everything beats a very long command line. */
const MAX_PATH_ARGS = 50;

/** The staged version of each path. Conflicted paths count as missing. */
export async function readIndexEntries(root: string, paths: string[]): Promise<Map<string, GitEntry>> {
  const filter = paths.length <= MAX_PATH_ARGS ? ['--', ...paths] : [];
  const output = await runGit(root, ['ls-files', '--stage', '-z', ...filter]);
  const found = new Map<string, GitEntry>();
  for (const line of splitNul(output)) {
    const [info, name] = splitOnce(line, '\t');
    const [mode, oid, stage] = info.split(' ');
    if (stage === '0') {
      found.set(name, `${mode} ${oid}`);
    }
  }
  return new Map(paths.map((name) => [name, found.get(name) ?? null]));
}

/** The committed version of each path. */
export async function readHeadEntries(root: string, paths: string[]): Promise<Map<string, GitEntry>> {
  const found = new Map<string, GitEntry>();
  const head = await runGit(root, ['rev-parse', '--verify', '--quiet', 'HEAD']).catch((error) => {
    if (error instanceof GitError) {
      return undefined; // No commits yet.
    }
    throw error;
  });
  if (head) {
    const filter = paths.length <= MAX_PATH_ARGS ? ['HEAD', '--', ...paths] : ['HEAD'];
    for (const line of splitNul(await runGit(root, ['ls-tree', '-r', '-z', ...filter]))) {
      const [info, name] = splitOnce(line, '\t');
      const [mode, , oid] = info.split(' ');
      found.set(name, `${mode} ${oid}`);
    }
  }
  return new Map(paths.map((name) => [name, found.get(name) ?? null]));
}

function splitOnce(text: string, separator: string): [string, string] {
  const at = text.indexOf(separator);
  return [text.slice(0, at), text.slice(at + separator.length)];
}

export async function writeIndexEntries(root: string, entries: Map<string, GitEntry>): Promise<void> {
  const format = (await runGit(root, ['rev-parse', '--show-object-format'])).toString('latin1').trim();
  const nothing = `0 ${'0'.repeat(format === 'sha256' ? 64 : 40)}`;
  const lines = [...entries].map(([name, entry]) => `${entry ?? nothing}\t${name}\0`);
  await runGit(root, ['update-index', '-z', '--index-info'], Buffer.from(lines.join('')));
}

export function readBlob(root: string, oid: string): Promise<Buffer> {
  return runGit(root, ['cat-file', 'blob', oid]);
}

export async function writeBlob(root: string, content: Buffer): Promise<string> {
  return (await runGit(root, ['hash-object', '-w', '--stdin'], content)).toString('latin1').trim();
}

/** Applies the change from `base` to `target` on top of `current`; undefined if they overlap. */
export async function mergeContent(current: Buffer, base: Buffer, target: Buffer): Promise<Buffer | undefined> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'review-changes-merge-'));
  try {
    const names = ['current', 'base', 'target'];
    await Promise.all([current, base, target].map((content, i) =>
      fs.promises.writeFile(path.join(dir, names[i]), content, { mode: 0o600 })));
    return await runGit(dir, ['merge-file', '-p', '--quiet', ...names]);
  } catch (error) {
    if (error instanceof GitError) {
      return undefined; // Overlapping changes, or binary content.
    }
    throw error;
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}
