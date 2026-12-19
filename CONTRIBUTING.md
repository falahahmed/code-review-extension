# Contributing

Thank you for helping! Bug reports, ideas, code, tests, documentation and speed improvements are all welcome. Because the code was written with AI and not reviewed by a person, reading it and pointing out problems is a real help too.

## Reporting a bug

Open an [issue](https://github.com/falahahmed/code-review-extension/issues) with:

- what you did, what you expected and what happened
- your editor and its version, your operating system, and the output of `git --version`
- any errors from the **Review Changes** output channel (remove private paths or code first)

For security problems, follow [SECURITY.md](SECURITY.md) instead.

## Making a change

You need git and Node.js 22 or later.

1. Fork the repository and create a branch.
2. Run `npm install`.
3. Open the folder in VS Code or Cursor and press **F5**. A second window opens with the extension running. After a change, run **Developer: Reload Window** there.
4. Add or update tests, then run them.
5. Open a pull request that says what changed and why. For a large change, open an issue first.

Using AI tools is fine. Please say so, and check the result yourself before sending it.

## Tests

| Command | What it does |
| --- | --- |
| `npm run test:unit` | Fast tests of the git and diff code |
| `npm run test:integration` | Tests inside VS Code 1.85.2, which is downloaded the first time (about 370 MB on disk) |
| `npm test` | Both |

To run them in another version or in Cursor, build first, then pass a version or the full path of the program:

```sh
npm run build && npm run compile-tests
node out/test/integration/runTest.js /usr/share/cursor/cursor
```

Without a display, put `xvfb-run -a` in front.

## Where things are

| File | Role |
| --- | --- |
| `src/git.ts` | Runs git |
| `src/diffParser.ts` | Reads diffs, splits them into blocks, builds patches |
| `src/reviewDocument.ts` | Turns a diff into the text of a review |
| `src/history.ts`, `src/historyView.ts` | Undo history and its sidebar section |
| `src/reviewModel.ts` | Pending changes of all repositories, and file watching |
| `src/reviewContent.ts` | Gives review text to the editor |
| `src/actions.ts`, `src/navigation.ts` | Accept, reject, undo, and moving around |
| `src/decorations.ts`, `src/counters.ts`, `src/codeLens.ts`, `src/treeView.ts`, `src/statusBar.ts` | What you see |

Please keep these rules:

- Read the diff again before every action. Never reuse an old one.
- Never discard code without saving it for undo first, or asking.
- Run git without a shell.
- Avoid runtime dependencies, and APIs newer than VS Code 1.85.