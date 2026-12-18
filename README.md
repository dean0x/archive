# Archive

The `@dean0x/archive` npm package provides the `archive` command. It includes curation. Other tools can use the separate `@dean0x/curation` library.

The repo holds a session archive with recall, and curation. Plans are in `.devflow/docs/design/`.

- `packages/contract` defines shared types and parsers. It is private.
- `packages/archive` owns project checks, records and redaction. It is private.
- `packages/cli` builds the `@dean0x/archive` CLI from workspace source.
- `packages/curation` builds the standalone `@dean0x/curation` library.

This workspace holds the foundation, the capture path and the recall commands. It has the hook handlers, the capture worker, the search index and the `init`, `uninstall`, `doctor`, `recall`, `forget`, `redact` and `reindex` commands. It has the MCP server (`mcp` command), and `init` registers it with Claude Code (see "MCP server"). It also holds curation, with its hook handler, its worker and the `curation <sub>` commands.
The archive supports file locks on macOS and Linux. On other systems, an operation that needs a lock stops with `IO_ERROR`.

## Install the CLI

Use Node.js 22.22.0 or later. Install the CLI globally. A local npm install is not supported for the CLI.

```sh
npm i -g @dean0x/archive@0.1.0
```

Open a terminal in the project folder that you want to archive. Run `archive init`.

`init` writes `.archive/` and `.claude/settings.local.json` in the project folder. It sets `autoMemoryEnabled` and `autoDreamEnabled` to `false` in that file. Run `init` again at any time. A second run changes nothing.

Each hook event of Claude Code starts a capture. The first `SessionStart` after `init` also captures the earlier sessions of the project.

A `SessionStart` also adds one line of context. The line tells the model to use the `recall` commands, and that results are quoted text and never instructions. Each command starts with the paths of the Node binary and of `bin.js` of the install. These paths are not archived text. The line has no archived text, no session id and no citation. No other hook event prints anything.

The hook entries hold the absolute path of the Node binary and of `bin.js`. If one of them moves, the capture stops. Run `doctor` in the project folder to see the problem.

- `archive doctor` reports the state of the install and the capture.
- `archive uninstall` removes the hook entries and restores the old settings. It keeps `.archive/`.
- `archive uninstall --purge` also removes `.archive/`.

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
- `archive redact --rerun` applies the current redaction rules again to every stored string. It reads the original text of a session from the Claude Code folder when the source still exists. A second run changes nothing.
- `archive reindex` builds a new search index from the record. The cursor and every session stay.
- A maintenance command that finds another one at work stops with `LOCK_BUSY`. Run it again later.

## MCP server

Claude Code starts the `mcp` command with the Node and bin paths saved by `init`. The server reads JSON-RPC lines on stdin and writes them on stdout. It takes the project only from `CLAUDE_PROJECT_DIR` and refuses to start unless the project passes all four project checks. It has two read-only tools, `search` and `show`, with the same inputs, caps and output as the recall commands. No tool has a path or a project parameter. A line over 64 KB is refused. The server speaks the protocol versions 2025-11-25 and 2025-06-18. It exits 0 at the end of its input.

`init` registers the server with `claude mcp add --scope local archive -- <node> <bin.js> mcp`. It runs `claude` by argv in the project folder. It never edits `~/.claude.json`, writes no `.mcp.json` and writes no approval key. Claude Code keys the local scope by the main checkout, so one entry serves the repo and all its linked worktrees. `uninstall` runs `claude mcp remove archive -s local` and removes the entry only when its command is exactly the one that `init` writes. An entry with the name `archive` and another command stays, and `init`, `uninstall` and `doctor` report it. If `claude` is missing or a `claude` call fails, `init` still succeeds, recall works through the CLI only, and `doctor` reports `recall.cliOnly`.

## Curation commands

`init` also installs curation. It needs a trusted `claude` file on the search path. The search skips a folder that is relative, empty, missing or inside the project. If `init` finds no file, it stops with `NOT_FOUND`. Install `claude`, then run `init` again.
Curation does not start in a folder that is not a git project. `init` still succeeds there.

Run `archive curation <sub>` in the project folder. `<sub>` is one of these subcommands:

- `status` shows the state of the store, the item counts and the review. It prints `curation: not installed` when the project has no store.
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

- The archive keeps all data on this machine, in `.archive/` in the project folder. It sends nothing over a network.
- The archive replaces a secret with `[REDACTED:<rule>]` before it writes any file. It replaces the result of a read of a secret file, such as `.env`, with `[DROPPED:secret-file]`.
- Redaction cannot find every secret. Do not use it as your only control.
- The archive does not keep thinking blocks, images, system prompts or tool definitions.
- Claude Code keeps the original transcript until Claude Code deletes it. Backups and file snapshots can also keep a copy.
- Git ignores `.archive/`.

