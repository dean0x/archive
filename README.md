# Archive

The package name is `@dean0x/archive`. The command name is `archive`. The CLI is private in this workspace.

The repo holds two standalone modules: a session archive with recall, and curation. Plans are in `.devflow/docs/design/`.

- `packages/contract` defines shared types and parsers.
- `packages/archive` owns project checks, records and redaction.
- `packages/cli` provides the hook entry and the module registry.

This workspace contains the foundation only. It has no capture handlers or install commands yet.
The archive supports file locks on macOS and Linux. On other systems, an operation that needs a lock stops with `IO_ERROR`.

## Archive API

Import the public API from `@internal/archive`. Use types and parsers from `@internal/contract`.
Use `resolveProject(cwd)` to get a checked project reference. Pass that reference directly to the other calls. Do not copy it.
Each call returns a `Result`. Check `ok` before you use `value`.

- Use `listSessions` and `listDeletions` with separate cursors. Pass each page cursor as `afterCursor` until the page is empty.
- Use `listRecentSessions` for a snapshot, newest first. Use `readEvents` with `afterSeq` for one session.
- Use `resolveCitation` to get an event or `{ deleted: true }`.
- Use `scanSecrets` for text up to 64 KiB. Its `hits` use UTF-16 offsets. The end is exclusive.
  The synchronous scan omits the [worker-only rules](packages/archive/src/redact/rule-accounting.ts).
- Use `await appendFeedback(project, input)` to add feedback. The worker checks the note before the archive takes the lock.
- If a call returns `LOCK_BUSY`, retry later. The capped error log can omit entries if two hooks write at once.

## Curation API

Import the curation library from `@internal/curation`. In this release it is a library only.
It is not active. It has no CLI command and no hook. A later release registers them.

- `forgetParticipant` is the forget participant of the contract. Use `createForgetParticipant` to set options.
  The caller runs `prepare`, then the archive forget, then `complete`. `match` returns item IDs and a `complete` flag.
- `commands` holds the command descriptors `status`, `show` and `purge`.
  The library also exports each descriptor alone: `statusCommand`, `showCommand` and `purgeCommand`.
  Use `formatStatus`, `formatShow` and `formatPurge` to make the text of each report.
- `ArchivePort`, `StagePort` and `StageText` are the port types. The default port uses the public archive API.
- The store is `.archive/curation/curation.db`. It uses rollback-journal mode.
  The library refuses a store with a `-wal` or `-shm` file next to it.
- A participant returns contract error codes only. Curation codes stay inside the library.

Main limits:

- Curation does not start in a folder that is not a git project.
- After a purge, `status` shows "purge incomplete" until the cleanup is complete.

## Local checks

Use Node.js 22.22.0 or later. Run these commands from the workspace root:

```sh
npm ci
npm run check
npm run build
npm run gen:rules:check
npm test
```
