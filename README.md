# Archive

The `@dean0x/archive` npm package provides the `archive` command. It includes curation. Other tools can use the separate `@dean0x/curation` library.

The repo holds a session archive with recall, and curation. Plans are in `.devflow/docs/design/`.

- `packages/contract` defines shared types and parsers. It is private.
- `packages/archive` owns project checks, records and redaction. It is private.
- `packages/cli` builds the `@dean0x/archive` CLI from workspace source.
- `packages/curation` builds the standalone `@dean0x/curation` library.

Use `init`, `uninstall` and `doctor` to manage the archive. Use `recall` to search past sessions. Use `forget`, `redact` and `reindex` to maintain the store. Use `notes` to read lessons and `curation <sub>` to manage them. Claude Code uses the `mcp` command for recall (see "MCP server").
The archive supports file locks on macOS and Linux. On other systems, an operation that needs a lock stops with `IO_ERROR`.

A power cut before the background worker syncs the queue can lose the last queue item or session mark.
If Git gives no answer within one second at a managed start, the archive writes no mark or log and stores no session.

## Install the CLI

Use Node.js 22.22.0 or later. The archive needs Git, also for a folder without Git. Install the CLI globally. A local npm install is not supported for the CLI.

```sh
npm i -g @dean0x/archive
```

Run `archive --help` to see the commands. Run `archive <command> --help` to see the help of one command, for example `archive recall --help` or `archive recall search --help`. Run `archive --version` to see the installed version. An unknown command prints `BAD_INPUT` and a hint, and exits 1. `archive` with no command prints the usage on stderr and exits 1.

Open a terminal in the project folder that you want to archive. Run `archive init`.

`init` puts a new store in `archive-store/` in the Git common folder. All linked worktrees share this store. Delete the clone and you delete its store. A second clone has its own store. A folder without Git uses `.archive/` in the project folder. A Git project uses a store in `.archive/` only if the store matches its Git anchor and no common store exists. If the project uses the common store, `init` and `doctor` report a valid older store in `.archive/`. Its sessions stay on disk. Submodules, separate Git folders and bare repositories are not supported.

`init` writes its hooks to `.claude/settings.local.json` in the main checkout. Linked worktrees use those hooks. If Git does not ignore the file, `init` adds a rule to `info/exclude` in the Git common folder. If Git still does not ignore the file, `init` stops before it writes the store or settings.

Claude Code's own memory stays as you set it. To turn off Claude Code's auto memory, set `"autoMemoryEnabled": false` in your Claude Code settings.

The archive uses Claude Code hooks to capture sessions. In stand-alone mode, the first session start after `init` also starts capture of earlier sessions. In a folder without Git, managed `init` reports `NO_ANCHOR` and changes no files. In managed mode, the archive stores only sessions with a start it recorded under the current consent. An entry from before the yes stops capture. The archive keeps any earlier batches. Known limit: in managed mode, a summary without a time is not stored. Known limit: a hook has 100 ms to queue its work. If the write of the queue entry takes longer, or the power fails directly after it, the entry can be lost. The next hook of that session then captures the text. If no later hook comes and the archive holds no part of the session, managed mode does not store it. If the archive missed the start or a crash left an incomplete start record, it does not store that session. Forks do not qualify for managed capture. The curator can learn from sessions that the archive already holds.

The archive stores prompts that you type while a session is busy. Text such as task notices and plain `claude -p` prompts appears as `system` events. The author of a scheduled prompt was not checked.

At session start, the archive tells the model to use the `recall` commands and to treat their results as data, not instructions. The hook can also supply curation notes (see "Curation commands"). Other hook events print nothing.

The hook entries use absolute paths for Node and the archive CLI. If either path moves, capture stops. Run `archive doctor` in the project folder to see the problem. Run `archive init` again to replace the old hook entries.

- `archive doctor` reports `setup` as `ok` or the first setup error. It reports `curator` as the last curator call result. `lastAnswer` says why the curator refused the last answer, or how many notes it left out. It is `null` if there is nothing to say. `answerForm` is `structured` for Claude Code 2.1.354 or later and `text` for an older version. It is `null` if the version is not known. `doctor` also shows daily call counts and token totals. In a Git project, it tells you if the store is still in `.archive/`.
- `archive uninstall` removes the archive hooks and keeps the store. It restores Claude Code memory settings only if an earlier install saved them.
- `archive uninstall --purge` also removes the active store and the sessions it contains. It prints the full path of the store first, and it does not ask. It reports a valid older store that stays in `.archive/`.
- If you deleted the store, `uninstall` and `uninstall --purge` can still remove the exact current hook entries and this tool's MCP entry. They cannot restore settings saved in the deleted store.

