/** The current review state across all repos. Every view reads from here. */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { FileDiff } from './diffParser';
import { GitNotFoundError, Repo, findRepo, getChanges } from './git';

export const SCHEME = 'review-changes';

export interface ReviewFile {
  root: string;
  diff: FileDiff;
}

export type State = 'loading' | 'ready' | 'noGit' | 'noRepo' | 'noFolder' | 'error';

const DEBOUNCE_MS = 300;
/** Refresh at least this often while files keep changing, for example during an AI agent's run. */
const MAX_WAIT_MS = 2000;

export function reviewUri(file: ReviewFile): vscode.Uri {
  // The real path keeps the tab title and the language detection right.
  return vscode.Uri.file(realPath(file)).with({
    scheme: SCHEME,
    query: JSON.stringify({ root: file.root, path: file.diff.path }),
  });
}

export function realPath(file: ReviewFile): string {
  return path.join(file.root, file.diff.path);
}

/** Files that can be accepted; conflicts have to be resolved outside this extension. */
export function isPending(file: ReviewFile): boolean {
  return file.diff.kind !== 'conflict';
}

/** Files without blocks (binary, renamed, ...) count as a single change. */
export function changeCount(file: ReviewFile): number {
  return Math.max(1, file.diff.blocks.length);
}

export function compareFiles(a: ReviewFile, b: ReviewFile): number {
  const order = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
  return order(a.root, b.root) || order(a.diff.path, b.diff.path);
}

/** Resolves symlinks and, on Windows, letter case, so that paths can be compared. */
export function canonicalPath(file: string): string {
  let result = file;
  try {
    result = fs.realpathSync.native(file);
  } catch {
    // A deleted file: its folder may still resolve.
    try {
      result = path.join(fs.realpathSync.native(path.dirname(file)), path.basename(file));
    } catch {
      // Keep the path as it is.
    }
  }
  return process.platform === 'win32' ? result.toLowerCase() : result;
}

export class ReviewModel implements vscode.Disposable {
  files: ReviewFile[] = [];
  repos: Repo[] = [];
  state: State = 'loading';

  private readonly changeEmitter = new vscode.EventEmitter<void>();
  readonly onDidChange = this.changeEmitter.event;

  /** Fires after every read of the diff, changed or not. */
  private readonly reloadEmitter = new vscode.EventEmitter<void>();
  readonly onDidReload = this.reloadEmitter.event;

  private readonly subscriptions: vscode.Disposable[] = [];
  private watchers: vscode.Disposable[] = [];
  private queue: Promise<unknown> = Promise.resolve();
  private timer: NodeJS.Timeout | undefined;
  private firstRequest: number | undefined;

  constructor(private readonly log: vscode.LogOutputChannel) {
    this.subscriptions.push(
      vscode.workspace.onDidSaveTextDocument((document) => {
        if (document.uri.scheme === 'file') {
          this.schedule();
        }
      }),
      vscode.workspace.onDidChangeWorkspaceFolders(() => {
        this.setRepos([]);
        this.schedule();
      }),
      vscode.window.onDidChangeWindowState((window) => {
        if (window.focused) {
          this.schedule();
        }
      }),
    );
  }

  get pending(): ReviewFile[] {
    return this.files.filter(isPending);
  }

  find(root: string, filePath: string): ReviewFile | undefined {
    return this.files.find((file) => file.root === root && file.diff.path === filePath);
  }

  /** Finds the pending file behind a review document or a real file. */
  fromUri(uri: vscode.Uri): ReviewFile | undefined {
    if (uri.scheme === SCHEME) {
      const id = JSON.parse(uri.query) as { root: string; path: string };
      return this.find(id.root, id.path);
    }
    if (uri.scheme !== 'file') {
      return undefined;
    }
    const target = canonicalPath(uri.fsPath);
    return this.files.find((file) => canonicalPath(realPath(file)) === target);
  }

  /** Runs git work one task at a time, so actions never see a half-finished state. */
  exclusive<T>(task: () => Promise<T>): Promise<T> {
    const result = this.queue.then(task);
    this.queue = result.catch(() => undefined);
    return result;
  }

  refresh(): Promise<void> {
    return this.exclusive(() => this.reload());
  }

  schedule(): void {
    const now = Date.now();
    this.firstRequest ??= now;
    clearTimeout(this.timer);
    const delay = Math.max(0, Math.min(DEBOUNCE_MS, this.firstRequest + MAX_WAIT_MS - now));
    this.timer = setTimeout(() => {
      this.firstRequest = undefined;
      this.refresh().catch((error) => this.log.error(error as Error));
    }, delay);
  }