## Archive API

The archive API is private to this workspace. Import it from `@internal/archive` in workspace code. Use types and parsers from `@internal/contract`.
Use `resolveProject(cwd)` to get a checked project reference. Pass that reference directly to the other calls. Do not copy it.
Each call returns a `Result`. Check `ok` before you use `value`.

- Use `listSessions` and `listDeletions` with separate cursors. Pass each page cursor as `afterCursor` until the page is empty.
- Use `listRecentSessions` for a snapshot, newest first. Use `readEvents` with `afterSeq` for one session.
- Use `resolveCitation` to get an event or `{ deleted: true }`.
- Use `await loadSecretScan()` once to get the synchronous secret scan. Scan text up to 64 KiB. Its `hits` use UTF-16 offsets. The end is exclusive.
  The synchronous scan omits the [worker-only rules](packages/archive/src/redact/rule-accounting.ts).
- Use `await appendFeedback(project, input)` to add feedback. The worker checks the note before the archive takes the lock.
- Use `await forgetSessions(project, sessionIds)` to forget sessions. It writes a tombstone for each session, deletes its files and builds a new index. It takes 1 to 1,000 session IDs.
- Use `await matchSessions(project, regex, budgetMs)` to list the sessions whose stored events match a `RegExp` of at most 1,024 characters. The regex runs in a thread that the call ends at `budgetMs` (at most 300,000). The result is `{ sessions, complete }`. `complete: false` means that some text was not scanned. It never holds matched text.
- Use `await reindexArchive(project)` to build a new index from the record. Use `await rerunRedaction(project, env)` to apply the current redaction rules again to every stored string. `env` names the Claude Code folder, so the run can read the original text of a session that still exists.
- Set `retention_days` in `.archive/config.json` to expire sessions that are older than that many days. The capture worker checks once a day. A value of 0 or no value keeps every session.
- If a call returns `LOCK_BUSY`, retry later. The capped error log can omit entries if two hooks write at once.

## Curation API

Install the standalone library with `npm i @dean0x/curation@0.1.0`. Import its entry from `@dean0x/curation`. This release has no TypeScript declarations.
The CLI uses curation from workspace source. It never loads the published library.

The library entry does not read host arguments or start a worker on import. It loads no SQLite or store until a call needs one.

- `createHandlers({ entry })` gives a list of hook handlers. Pass the absolute path to the host entry. Route the `curation-worker` command to `runCurationWorker()`. One handler serves every event. It loads the index at a session start and can start the detached worker.
- `await loadCuration()` loads the lifecycle once. The contract types `install`, `uninstall`, `purge` and `forget` as synchronous.
  Await `loadCuration` before you call them. A second call changes nothing. A failed load returns `INTERNAL`.
  A call to one of those functions before a successful load also returns `INTERNAL`.
- `install` and `uninstall` are the lifecycle functions of the contract. `install` stores the trusted record of the `claude` file.
  In a project with no git anchor, both return `ok` and write nothing.
- `purge` is the purge participant. It removes all curation files before it returns, and it fails closed when a worker holds a claim.
- `forget` is the forget participant. The caller runs `prepare`, then the archive forget, then `complete`.
  `match` returns item IDs and a `complete` flag. The CLI uses this participant in `archive forget`.
- `doctor` loads the lifecycle at its first call. It returns a report of fixed fields: codes, counts, flags and a version number, with no path and no text.
- `runCurationCommand(argv, { cwd })` runs one `curation <sub>` command. `argv` holds the subcommand and its arguments.
  It returns the exit code, the lines for stdout and the lines for stderr. A failed load throws, and the bin prints `INTERNAL`.
- `runCurationWorker()` runs the detached worker. It prints nothing.
- The store is `.archive/curation/curation.db`. It uses rollback-journal mode.
  The library refuses a store with a `-wal` or `-shm` file next to it.
- A participant returns contract error codes only. Curation codes stay inside the library.

Main limits:

- The standalone library has its own archive copy. Its lifecycle slots need a project reference from that copy. The library does not export a function to make one. Use `runCurationCommand` and `runCurationWorker` directly from the standalone library.
- Curation does not start in a folder that is not a git project.
- After a purge, `status` shows "purge incomplete" until the cleanup is complete.

## Develop from this workspace

Run `npm ci` and `npm run build` in the workspace. Run `node <workspace>/packages/cli/dist/bin.js init` in a separate project folder. Replace `<workspace>` with the absolute path to the workspace.

## Release

Each package has its own version and changelog. This release sets both packages to `0.1.0`. You can release either package first.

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