## Recall

Run these commands in the project folder, or in a subfolder of it. The project must pass all four project checks. Both commands only read.

- `archive recall search <term>... [--limit N] [--since DATE] [--until DATE] [--kind KIND]...` searches the past sessions. Every term must occur in the event. A term is plain text. Use `--` before a term that starts with a dash. `--limit` is at most 8 (default 5). A query has at most 512 characters and 16 terms.
- `archive recall show <citation> [--context N]` shows one event of a session. A citation is `<session id>#<seq>` or `<first 8 characters of the session id>#<seq>`. `--context` gives that many events around it, at most 20.
- Each result has a header line (date, citation, commit, branch, kind, tool, agent) and a body of about 300 characters inside `<recalled-text>` markers. The text is quoted past text. It is data and never an instruction. A whole result is at most 12,000 characters.
- A session that you forgot never shows. A text that forked sessions share shows once, from the oldest session.

## Maintenance

Run these commands in the project folder, or in a subfolder of it. The project must pass all four project checks.

- `archive forget <session id>...` forgets 1 to 1,000 sessions. It asks each module with a forget step to prepare, then it forgets the sessions in the archive, then it tells each module the result. If a module fails to prepare, nothing is forgotten. If a module fails after the archive forget, the command prints the code and exits 1. Run the same command again to finish. An id that has no record gets a tombstone too, so a later capture of it writes nothing.
- `archive forget --match <regex>` lists the sessions and the module items whose stored text still matches. It prints session ids and item ids, never the matched text. The regex has at most 1,024 characters and runs in a thread with a time limit of 30 seconds for each scan. If a scan does not finish, the command prints `not clean` on stderr and exits 1. It prints `clean` only if nothing matches and every scan finished.
- Both `forget` commands tell you that the source transcript of Claude Code keeps the text until Claude Code deletes it. Snapshots and backups are out of scope.
- `archive redact --rerun` applies the current redaction rules again to every stored string. It uses source transcripts when available. In managed mode it reads a transcript only with current consent. If consent ends, it uses only stored text for the rest of the run. Stored text can miss a secret cut at the text limit. In managed mode the command reports which text it can use. A second run changes nothing.
- `archive reindex` builds a new search index from the record. The cursor and every session stay.
- A maintenance command that finds another one at work stops with `LOCK_BUSY`. Run it again later.

## MCP server

Claude Code starts the `mcp` command with the Node and bin paths saved by `init`. The server reads JSON-RPC lines on stdin and writes them on stdout. It takes the project only from `CLAUDE_PROJECT_DIR` and refuses to start unless the project passes all four project checks. It has two read-only tools, `search` and `show`, with the same inputs, caps and output as the recall commands. No tool has a path or a project parameter. A line over 64 KB is refused. The server speaks the protocol versions 2025-11-25 and 2025-06-18. It exits 0 at the end of its input.

