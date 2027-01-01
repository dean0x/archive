# API

This page is for developers. To use the archive, you need only the [commands](commands.md).

- The [archive API](#archive-api) is for code in this workspace. It is not on npm.
- The [curation API](#curation-api) is the public library `@dean0x/curation`.

## Archive API

The archive API is private to this workspace. Import it from `@internal/archive` in workspace code. Use types and parsers from `@internal/contract`.
Use `checkActiveProject(cwd)` to get a checked project reference. Pass that reference directly to the other calls. Do not copy it.
Each file operation returns a `Result`. Check `ok` before you use `value`.
For direct file access, check the logical path with `guardPath`. Use `storePath` with the same path to get its location.
Use `projectFolders(root)` to get the root and each linked worktree of a project. With no Git folder it gives the root only. It fails when Git gives no answer.

- Use `listSessions` and `listDeletions` with separate cursors. Pass each page cursor as `afterCursor` until the page is empty. With `forNotes: true`, `listSessions` leaves out each session that may give no notes, and the limit counts the sessions that stay. `listDeletions` takes no `forNotes`.
- Use `listRecentSessions` for a snapshot, newest first. Use `readEvents` with `afterSeq` for one session. With `forNotes: true` it gives the newest sessions by their start time, and leaves out each session that may give no notes. It also gives the field `sharedNumber: true` while two sessions of its whole snapshot share a number, also two that it does not return, so a reader that starts from this list can wait for the repair.
- Use `sessionOrigins(project, sessionIds)` to get the agent, the trust class (1 to 3), the choice about notes and the side file lists of each session. The choice is `skip` for another agent that `off` in `agents.json` names, with a damaged `agents.json` and in a managed project. `prompts: null` means that the event kinds say which events are prompts. It takes at most 1,000 session IDs. A session that is not published or is deleted is not in the map.
- A session of another agent has a side file next to its record, `<name>.agent.json`. It holds the agent, the id that the agent gave, the marks of the prompts and the lists of imported, undone, estimated and replaced rows. The marks and lists can change with no new cursor: an undo with no new row changes only the side file. So `listSessions` with `afterCursor` does not give that session again. Call `sessionOrigins` again for it.
- Use `await copyGroups(project, sessionIds)` to learn which sessions count as one source. It maps each session to the lowest session ID of its group among the given ones. A session of class 3, or one that can not be read to the end, is not in the map. With Claude Code sessions only, each ID is its own group and no session is read.
- Use `agentSessionCounts(project)` to get the counts that the last scan kept for each agent of `agents.json`: how many sessions are stored, wait for `init`, are held or are over a limit, and how many rows its reader could not read. It holds no name. A managed project gets an empty object.
- Use `resolveCitation` to get an event or `{ deleted: true }`.
- Use `await loadSecretScan()` once to get the synchronous secret scan. Scan text up to 64 KiB. Its `hits` use UTF-16 offsets. The end is exclusive.
  The synchronous scan omits the [worker-only rules](../packages/archive/src/redact/rule-accounting.ts).
- Use `await appendFeedback(project, input)` to add feedback. The worker checks the note before the archive takes the lock.
- Use `await forgetSessions(project, sessionIds)` to forget sessions. It writes a tombstone for each session, deletes its files and builds a new index. It takes 1 to 1,000 session IDs.
- Use `await matchSessions(project, regex, budgetMs)` to list the sessions whose stored events match a `RegExp` of at most 1,024 characters. The regex runs in a thread that the call ends at `budgetMs` (at most 300,000). The result is `{ sessions, complete }`. `complete: false` means that some text was not scanned. It never holds matched text.
- Use `await reindexArchive(project)` to build a new index from the record. Use `await rerunRedaction(project, env)` to apply the current redaction rules again to every stored string. `env` names the Claude Code folder, so the run can read the original text of a session that still exists.
- Set `retention_days` in `archive/config.json` inside the store to expire sessions older than that many days. The capture worker checks once a day. A value of 0 or no value keeps every session.
- If a call returns `LOCK_BUSY`, retry later. The capped error log can omit entries if two hooks write at once.

## Curation API

Install the standalone library with `npm i @dean0x/curation`. Import its entry from `@dean0x/curation`. The library has no TypeScript declarations.

Curation 0.3.0 passed `status` and notes checks with archive 0.2.3 and 0.2.5 stand-alone projects. Curation 0.2.0 passed `status` and notes checks with archive 0.1.1 stand-alone projects. It also passed with archive 0.2.2 and 0.2.3 stand-alone and managed projects. Curation 0.1.0 cannot find the Git store that those newer versions create.

The library entry does not read host arguments or start a worker on import. It loads no SQLite or store until a call needs one.

These entry points check the project and get its reference internally:

- `runCurationCommand(argv, { cwd })` runs one `curation <sub>` command in an active archive project. `argv` holds the subcommand and its arguments. The result has the exit code and the lines for stdout and stderr.
- `runNotesCommand(argv, { cwd, env })` reads notes. `argv` holds the search words or `--full` and the ids. The result has the rendered text or an error. This function first appears in 0.2.0.
- `runCurationWorker()` is the entry point for the detached worker. It reads the worker environment and prints nothing.

Two entry points are for the MCP server and the start hook of another agent. They take a project reference, and they first appear in 0.3.0:

- `sessionLessons(p, env)` returns the text of the active notes, or `undefined` when there is none to give.
- `triggerNoteJob(p, event, { entry, env })` starts the curation worker if it is due. `event` is `SessionStart` or `SessionEnd`, and `entry` is the file that the worker runs.

If the reader finds an unsupported `project.json` form, `status` reports `UNSUPPORTED_PROJECT_RECORD`. The notes call returns the same error code and gives the advice to the optional `report` callback. The record does not hold its archive version. The advice is to update to the latest version of the package that you use.

The hook handlers, the lifecycle slots, `sessionLessons` and `triggerNoteJob` are for the archive CLI. The CLI has its own copy of curation and the archive code. It never loads the published library. The library does not export a function to make the project reference that these interfaces need.

Main limits:

- Curation does not start in a folder that is not a git project.
- The database is `curation/curation.db` inside the archive store. It uses rollback-journal mode. The library refuses a database with a `-wal` or `-shm` file next to it.
- Version 0.4.0 changes the curation database to format 2 on its first successful write open. Version 0.3 cannot read format 2. The upgrade keeps no copy of the old format.
- A purge removes copies of a note from the active list, the waiting list, the removed list and note history. `status` shows "purge incomplete" until cleanup is complete.
- Extract, second look and review share one call per 30 minutes for each project. There is no daily call or token limit.
- Each trust class qualifies for an extract at 24,000 characters of new text or when its oldest new user message reaches 12 hours. An extract must include a user message. The [curation guide](curation.md#what-the-calls-cost) gives the input limits.
- The curation doctor report adds `dailyUsage`. It gives the current UTC day's `calls` and `tokens`. A `null` value means that the store is absent or its usage is unavailable. For unavailable usage, `dailyUsageFault` names the file and says what to do; else it is `null`. It also adds `damagedLogLines`, the count of damaged lines in the call log. The historical `days` field is unchanged.

