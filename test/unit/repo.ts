import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

/** A throwaway git repo, isolated from the developer's own git config. */
export class TempRepo {
  readonly root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'review-changes-')));

  constructor() {
    this.git('init', '-q');
    this.git('config', 'user.name', 'Test');
    this.git('config', 'user.email', 'test@example.com');
    this.git('config', 'commit.gpgsign', 'false');
    this.git('config', 'core.autocrlf', 'false');
  }

  git(...args: string[]): string {
    return execFileSync('git', args, { cwd: this.root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  }

  write(name: string, content: string | Buffer): void {
    const file = path.join(this.root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }

  read(name: string): string {
    return fs.readFileSync(path.join(this.root, name), 'latin1');
  }

  staged(name: string): string {
    return execFileSync('git', ['cat-file', 'blob', `:0:${name}`], { cwd: this.root, encoding: 'latin1' });
  }

  commit(files: Record<string, string | Buffer>): void {
    for (const [name, content] of Object.entries(files)) {
      this.write(name, content);
    }
    this.git('add', '-A');
    this.git('commit', '-q', '-m', 'commit');
  }

  dispose(): void {
    fs.rmSync(this.root, { recursive: true, force: true });
  }
}
