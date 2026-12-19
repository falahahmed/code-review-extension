# Security

Only the latest version gets security fixes.

**Please do not report security problems in public issues.** Use [private reporting](https://github.com/falahahmed/code-review-extension/security/advisories/new) on GitHub, and include the steps to reproduce the problem and what it could lead to.

## What the extension can do

- It runs git on your computer, stages changes, and edits or deletes files when you reject or undo changes.
- It does not run in untrusted workspaces, because a repository's git settings can start other programs.
- It keeps copies of rejected code in the editor's private storage, so you can undo. **Review: Clear History** deletes them.
- It does not send data anywhere.