  /** Reads the diff again. Call this only from inside `exclusive`. */
  async reload(): Promise<void> {
    let files: ReviewFile[] = [];
    let state: State = 'ready';
    try {
      if (!this.repos.length) {
        this.setRepos(await this.discoverRepos());
      }
      const results = await Promise.allSettled(
        this.repos.map(async ({ root }) => (await getChanges(root)).map((diff) => ({ root, diff }))),
      );
      const failed = results.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
      failed.forEach((result) => this.log.error(result.reason as Error));
      files = results.flatMap((result) => (result.status === 'fulfilled' ? result.value : [])).sort(compareFiles);
      if (!vscode.workspace.workspaceFolders?.length && !this.repos.length) {
        state = 'noFolder';
      } else if (!this.repos.length) {
        state = 'noRepo';
      } else if (failed.length === results.length) {
        // The repo may have been moved or deleted, so look for repos again next time.
        this.setRepos([]);
        throw failed[0].reason;
      }
    } catch (error) {
      state = error instanceof GitNotFoundError ? 'noGit' : 'error';
      this.log.error(error as Error);
    }

    const identity = (list: ReviewFile[]) =>
      list.map((file) => `${file.root}\0${file.diff.path}\0${file.diff.fingerprint}`).join('\0');
    const changed = state !== this.state || identity(files) !== identity(this.files);
    this.files = files;
    this.state = state;
    if (changed) {
      this.changeEmitter.fire();
    }
    this.reloadEmitter.fire();
  }

  /** Adds the repo of a file outside the known ones, if it has one. */
  async addRepoOf(file: string): Promise<void> {
    const repo = await findRepo(path.dirname(file));
    if (repo && !this.repos.some((known) => known.root === repo.root)) {
      this.setRepos([...this.repos, repo]);
      await this.refresh();
    }
  }

  private async discoverRepos(): Promise<Repo[]> {
    const found = new Map<string, Repo>();
    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      if (folder.uri.scheme !== 'file') {
        continue;
      }
      const nested = await foldersWithGit(folder.uri.fsPath, 2);
      for (const dir of [folder.uri.fsPath, ...nested]) {
        const repo = await findRepo(dir);
        if (repo) {
          found.set(repo.root, repo);
        }
      }
    }
    return [...found.values()];
  }

  private setRepos(repos: Repo[]): void {
    this.repos = repos;
    this.watchers.forEach((watcher) => watcher.dispose());
    this.watchers = repos.flatMap(({ root, gitDir }) => [
      this.watch(root, '**/*', (file) => !/[\\/](\.git|node_modules)([\\/]|$)/.test(file.slice(root.length))),
      // Staging or committing somewhere else changes what is left to review.
      this.watch(gitDir, 'index', () => true),
    ]);
  }

  private watch(base: string, glob: string, isRelevant: (file: string) => boolean): vscode.Disposable {
    const watcher = vscode.workspace.createFileSystemWatcher(
      new vscode.RelativePattern(vscode.Uri.file(base), glob),
    );
    const handle = (uri: vscode.Uri) => {
      if (isRelevant(uri.fsPath)) {
        this.schedule();
      }
    };
    watcher.onDidChange(handle);
    watcher.onDidCreate(handle);
    watcher.onDidDelete(handle);
    return watcher;
  }

  dispose(): void {
    clearTimeout(this.timer);
    this.watchers.forEach((watcher) => watcher.dispose());
    this.subscriptions.forEach((subscription) => subscription.dispose());
    this.changeEmitter.dispose();
    this.reloadEmitter.dispose();
  }
}

/** Looks a few levels down for repos inside a folder, such as several clones side by side. */
async function foldersWithGit(dir: string, depth: number): Promise<string[]> {
  const entries = await fs.promises.readdir(dir, { withFileTypes: true }).catch(() => []);
  const children = entries.filter((e) => e.isDirectory() && e.name !== '.git' && e.name !== 'node_modules');
  const results = await Promise.all(children.map(async (child) => {
    const full = path.join(dir, child.name);
    const own = fs.existsSync(path.join(full, '.git')) ? [full] : [];
    return depth > 1 ? [...own, ...(await foldersWithGit(full, depth - 1))] : own;
  }));
  return results.flat();
}
