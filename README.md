# Review Changes

Review uncommitted git changes one file at a time, with added and removed lines shown inline in a single view. Accept a block to stage it, or reject it to discard it. Works in VS Code (1.85 or later) and Cursor.

Git is the only source of truth: *accepted* means *staged*. You can mix the extension freely with `git add`, `git restore --staged` or the Source Control view.

## Features

- **Inline review:** the whole file in one read-only view, with removed lines in red, added lines in green, real line numbers and the file's own syntax highlighting.
- **Accept or reject each block:** a block is one continuous run of changed lines. Changes that git would group into one hunk are still reviewed separately.
- **File and global actions:** accept or reject a whole file, or accept everything at once.
- **Undo:** every accept and reject can be undone, in any order, also after a restart.
- **Auto-advance:** when a file is done, the next file with changes opens.
- **Sidebar and status bar:** the pending files with their block counts, and the total that is left.
- **Live updates:** new edits, for example from an AI agent, show up without reloading.
- **Several repos:** multi-root workspaces and repos inside a folder are reviewed together.

## Using it

1. Press `Alt+Shift+R` (`Cmd+Shift+R` on macOS), or open the **Review Changes** view in the Activity Bar and click a file.
2. Use `✓ Accept block` and `✗ Reject block` above each change.
3. Commit the staged result as usual.

### Undo

Accepting and rejecting happen at once, without a dialog. Only **Accept All Changes in All Files** asks first. Press `Ctrl+Z` in the review to undo the latest action, or use the undo button on any item in the **History** section of the sidebar.

Click a History item to open its file in the editor. If a rejected new file is gone from disk, its saved version opens instead. *Accepted all files* expands into a list of its files.

- Later edits elsewhere in the file are kept. If the same place has changed since, nothing is touched and you can compare the file with the saved version.
- An accept can no longer be undone once it is committed. A reject still can.
- History keeps the last 50 actions and up to 100 MB of compressed copies per workspace, in the editor's private storage for this extension. The oldest go first.
- Rejecting changes in a file over 20 MB asks first, because it cannot be undone. A new file of that size goes to the trash where the system has one.
- Rejected content stays in that storage until it drops out of the history. Use **Clear History** to remove it, for example after rejecting a file with a password in it.

### Commands

All commands are in the Command Palette under **Review**.

| Command | What it does |
| --- | --- |
| Start Reviewing Changes | Shows the sidebar and opens the active file's review, or the first pending file |
| Review Changes in This File | Opens the review of the active file |
| Accept Block at Cursor (Stage) | Stages one block |
| Reject Block at Cursor (Discard) | Removes one block from the file on disk |
| Accept All Changes in This File | Stages the file |
| Reject All Changes in This File | Puts the file back to its staged version |
| Undo Last Accept or Reject | Undoes the latest action |
| Clear History | Deletes the history and its saved copies, after confirmation |
| Accept All Changes in All Files | Stages everything listed, after confirmation |
| Next Block / Previous Block | Moves between blocks, and on to the next or previous file |
| Next File / Previous File | Moves between files with pending changes |
| Open the Real File | Opens the editable file |
| Refresh | Reads the changes again |

### Keybindings

`Alt+Shift+R` works everywhere; the others only while a review is focused. On Windows, `Alt+Shift+R` replaces the editor's *Reveal in File Explorer* key. To change them, search for "Review" in Keyboard Shortcuts.

| Keys | Action |
| --- | --- |
| `Alt+Shift+R` (`Cmd+Shift+R` on macOS) | Open the review |
| `Ctrl+Z` (`Cmd+Z` on macOS) | Undo the latest accept or reject |
| `Alt+Down` / `Alt+Up` | Next / previous block |
| `Alt+Shift+Down` / `Alt+Shift+Up` | Next / previous file |
| `Alt+Enter` | Accept the block at the cursor |
| `Alt+Backspace` | Reject the block at the cursor |

### Colours

Override these under `workbench.colorCustomizations`: `reviewChanges.addedLineBackground`, `reviewChanges.removedLineBackground`, `reviewChanges.addedMarkerForeground`, `reviewChanges.removedMarkerForeground`, `reviewChanges.lineNumberForeground`.

### Good to know

- The review shows what is on disk. Unsaved edits appear once you save.
- If a block changed after it was drawn, accepting or rejecting it does nothing; the view refreshes so you can look again.
- A file that is already partly staged shows only its unstaged part.
- Binary files, renames, file mode changes and new files over 5 MB show a notice with file-level actions only.
- Git reports most unstaged renames as one deleted and one new file, so they appear as two entries.
- Files with merge conflicts are listed but cannot be accepted here, because staging marks them as resolved. A changed submodule can be accepted but not rejected.
- A removed line that opens a comment or a string can affect the highlighting of the lines below it.
- If git is not on your `PATH`, set `git.path`. Errors are logged in the **Review Changes** output channel.

## Development

You need Node.js 22 or later and git.

```sh
npm install
```

Open the folder in VS Code or Cursor and press **F5**. This builds in watch mode and opens a second window with the extension loaded. After a change, run **Developer: Reload Window** there.

| Script | Purpose |
| --- | --- |
| `npm run build` | Bundle to `dist/` |
| `npm run typecheck` | Type check without building |
| `npm run test:unit` | Parser, patch and git tests against temporary repos |
| `npm run test:integration` | Tests inside VS Code 1.85.2 (downloaded the first time) |
| `npm test` | Both |

To test in another version or in Cursor, build first and then pass a version or an absolute path to the executable:

```sh
npm run build && npm run compile-tests
node out/test/integration/runTest.js /usr/share/cursor/cursor
```

On a machine without a display, put `xvfb-run -a` in front.

### Code layout

| File | Role |
| --- | --- |
| `src/git.ts` | Runs git: finding repos, reading changes, applying patches |
| `src/diffParser.ts` | Parses diffs, splits them into blocks, builds single-block patches |
| `src/reviewDocument.ts` | Turns a diff into review text, line numbers and block positions |
| `src/reviewModel.ts` | Current state of all repos, file watching, debounced refresh |
| `src/reviewContent.ts` | Serves the virtual documents |
| `src/history.ts`, `src/historyView.ts` | Undo history, and its section in the sidebar |
| `src/actions.ts`, `src/navigation.ts` | Accept and reject; moving around |
| `src/decorations.ts`, `src/codeLens.ts`, `src/treeView.ts`, `src/statusBar.ts` | User interface |

`git.ts`, `diffParser.ts`, `reviewDocument.ts` and `history.ts` do not depend on VS Code, so they are tested with plain Node.

## Packaging and publishing

Before the first release, edit `package.json`: replace `your-publisher-id` with your publisher ID and add a `repository` field. Also add a `LICENSE` file.

Build a `.vsix` file:

```sh
npx @vscode/vsce package
```

Install it with **Extensions: Install from VSIX…**, or with `code --install-extension <file>.vsix` (`cursor` instead of `code` for Cursor).

**VS Code Marketplace.** Create a publisher at <https://marketplace.visualstudio.com/manage> and a personal access token with the *Marketplace: Manage* scope, then:

```sh
npx @vscode/vsce login <publisher-id>
npx @vscode/vsce publish
```

**Open VSX**, which Cursor and other editors based on VS Code use. Create an account and an access token at <https://open-vsx.org>, then:

```sh
npx ovsx create-namespace <publisher-id> -p <token>   # first time only
npx ovsx publish -p <token>
```
# code-review-extension
