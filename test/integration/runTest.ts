import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runTests } from '@vscode/test-electron';
import { TempRepo } from '../unit/repo';

/**
 * Usage: runTest.js [version | path to a VS Code or Cursor executable].
 * The default is the oldest VS Code version we support.
 */
async function main(): Promise<void> {
  const target = process.argv[2] ?? '1.85.2';
  const extensionDevelopmentPath = path.resolve(__dirname, '../../..');
  // Set when started from an editor's terminal; VS Code would then run as plain Node.
  delete process.env.ELECTRON_RUN_AS_NODE;
  const repos = [new TempRepo(), new TempRepo()];
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'rc-'));
  const workspace = path.join(scratch, 'test.code-workspace');
  fs.writeFileSync(workspace, JSON.stringify({
    folders: repos.map((repo) => ({ path: repo.root })),
    settings: { 'git.enabled': false, 'security.workspace.trust.enabled': false, 'editor.lineNumbers': 'relative' },
  }));
  try {
    await runTests({
      ...(path.isAbsolute(target) ? { vscodeExecutablePath: target } : { version: target }),
      extensionDevelopmentPath,
      extensionTestsPath: path.join(__dirname, 'suite'),
      extensionTestsEnv: { REVIEW_TEST_REPOS: JSON.stringify(repos.map((repo) => repo.root)) },
      launchArgs: [workspace, '--disable-extensions', '--disable-workspace-trust', `--user-data-dir=${path.join(scratch, 'u')}`, `--extensions-dir=${path.join(scratch, 'e')}`],
    });
  } finally {
    repos.forEach((repo) => repo.dispose());
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