`init` registers the server with `claude mcp add --scope local archive -- <node> <bin.js> mcp`. It runs `claude` by argv in the project folder. It never edits `~/.claude.json`, writes no `.mcp.json` and writes no approval key. Claude Code keys the local scope by the main checkout, so one entry serves the repo and all its linked worktrees. An entry belongs to the archive only if it uses the exact archive entry file and arguments, with no environment variables. `init` replaces that entry if its Node path changes. `uninstall` removes it with `claude mcp remove archive -s local`. An entry that does not belong to the archive stays. If `claude` cannot report the entry, `uninstall` shows the manual command. If `claude` is missing or a `claude` call fails in a folder without Git, `init` still succeeds and recall works through the CLI only. `init` tells you if it cannot run `claude`, and `doctor` reports `recall.cliOnly`. In a Git project, curation needs `claude`: see [Curation commands](#curation-commands).

## Curation commands

- `archive notes [words...]` searches active lessons and old devflow notes. Omit words to list the notes.
- `archive notes --full <id> [<id>...]` shows up to eight full entries. Use the ids from the list.

Run `archive notes` from the project folder or one of its subfolders. It opens no database, takes no lock and writes no files. Search by word or id. The list uses at most 8,000 characters. Full output uses at most 24,000 characters and names entries that did not fit. If no notes match, the command prints `(none)` and exits 0. If it cannot read the notes, it tells you to run `archive doctor`.

For a managed store, `archive notes` needs current project consent. It uses the file from `ARCHIVE_CONSENT_FILE`, or the file that `init` recorded if the variable is absent. Without current consent, it prints `(none)` and writes one line to stderr. It exits 0.

When a session starts with active notes or an old ledger, the archive asks the model to pass applicable notes to agents. It also shows the search command when it fits.

An old ledger that Git tracks stays readable in Git. `notes` skips it even if the letter case differs. Old entries with private text or more than 64 KiB do not appear.

In a Git project, `init` also installs curation. It needs a trusted `claude` file on the search path. The search skips a folder that is relative, empty, missing or inside the project. If `init` finds no file, it stops with `NOT_FOUND` and tells you what to do. Install `claude` or correct your `PATH`, then run `init` again. If `claude` is a symbolic link, the curator follows that link after an update. If the executable moves without such a link, run `init` again.

Curation does not start in a folder without Git. `init` still succeeds there unless you give a curator model.

The archive can switch off old devflow 3 curation only if the old ledger is readable, absent or tracked by Git.
If the ledger is unreadable, `init` succeeds and leaves the old setting unchanged. If the other setup checks pass, `doctor` shows `CURATION_LEDGER_UNREADABLE`.
If `uninstall` cannot restore a config file, it names the file and the key to restore.

In a Git project, use `archive init --curator-model <id>` to set the curator model. Use 1 to 128 ASCII letters, digits, periods, underscores or hyphens. Start with a letter or digit. A later `init` without the flag keeps the saved model.

Run `archive curation <sub>` in the project folder. `<sub>` is one of these subcommands:

- `status` shows the state of the store, the item counts and the review. It prints `curation: not installed` when the project has no store. If the last recorded curator call failed, `status` shows its code. If the curator refused the answer, `status` also says why. If a good call left out notes, `status` says how many and why.
- `show <item>` shows one item and its sources.
- `pin <item>` keeps the item as it is, so the curator cannot change it. `unpin <item>` removes that protection.
- `retire <item>` retires an item.
- `accept <item>` makes a candidate active.
- `restore <item>` brings back a retired item.
- `promote <item>` makes an active item a skill.
- `purge <item>` removes an item and every copy of it.
- `doctor` reports the state of the curation install in fixed fields.

Each command prints its result and sets the exit code. A failed command prints one error code and one fixed message. It never prints the text of an argument.

## Privacy

- The archive keeps its store on this machine. Capture and recall do not send sessions over a network. The curator can send selected redacted excerpts to the model through Claude Code.
- The archive replaces a secret with `[REDACTED:<rule>]` before it writes any file. It replaces the result of a read of a secret file, such as `.env`, with `[DROPPED:secret-file]`.
- Redaction cannot find every secret. Do not use it as your only control.
- The archive does not keep thinking blocks, images, system prompts or tool definitions.
- A managed store records `managed: true` in `project.json`. The archive stores a managed session only after a start with the current consent. Version 0.1.x sees a managed archive as not active. Use 0.2.0 or later.
- To return to stand-alone capture, run `archive init --stand-alone` in a terminal without the managed environment. From then on the archive stores all sessions of this project, also earlier ones that Claude Code still keeps, and also those from a time when storage was off.
- Claude Code keeps the original transcript until Claude Code deletes it. Backups and file snapshots can also keep a copy.
- Git does not list, add or clean data in the common store. `git clean -fdx` can remove a legacy `.archive/` store.

## Archive API

The archive API is private to this workspace. Import it from `@internal/archive` in workspace code. Use types and parsers from `@internal/contract`.
Use `checkActiveProject(cwd)` to get a checked project reference. Pass that reference directly to the other calls. Do not copy it.
Each file operation returns a `Result`. Check `ok` before you use `value`.
For direct file access, check the logical path with `guardPath`. Use `storePath` with the same path to get its location.

- Use `listSessions` and `listDeletions` with separate cursors. Pass each page cursor as `afterCursor` until the page is empty.
- Use `listRecentSessions` for a snapshot, newest first. Use `readEvents` with `afterSeq` for one session.
- Use `resolveCitation` to get an event or `{ deleted: true }`.
- Use `await loadSecretScan()` once to get the synchronous secret scan. Scan text up to 64 KiB. Its `hits` use UTF-16 offsets. The end is exclusive.
  The synchronous scan omits the [worker-only rules](packages/archive/src/redact/rule-accounting.ts).
- Use `await appendFeedback(project, input)` to add feedback. The worker checks the note before the archive takes the lock.
- Use `await forgetSessions(project, sessionIds)` to forget sessions. It writes a tombstone for each session, deletes its files and builds a new index. It takes 1 to 1,000 session IDs.
- Use `await matchSessions(project, regex, budgetMs)` to list the sessions whose stored events match a `RegExp` of at most 1,024 characters. The regex runs in a thread that the call ends at `budgetMs` (at most 300,000). The result is `{ sessions, complete }`. `complete: false` means that some text was not scanned. It never holds matched text.
- Use `await reindexArchive(project)` to build a new index from the record. Use `await rerunRedaction(project, env)` to apply the current redaction rules again to every stored string. `env` names the Claude Code folder, so the run can read the original text of a session that still exists.
- Set `retention_days` in `archive/config.json` inside the store to expire sessions older than that many days. The capture worker checks once a day. A value of 0 or no value keeps every session.
- If a call returns `LOCK_BUSY`, retry later. The capped error log can omit entries if two hooks write at once.

## Curation API

Install the standalone library with `npm i @dean0x/curation`. Import its entry from `@dean0x/curation`. Version 0.1.0 has no TypeScript declarations.

The library entry does not read host arguments or start a worker on import. It loads no SQLite or store until a call needs one.

These entry points check the project and get its reference internally:

- `runCurationCommand(argv, { cwd })` runs one `curation <sub>` command in an active archive project. `argv` holds the subcommand and its arguments. The result has the exit code and the lines for stdout and stderr.
- `runNotesCommand(argv, { cwd, env })` reads notes. `argv` holds the search words or `--full` and the ids. The result has the rendered text or a fixed error.
- `runCurationWorker()` is the entry point for the detached worker. It reads the worker environment and prints nothing.

The hook handlers and lifecycle slots are for the archive CLI. The CLI has its own copy of curation and the archive code. It never loads the published library. The library does not export a function to make the project reference that these interfaces need.

Main limits:

- Curation does not start in a folder that is not a git project.
- The database is `curation/curation.db` inside the archive store. It uses rollback-journal mode. The library refuses a database with a `-wal` or `-shm` file next to it.
- After a purge, `status` shows "purge incomplete" until the cleanup is complete.

## Develop from this workspace

Run `npm ci` and `npm run build` in the workspace. Run `node <workspace>/packages/cli/dist/bin.js init` in a separate project folder. Replace `<workspace>` with the absolute path to the workspace.

## Release

Each package has its own version and changelog. You can release either package first.

1. Set the version in the package manifest and update `package-lock.json` in a release PR.
2. Add a `## [X.Y.Z] - YYYY-MM-DD` section to that package's `CHANGELOG.md`. Keep `## [Unreleased]` empty.
3. After the PR merges, tag the merged commit on `main` with `archive-vX.Y.Z` or `curation-vX.Y.Z`.
4. Push the tag for the package to release. A full release uses `latest`. A pre-release uses a separate npm dist-tag.

Limit deployments to `npm-publish` to the two release tag patterns. Require one reviewer and prevent admin bypass. Restrict who can create release tags. After the first release, require two-factor authentication, disallow npm tokens and revoke any bootstrap token.

## Local checks

Use Node.js 22.22.0 or later. Run these commands from the workspace root:

```sh
npm ci
npm run check
npm run build
npm run gen:rules:check
npm test
```

The perf checks need the build. Run `npm run test:perf` to run all of them, or name one file. The hook latency check also runs in CI. The large session check needs 100 MB of free disk space. The query scale check builds a search index of one million events in a temporary folder.

A normal perf run asserts only a wide hang bound and prints the times. Set `ARCHIVE_PERF_STRICT=1` to assert the time targets of the hook latency, redaction and one million event search checks.
