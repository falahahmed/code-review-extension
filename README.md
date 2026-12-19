# Review Changes

Review git changes one file at a time, in a single view. Accept a change to stage it, or reject it to discard it. Works in VS Code (1.85 or later) and Cursor.

![A review with removed lines in red and added lines in green](media/screenshot.png)

## Why this exists

AI tools can change a lot of code at once, and you still have to check it. The usual view, with old code on the left and new code on the right, makes that tiring. Cursor's own "Review changes" view was much easier to follow, so this extension brings that style to any git repository: removed and added lines together, with accept and reject on each change.

## Made with AI

This project was created with AI. I reviewed the plan, but **I have not reviewed the code**. It has automated tests, which have only been run on Linux so far. Please keep this in mind, commit or back up important work first, and report anything that looks wrong.

## Features

- Removed lines in red and added lines in green, in one read-only view
- Accept or reject one block, a whole file, or everything
- Undo for every accept and reject
- Boxes in the corners showing the number of changed lines and the current block
- A sidebar with all pending files and the history
- New edits appear on their own, for example while an AI agent is working
- Several repositories in one window

A *block* is a group of changed lines next to each other.

## How to use it

1. Open a folder that uses git and has changes you have not staged.
2. Press `Alt+Shift+R`, or click the **Review Changes** icon in the Activity Bar.
3. Click `✓ Accept block` or `✗ Reject block` above each change, or use the keys below.
4. Commit as usual. Accepting only stages changes; it never commits.

When a file is done, the next one opens.

## Shortcuts

| Keys | Action |
| --- | --- |
| `Alt+Shift+R` (macOS: `Cmd+Shift+R`) | Open the review |
| `Alt+Down` / `Alt+Up` | Next / previous block in this file |
| `Alt+Shift+Down` / `Alt+Shift+Up` | Next / previous file |
| `Alt+Enter` | Accept block |
| `Alt+Backspace` | Reject block |
| `Alt+Shift+Enter` | Accept all changes in this file |
| `Alt+Shift+Backspace` | Reject all changes in this file |
| `Ctrl+Z` (macOS: `Cmd+Z`) | Undo the last accept or reject |

Except for the first one, these only work while the cursor is in a review. You can change them in Keyboard Shortcuts; search for "Review". All actions are also in the Command Palette under **Review**.

**Accept all** and **Reject all** for every file are buttons at the top of the sidebar. They ask before doing anything.

## Undo

Rejecting a block or a file happens at once, without a question. To get it back, press `Ctrl+Z` in the review, or use the undo button in the **History** section of the sidebar. Click a history item to open its file.

- If the same lines have changed since, undo changes nothing and tells you.
- An accept cannot be undone after you commit it. A reject still can.
- The history keeps the last 50 actions, up to 100 MB per workspace.
- Files over 20 MB cannot be brought back, so rejecting them asks first.
- Rejected code stays in the editor's private storage until it leaves the history. If it contained a password or key, run **Review: Clear History**.

## Good to know

- The review shows saved files. Unsaved edits appear after you save.
- If a change was updated while you were looking at it, accept and reject do nothing and the view refreshes.
- Binary files, renamed files and new files over 5 MB can only be accepted or rejected as a whole.
- Git usually shows a renamed file as one deleted and one new file.
- Files with merge conflicts are listed, but you have to resolve them yourself.
- Changed submodules can be accepted, but not rejected.
- On Windows, `Alt+Shift+R` replaces the editor's *Reveal in File Explorer* shortcut.
- VS Code has no official way to show the corner boxes, so a future update may hide them. Everything else would keep working.
- The extension does not send any data anywhere.

If something fails, look at the **Review Changes** output channel. If git is not found, set its location in the `git.path` setting.

## Contributing

Everyone is free to contribute, improve or speed up this project, or to build their own version from it. See [CONTRIBUTING.md](CONTRIBUTING.md) to get started, and please follow the [Code of Conduct](CODE_OF_CONDUCT.md). To report a security problem, see [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE)
