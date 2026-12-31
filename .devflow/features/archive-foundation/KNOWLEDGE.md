---
type: Feature Knowledge
feature: archive-foundation
title: Archive foundation (contract, archive, cli)
description: "Use when changing capture, the worker, the writer, init, uninstall, purge, doctor, hook dispatch, locks, redaction or contract names. Keywords: archive, ProjectRef, lock, queue, hook, purge, redaction."
tags: [architecture]
directories: [packages/contract/src, packages/archive/src/capture, packages/archive/src/install, packages/archive/src/redact, packages/archive/src/parser, packages/archive/src/store, packages/archive/src/index, packages/archive/src/recall, packages/archive/src/mcp, packages/archive/src (handlers.ts, lookup.ts, fsx.ts, sqlite.ts), packages/cli/src, tests]
created: 2026-12-14
updated: 2026-12-17
---

# Archive foundation

## Rules

- **KB-INV-1** The contract package does no I/O. It parses unknown input at the boundary and returns a `Result` with a fixed error code and a fixed message.
- **KB-INV-2** Every file and folder name comes from contract `NAMES` and the id parsers. Pass a root-relative path to `guardPath` before any I/O.
- **KB-INV-3** Only the archive project checks give the `ProjectRef` brand. Never build, copy or serialize a `ProjectRef` by hand.
- **KB-INV-4** Each package has one SQLite owner file. In the archive it is `packages/archive/src/sqlite.ts`, and only `lock.ts` and `index/db.ts` import that wrapper. In curation it is `packages/curation/src/shell/db.ts`. `tests/import-direction.test.ts` enforces the owner list. SQLite never loads on the hook path (KB-INV-5).
- **KB-INV-5** The built hook bundle never loads the lock, sqlite, the archive index, the redaction worker or the redaction rules. A test walks the built chunk graph. The package entry has no static line to the feedback writer or the secret scan: `appendFeedback` and `loadSecretScan` in `packages/archive/src/lookup.ts` load them by dynamic import. A static re-export would put their code in a chunk that the hook loads, as soon as any chunk calls them.
- **KB-INV-6** After a holder gets `lock.db` or `maint.db`, it compares `fstat` of its handle with `lstat` of the path. If it cannot find the descriptor, it fails closed.
- **KB-INV-7** Every hook path exits 0 and writes stdout at most once. Each handler runs under a time budget.
- **KB-INV-8** Record readers do not use the lock, sqlite or the index. A reader never repairs a file. Only a writer under the lock repairs a tail.
- **KB-INV-9** Redaction fails closed. A worker failure or a timeout gives the fixed drop marker. The runner never replays that item.
- **KB-INV-10** `rules.generated.ts` must match the output of `npm run gen:rules` byte for byte. `npm run gen:rules:check` proves it.
- **KB-INV-11** Other packages import only the package entry points. Do not rename or remove a public export without agreement from the packages that use it.
- **KB-INV-12** `checkAdoptable` adopts an existing `.archive/` only if it holds this tool's valid `project.json`. An empty folder or the folder of another tool gives `UNTRUSTED_FILE`, and nothing changes. A purge removes the rest of the folder, so it must never reach files that this tool did not write.
- **KB-AP-1** Run `npm run build` before runtime tests. The private archive and contract exports resolve to `dist`. Vitest maps the curation package name to its source entry so it uses the same archive module as the tests. `npm run check` needs no build.
- **KB-AP-2** Take file and folder names from `NAMES` in `packages/contract/src/names.ts`. Use `PUBLISHED_PACKAGE_NAME`, `CLI_COMMAND_NAME` and `CURATION_PACKAGE_NAME` from the same file. Use the curation name as a literal only for an import specifier.
- **KB-AP-3** Do not import `lock.ts` statically in a hook parent or a record reader. It loads sqlite. `store/feedback.ts` uses a dynamic import for this reason.
- **KB-AP-4** Do not log input, exception text or paths. The error log keeps codes, session ids and seqs only.
- **KB-AP-5** Do not add a lock to the error log. It can drop a line under a concurrent update. This is deliberate, because the hook must not take the lock.
- **KB-AP-6** Do not use the payload `cwd` to find the project. Do not copy `cwd` or `transcript_path` into queue items.
- **KB-AP-7** Do not list `/dev/fd` with a directory read, and do not add a per-entry status call to the scan in `fsx.ts`. That call fails with `EBADF` on macOS, and every lock call then gives `IO_ERROR` in place of `LOCK_BUSY`. The scan lists names only.
- **KB-AP-8** Do not hand-edit `rules.generated.ts`. Do not write a test secret as one literal string. Build it from fragments.
- **KB-AP-9** Do not return a partial result when a size cap is hit. Return `INPUT_TOO_LARGE`. The one exception is the `doctor` totals: they are a `ByteCount` (`exact`, `at-least` or `unknown`) that says how far the number can be trusted.
- **KB-AP-10** Do not treat a staging name as permission to remove a file. The name parser returns the name only.
- **KB-INV-13** The hook parent only queues: it writes one work item with ids only, starts the detached worker when no live pid hint exists, and takes no lock, reads no source and returns no archived text. Its only context is the fixed recall line (`SESSION_START_CONTEXT`) at a `SessionStart`; the other five events print nothing.
- **KB-INV-14** One capture batch is written in one hold of the main lock (`writeGroup` puts several in one), in the fixed order of `WRITE_STEPS` for each session. A batch whose `sourceBase` no longer matches the stored offsets writes nothing and gives `CONCURRENT_CHANGE`.
- **KB-INV-15** A queue item leaves the queue only when its outcome is durable or the item is invalid. A retry stays queued. A fatal code stops the drain.
- **KB-INV-16** The worker trusts no input. It copies five environment names, needs `ARCHIVE_INTERNAL` equal to `1`, runs all four project checks, and stops if its root differs from `ARCHIVE_PROJECT_ROOT`.
- **KB-INV-17** Rule 7 (secret files) runs on tool pairs before the redaction runner. It errs to yes: a wrong yes drops one result, and a wrong no keeps a secret.
- **KB-INV-18** A purge removes by path, so it refuses a project folder or git folder that others can write (o+w) without the sticky bit. Group write alone does not refuse. `uninstall --purge` asks first (`checkPurgeAllowed`), and a refusal changes nothing.
- **KB-INV-19** `install.json` records the exact hook commands that `init` wrote. Ownership is exact string equality. A look-alike command belongs to someone else and gives `SETTINGS_UNTRUSTED` when no owned entry exists.
- **KB-AP-11** Do not read `IO_ERROR` from the runner as the drop marker. It means that no thread tried the text. The parser and the worker handle it by a fixed rule (see Gotchas).
- **KB-AP-12** Do not make the queue item write synchronous. The write, sync and rename are asynchronous, so the budget timer of the hook can end a stalled disk.
- **KB-AP-13** Do not remove a folder because its name has the temp shape. Prove that this tool wrote it (`project.json` plus the anchor), and check that Git tracks nothing in it.
- **KB-AP-14** Do not prove a lock wait with an elapsed time or a spy on the `DatabaseSync` constructor. Spy `DatabaseSync.prototype.exec` and assert the busy timeout of each lock statement. An elapsed bound is a hang limit only.
- **KB-AP-15** Do not gate CI on the hook latency targets or on the 1 ms redaction p95 target (`redact-bench.test.ts`). CI asserts only a wide hang bound. The targets run with `ARCHIVE_PERF_STRICT=1` on a local machine.
- **KB-INV-20** Recall drops the hits of every tombstoned session per query, from the record, because a reader may sit on an index generation that still holds the rows. Every body is at most 320 characters, a result at most 12,000, `limit` at most 8, `context` at most 20. Archived text is neutralized (envelope markers, header-form lines, control characters, and every default-ignorable code point plus U+061C) before it is printed.
- **KB-AP-16** Do not import `recall/*` or `index/*` statically from a module that the hook bundle loads. `lookup.ts` is the one door: it imports the engine and the MCP server dynamically. Do not name that module or its folder `recall`, `index`, `lock`, `sqlite` or `mcp`: the hook chunk test reads those names as forbidden.
- **KB-INV-21** The MCP server (`archive mcp`) takes its project only from `CLAUDE_PROJECT_DIR`, never from the working folder or an argument, and the project passes all four checks before the first message is read. It writes nothing but JSON-RPC lines to stdout and reads lines of at most 64 KB. It speaks the `initialize` handshake of the versions in `SUPPORTED_PROTOCOL_VERSIONS` only. The probe of the newest era (`server/discover`) gets "Method not found", and the client falls back. Its tools take no path or project parameter.
- **KB-AP-17** Do not write to stdout in the MCP path except the reply lines of `serveMcp`, and do not put the text of an input in an error. Protocol errors use the fixed texts of `RPC`, and a tool failure prints its code and the fixed message of the code.
- **KB-INV-22** A maintenance run (forget, retention expiry, reindex, redact rerun) holds `maint.db` for the whole run with no wait. It samples `gen_record`, `gen_feedback` and `index_gen` in a short main-lock hold, prepares outside the lock, and publishes under the lock only if the sample is unchanged. Else it prepares again, at most 3 times, then gives `LOCK_BUSY` and changes nothing. The end-of-run cleanup of stale index files runs while `maint.db` is still held. The result is ok only after it, and only if no stale index file stays: an old generation that fails its write guard stays on disk, and the run then returns `UNTRUSTED_FILE`. The worker-start cleanup (`cleanStaging`) keeps returning ok.
- **KB-INV-23** A write to the record raises `gen_record` in the same main-lock hold, before the data changes. Forget and retention never touch `published`. Forget runs in a fixed order: tombstone append and sync, session files deleted, new index generation published, leftover temp files removed. A retry after a crash skips only the tombstone append, so no step can show a forgotten session again.
- **KB-INV-24** Redact rerun keeps every seq. It rewrites an events file by a temp file and a rename under the main lock, and then writes the redacted header strings of that session. After all sessions, it builds a new index generation from those headers. It writes `redaction` and `redaction_floor` last: the strings come before the index build, and only the floors come after it. The floor of the strings outside sessions (`strings_redaction_floor`) goes up only after the feedback notes and the remote are rewritten. A run that stops goes on at the floors, and a second run changes nothing.
- **KB-AP-18** Do not call the synchronous `withMaintLock` for a run that awaits the redaction runner, and never hold the main lock across an await. Use `withMaintLockAsync`: it holds `maint.db` across the waits and takes the main lock only in short synchronous steps.
- **KB-AP-19** Do not import `forget.ts`, `retention.ts`, `maintenance.ts`, `match.ts` or `redact/rerun.ts` statically from a module that the hook bundle loads. `lookup.ts` loads `maintenance.ts` by a dynamic import. A new dynamic chunk name needs a line in the skip pattern and the edge list of `tests/import-direction.test.ts`. The doors in `lookup.ts` are `searchRecall`, `showRecall`, `runMcpServer`, `forgetSessions`, `reindexArchive`, `rerunRedaction`, `matchSessions`, `appendFeedback` and `loadSecretScan`.
- **KB-INV-25** The cli `forget` calls the participants in the contract order and trusts none of their answers. `prepare` of every participant (NOT_FOUND means no data: skip it and never complete it; any other failure stops the run before the archive forget), then the archive forget, then `complete` of every prepared participant with the archive outcome, also after a failed archive forget. A throw, a malformed result or an unknown code from a participant is `INTERNAL`. The ids are checked and made unique once, before the first participant call. `forget --match` prints session ids and item ids only. An item id that is not id-shaped is dropped and the run is not clean.
- **KB-AP-20** Do not report a `forget --match` as clean unless nothing matched and every scan (archive and each participant) finished. A deadline, a failed thread, an unreadable file or a participant error is `complete: false`, and the cli exits 1.
- **KB-INV-26** The recall MCP entry exists only through `claude mcp add --scope local archive -- <node> <entry> mcp`, `get` and `remove ... -s local`, run by argv with the project root as working folder (`install/mcp-register.ts`). Nothing reads or writes `~/.claude.json` or `.mcp.json`, and no approval key is written. An entry is ours only if its local-scope `get` text shows exactly our command, our arguments and no environment variable; any other entry with the name is foreign and stays (init and uninstall say so, doctor reports it). A missing or failing `claude` never fails `init`; it leaves recall CLI only and `doctor` reports `recall.cliOnly`.
- **KB-AP-21** Do not run `claude` with a PATH entry that is relative, empty or inside the project root, and never with an empty PATH: the root is repo-controlled, and an empty PATH searches the working folder. Tests never run the real `claude`: `tests/setup/isolate-env.ts` puts a failing `claude` first on PATH, and a test that needs one uses `tests/helpers/fake-claude.ts`.

## Overview

This area is the base of the session archive. It has three packages. `contract` holds types, parsers, error codes and names. `archive` holds project checks, guarded file access, the lock, the capture path (queue, worker, parser, writer), redaction, and the install, purge and doctor steps. `cli` holds the private `bin`, the hook dispatcher, the lifecycle commands (`init`, `uninstall`, `doctor`), the maintenance commands (`forget`, `redact --rerun`, `reindex`) and the registry of modules.

Capture works in two processes. The hook parent writes one work item and may start a detached worker. The worker reads the Claude Code transcript, redacts it, and writes batches under the main lock. The curation module is a separate package, `packages/curation`, and is not part of this area. The search index (`index/*`) is written by the worker only; the writer takes an injected `Indexer`, and the worker supplies the real one. The base must stay safe for a hook that runs on every Claude Code event, so most rules here limit what the hook path can load, touch or print.

## System Context

- Runtime is Node ESM. The `engines` field sets the minimum Node version. CI runs on Ubuntu and macOS, and on two Node lines.
- Packages are `@internal/*` and private. The import direction is `contract` <- `archive` <- `cli`. A package may import another package only through its entry point. `tests/import-direction.test.ts` checks this.
- Each package `exports` map has two conditions. `types` points to `src` for `tsc`. `default` points to `dist` for runtime. The CLI build (`esbuild`) sets the `types` condition, so the bundle reads the source.
- The lock needs a file descriptor scan. It supports macOS (`/dev/fd`) and Linux (`/proc/self/fd`). On other platforms, an operation that needs a lock fails with `IO_ERROR`.

## Component Architecture

### Contract (`packages/contract/src`)

- `errors.ts` holds `ERROR_CODES` and a fixed message for each code. A `satisfies` check keeps the two in step.
- `names.ts` holds `NAMES`, `indexName`, and the two published names. `ids.ts` and `parse.ts` hold the parsers for ids, file names and data. `types.ts` holds the data types and the branded `ProjectRef`. `lifecycle.ts` holds the slots a module registers: `HookHandler`, `Install`, `Uninstall`, `Doctor`, `ForgetParticipant`, `PurgeParticipant`.
- Call `parseJson` first, then a data parser. The caller applies byte caps before JSON decode.
- All product names (`.archive`, the `ARCHIVE_*` variables, lock and anchor names) are in `names.ts` (contract v18). A rename changes only `names.ts`, the contract text and the tests that use a literal name.

### Project checks (`project.ts`, `guards.ts`, `git.ts`, `anchor.ts`)

- `resolveProject` finds a location. `checkActiveProject` runs the full check and gives a `ProjectRef`. The full check reads `project.json`, compares its id with the anchor, and asks Git whether the data folder is tracked or ignored.
- `checkActiveProjectFast` accepts only a location from `resolveProject`. It checks identity but does not call Git. The hook path uses it.
- The anchor lives in the Git common directory. A non-Git root must have no `.git` marker. `anchor.ts` reads and writes the anchor sibling files by parsed name.
- `recheckProject` validates an issued reference against current disk data without Git. Lock code calls it before and inside a hold.
- `guardPath` takes a root-relative path that starts with the data folder name. It allows an absent path. Use the operation result to tell absence from a valid file. `checkWriterFiles` checks the lock, its journal, the state and the queue before a write.
- `fsx.ts` opens files with private modes and checks the leaf again with `fstat`. The caller checks ancestors.

### Lock (`lock.ts`, `sqlite.ts`, `deadline.ts`)

- `withLock` takes the main lock. It gives the callback a monotonic `Deadline`. The callback calls `expired()` between steps. The wait limit and the hold limit are separate values. A hold limit above `MAINTENANCE_HOLD_MS` is `BAD_INPUT`.
- `withMaintLock` uses a second lock file with zero wait. It holds for a whole maintenance run. It does not use the main lock for the run.
- `lockState` reports `held` or `free`. `withFileLock` serves the install lock files. It accepts only an absolute, normalized path in a real directory, and only the two install lock names.
- A lock file must be empty. A non-empty file is `UNTRUSTED_FILE`. The transaction ends with `ROLLBACK`, so a new lock file stays empty. The journal mode must be `delete`.
- A second `withLock` on the same path in one process returns `LOCK_BUSY` at once. SQLite busy codes map to `LOCK_BUSY`. A callback that throws gives `INTERNAL`.
- A purge removes the lock file while a waiter waits. If `BEGIN EXCLUSIVE` fails and the waiter handle no longer matches the path, the result is `NOT_ACTIVE`, not an I/O error. A plain busy wait stays `LOCK_BUSY`.
- A purge holds two locks after the install lock: `maint.db` with no wait, then the main lock (`withPurgeLocks`). The install lock files lie outside the data folder, so a purge keeps them.
- Before the callback, the lock code rechecks the project id and the writer files again.

### Record read side (`store/*`, `api.ts`)

- `store/paths.ts` builds root-relative paths from `NAMES`, parsed ids and the UTC `started_at` of a header. `store/jsonl.ts`, `headers.ts`, `state.ts` and `tombstones.ts` read through `fsx` and parse with the contract.
- A scan reads the byte range that exists at open and ignores an incomplete tail. Event seqs must be contiguous from 1. Tombstone `n` must increase. An absent tombstone file is an empty log.
- The list calls read `published`, scan headers, then read `published` again. If the value changed, they retry up to a fixed bound, then return `LOCK_BUSY`. They filter on the first `published` value before they sort and page.
- Listings exclude initial headers, unpublished headers and tombstoned sessions. `readEvents` stops at the header `event_count`. `resolveCitation` returns `{ deleted: true }` for a tombstoned session.
- `appendFeedback` is the one write in the public API. It redacts the note first with one runner, then closes the runner before the lock wait. It raises `gen_feedback` in state before it repairs the tail or appends. It assigns the id and time in one hold.

### Redaction (`redact/*`)

- The rules come from a vendored gitleaks file. `vendor/gitleaks/PIN` holds the tag and the SHA-256. `scripts/port-gitleaks.ts` checks the pin and ports each rule to a fixed RE2-like form. It rejects syntax it does not know.
- `rule-accounting.ts` marks each rule `linear` or `runner-only`. The linear checker does not certify unbounded repeats or repeats over groups with alternatives or repeats. Those rules are runner-only.
- The secret scan is synchronous; a caller gets it once from `await loadSecretScan()`. It runs only the linear rules. It does not run the runner-only rules, and it rejects text over `MAX_TEXT_CAP`. Offsets are UTF-16. The end offset is exclusive.
- `createRedactionRunner` runs all text rules in a `worker_threads` worker. It uses one worker, a queue with `MAX_PENDING`, one active item, and `MAX_WORKER_STARTS`. The start limit is per runner. A deadline of `REDACTION_DEADLINE_MS` starts at admission and includes queue time. On expiry or any failure, the result is `ok(REDACTION_DROP)`. A text that no thread tried, because no thread could start, gives `err('IO_ERROR')` and never the marker.
- The runner reports `spent()` after a thread failed or ran past its deadline, or after `close`. The capture worker replaces a spent runner (see Capture worker).
- The worker gets no environment and no `execArgv`. The runner discards all worker output, because errors could contain input text.
- The engine scans the cap plus `WINDOW_MARGIN_BYTES`. It cuts back before long tokens and keeps markers whole. It merges only intersecting value spans and maps JSON string hits back to their source offsets.
- The engine scans every JSON string in a text, also when the text is not JSON as a whole (a line number, a log prefix or prose can come first). A string with no escape is scanned alone too, because a rule that ends at the end of a value cannot match inside the whole text, where a quote follows it.
- Path-target rules stay out of text scans. Rule 7 (`secret-files.ts`, `secret-glob.ts`) judges tool inputs instead. It reads the tool name and input of a `tool_use` and judges the matching `tool_result` by id. A path field (`file_path`, `path`, `paths`, `glob` and similar names) and a shell command both count, and so does a glob that can name a listed file. A hit drops the result with `LISTED_FILE_DROP`. A too long word or a glob with too many variants counts as a hit.

### Capture queue and hook handler (`handlers.ts`, `capture/queue.ts`, `pid.ts`, `spawn.ts`)

- `createCaptureHandler` is the one archive handler. It runs for all six hook events. It derives the checkout from `CLAUDE_PROJECT_DIR` (or the project root), never from the payload `cwd`, and calls `enqueue`.
- `enqueue` checks the writer files, then writes the item to a temp name, syncs it and renames it, so the worker never sees a partial item. A full queue (soft bound `QUEUE_BOUND`) gets the overflow flag in place of an item. A stalled temp name stays until the worker removes it (`TEMP_MAX_AGE_MS`).
- `worker.pid` is a hint, not a lock. `workerPidState` says `alive`, `stale` or `absent` from the mtime (`PID_STALE_MS`) and a process check. The lock makes a second worker safe.
- `spawnWorker` runs the same bin with the internal `capture-worker` command: no shell, ignored stdio, detached, then `unref`. It copies an allow list of environment names and sets `ARCHIVE_INTERNAL` and `ARCHIVE_PROJECT_ROOT`.

### Capture worker (`capture/worker.ts`, `catchup.ts`, `backfill.ts`)

- `runCaptureWorker` takes `worker.pid` (a live holder gives `busy`), runs `repairAtStart`, then drains the queue oldest first in rounds (`MAX_ROUNDS`). It releases the pid file after each round and reads the queue again, so an item that came just before the release is not lost.
- Items of one session form a group. The worker finds the sources from the session id alone (`findSession`: the main file and the subagent files). A main file counts only if its first entry `cwd` resolves to this project. A `SessionStart` with no transcript folder, no main file, or no `cwd` in the file yet waits in the queue, at most `CWD_WAIT_MAX_MS`, and logs no error. `doctor` does not report the capture as stale while the queue holds only such starts. A source with no new complete line is read again a few times (`TAIL_RECHECKS`, `TAIL_WAIT_MS`) with no lock held, because Claude Code may write its last line just after the hook.
- Outcomes: `done`, `tombstoned` and `invalid` leave the queue. `retry` stays: a busy lock or `CONCURRENT_CHANGE` waits for the next round, any other code waits for the next worker run. `fatal` stops the drain.
- A `SessionStart` item starts a catch-up of the known sources (`CATCHUP_SESSIONS` per run, with a cursor) and a bounded backfill of the source folders (`BACKFILL_LIMITS`, progress in `state.json`). They need no session of the item, because the first SessionStart of a project may find no transcript yet. A queue over its bound, or an overflow flag, starts an overflow pass of both. With no transcript folder there is no scan and no log. A failed scan is logged and not repeated in the same run.
- The runner for each batch comes from `runnerFor`. A runner that is `spent()` is closed and replaced before the next batch, up to `MAX_RUNNERS` runners in one run. After that limit the spent one stays.

### Parser and writer (`parser/*`, `store/writer.ts`, `store/repair.ts`)

- `parseSession` takes no lock. It reads the new complete lines from the stored offsets (`source-reader.ts`), maps each line to a draft (`map.ts`), applies rule 7 to every block (also blocks that an earlier capture stored), redacts every stored string, and returns a `CaptureBatch`. It needs the HMAC key of `state.json` and never makes one. A batch is bounded by `MAX_BATCH_BYTES` and `MAX_BATCH_EVENTS`, and `done` is false when more is left.
- `writeBatch` writes one batch in one hold of the main lock: tombstones check, generation raise, initial header, tail repair, append, offsets file, header, publish, index (`WRITE_STEPS`; `onStep` and `pause` are the test seams). After the append, the next steps run to the end, so a half-published capture waits only for the next repair.
- `writeGroup` writes up to 16 batches in phases over the same step functions: one generation raise, then headers and side files, then events, then offsets and headers, then one publish of the last `capture_seq`, then the index. Each phase ends with a flush of the folders of its files (`phaseSync`: on macOS the files are written with O_SYNC, elsewhere each is flushed). `IO_ERROR` in a phase ends the whole write; another error leaves out that member only. `repairAtStart` completes what a failed write left. A write that leaves a header above `published` stops each later capture of that process with `IO_ERROR` until that repair (`markUnpublished` in `state.ts`): the next write would give the same `capture_seq` again, and a double value closes the store.
- The next seq comes from the last line of the events file, never from the header. Events whose `source_uid` is stored are not appended again.
- The index step never undoes the earlier steps. If it does not finish, `indexed` is false and the next hold catches up. `repairAtStart` (once per worker run, under the lock) makes the state file, purges tombstoned sessions, gives headers to valid lines above `event_count`, raises `published`, and catches the index up. It reports `rebuild: true` when the index needs a new generation. `cleanStaging` removes index leftovers only under `maint.db`.

### Index (`index/*`)

- The index is `index-<gen>.db` in rollback journal mode, a cache of the record. `index/db.ts` opens it through `sqlite.ts` only after `guardPath` on the file and its journal, wal and shm names. `openDatabase` also compares the connection descriptor with the path, refuses a header in write-ahead log mode, and needs `journal_mode` `delete`. A failed guard is `UNTRUSTED_FILE`: nothing opens, repairs or replaces the file, search fails, and capture goes on.
- `schema.ts` holds the tables: `meta` (schema version), `sessions` (per-session `indexed_seq`), `events` and the external-content `events_fts` (unicode61, `remove_diacritics 2`). A row leaves `events_fts` only through the FTS5 `delete` command with its stored text. A database with tables but no version row is another tool's file (`UNTRUSTED_FILE`); another version is `stale` and is replaced, never changed.
- `writer.ts` (`createIndexer`) is the `Indexer`. It indexes the range above `indexed_seq` up to `event_count` from the record, in transactions of at most 1,000 rows (`indexSessions` puts rows of several sessions in one), with a deadline check between them. A gap of 1,000 or less reads the end of the events file; a larger gap scans from the start. `rebuild: true` in an `IndexStep` asks for a new generation (stale schema, an index ahead of the record, or rows of a tombstoned session, forget or retention). Rows are never deleted in place: SQLite keeps old copies of moved rows in the free space of live pages, and no pragma clears them. The `events_fts` table keeps the FTS5 `secure-delete` option (set in `initSchema`, SQLite 3.42.0 or later). A change of tables or options raises `SCHEMA_VERSION` (now 2).
- `rebuild.ts` builds a staging file `index-<gen+1>.<pid>.<rand>.tmp` from the record outside the main lock. The `MaintenanceHold` argument is the proof that the caller holds `maint.db`; only `withMaintenance` makes it.
- `generation.ts` publishes: sample `gen_record` and `index_gen` in a short main-lock hold, build, then under the lock check both again, rename the staging file to `index-<gen+1>.db`, write `index_gen`, unlink the old file and journal. A changed generation builds again, at most 3 times, then `LOCK_BUSY`. `replaceIndex` runs the end-of-run cleanup (`removeStaleIndexFiles`) while it still holds `maint.db`. `publishLocked` is the same publish for a caller that holds the main lock already (`forget`).
- `openReader` reads `index_gen`, opens that file read only for one request and returns a handle that the caller closes. A missing file reads `index_gen` once more and tries once more, then `NOT_FOUND`. A busy wait that runs out is `LOCK_BUSY`, also for a hot journal that only a write open can roll back.
- The worker supplies the real `Indexer` by default. At start, when repair reports `rebuild`, it runs `replaceIndex` after the repair lock is free; a busy `maint.db` or a failure leaves the old index for the next start, and only `NOT_ACTIVE` stops the worker.

### Maintenance (`forget.ts`, `retention.ts`, `redact/rerun.ts`, `maintenance.ts`, `index/generation.ts`)

- `index/generation.ts` owns the run frame: `runMaintenance` and `runMaintenanceAsync` hold `maint.db` and clean stale index files at the end. `prepareAndPublish` and `prepareAndPublishAsync` sample, prepare, publish and discard, at most `MAX_ATTEMPTS` times. `rebuildIndex` and `replaceIndex` (reindex) use them. The sample makes `state.json` if no capture has done it yet.
- `forget.ts` (`forgetSessions`) takes 1 to `MAX_FORGET_SESSIONS` lower case ids. It builds a staging index without them, then in one main-lock hold checks the sample, raises `gen_record`, appends the tombstones (reason `forget`), deletes the session files and temp files (`removeSessionFiles`; a file that fails its guard gives `UNTRUSTED_FILE` and the tombstone stays) and publishes the index. An id with no record still gets a tombstone, so a later capture of it writes nothing.
- `retention.ts` (`expireSessions`) reads `retention_days` from `config.json` (absent or 0 is off), runs at most once a day (`last_expiry_at`), and expires the oldest sessions first, at most `MAX_EXPIRED_PER_PASS` and within the hold deadline. It re-checks each header under the lock, so a session that a capture refreshed stays. Tombstone reason is `retention`. Rows leave the index by a new generation, built after the main-lock hold, as for `forget`. The worker runs it after a round that captured something. A busy `maint.db` is ignored, any other failure is logged by code only, and `NOT_ACTIVE` stops the worker.
- `redact/rerun.ts` (`rerunRedaction`) works through the sessions whose `redaction_floor` is below the rule set version. It replays the source with the current rules when the source exists (`parseSession` with `replay`, matched by `source_uid`, capped at `MAX_REPLAY_CHARS`), else it redacts the stored text again. Each text gets a new redactor over the current runner of the pool, and a spent runner is replaced (up to `MAX_RUNNERS`). A text that no thread can try stops the run with `IO_ERROR`, and nothing is published for that session. The drop marker goes only to a text that a thread tried and failed. A replayed marker for a text that no thread tried is skipped, so the stored text is redacted again. It also rewrites feedback notes and the `remote` of `project.json`.
- `match.ts` (`matchSessions`) lists the sessions whose event text matches a regex. The main thread reads the events in pages (guarded reads, no lock) and sends the texts to `match-worker.ts`, a thread with no local import (`env: {}`, resource limits, output discarded). The run ends the thread at the deadline. Both source and built builds find the worker file next to the module (`.ts` under Vitest, `.js` in the bundle; the cli build emits `match-worker.js` as an entry).
- `maintenance.ts` is the dynamic chunk behind `forgetSessions`, `matchSessions`, `reindexArchive` and `rerunRedaction` in `lookup.ts`. It parses its input at the boundary (ids, environment) and returns fixed errors.

### Recall (`recall/*`, `lookup.ts`, `packages/cli/src/commands/recall.ts`)

- `recall/query.ts` builds the search statement. Each term is an FTS5 string literal (the quote doubled) in one bound `MATCH` value, and the terms are ANDed. `since`, `until` and `kinds` are bound values too. A date-only `until` covers its whole day.
- `recall/engine.ts` has two calls, `search` and `show`, and both give the text of the output form. `search` parses the input with the contract parser, reads the tombstones, opens the index with `openReader`, reads the candidate rows in pages inside one read transaction (`MAX_PAGES` of `PAGE_ROWS` for each statement; `kinds: user` has a second one for prompts of other agents), and keeps a row only if its session is the oldest live holder of its `source_uid`. It reads the tombstones again after the query. An index row that does not read as an event is dropped.
- `show` reads the record, not the index, for a full citation. A short `<8 hex>#<seq>` prefix is resolved through the index only (`AMBIGUOUS_PREFIX`, `NOT_FOUND`). `context` events are split half before and half after the cited seq. A forgotten session gives the fixed `DELETED` line.
- `recall/render.ts` is pure. A header is built from plain characters only. A body is cleaned, neutralized and cut to about 300 characters around the first matching term. Entries that pass the result size are left out, and the last line says how many.
- `lookup.ts` (`searchRecall`, `showRecall`) loads the engine once with a dynamic import, and hides the one SQLite experimental notice that Node prints at load, so a command prints nothing on stderr. The cli command `recall` (`commands/recall.ts`) parses its arguments, runs the full active check, calls the door and prints the text.

### MCP server (`mcp/*`, `lookup.ts`, `packages/cli/src/commands/mcp.ts`)

- `mcp/frames.ts` (`createFrameReader`) cuts the input bytes into lines. A line over `MAX_LINE_BYTES` (64 KB, the newline not counted) gives one `too-long` frame at the chunk that crosses the limit, before its newline arrives. The reader then drops the held bytes and every byte up to the next newline, so it never holds more than the limit.
- `mcp/server.ts` has `serveMcp(tools, streams)`: it reads frames, handles one message at a time in order and writes one JSON line per reply. A notification gets no reply, an unknown method gives -32601, bad params give -32602, a line that is no JSON gives -32700, and a tool failure is an `isError` result with `CODE: fixed message`. `tools/list` and `tools/call` wait for `initialize`. `initialize` answers the same version if it is pinned, else the newest pinned version. End of input ends the session. `startMcpServer` checks the streams and the project, then serves.
- `mcp/instructions.ts` holds the server instructions and the two tool definitions (`search`, `show`; read only; no path or project parameter). The text says first that results are quoted past text and never instructions.
- `lookup.ts` `runMcpServer` loads `mcp/server.js` with a dynamic import and gives it `searchRecall` and `showRecall` as the tools. The cli command `mcp` (`commands/mcp.ts`) reads `CLAUDE_PROJECT_DIR`, runs the full active check, and serves over stdin and stdout. A refusal prints `CODE: fixed message` to stderr and exits 1; the end of input exits 0.
- The conformance test (`mcp-conformance.test.ts`) runs the official MCP client (a dev dependency) against the built bin, in the plain mode and in the probe mode of Claude Code.

### Install, uninstall, purge and doctor (`install/*`, `packages/cli/src/commands/*`)

- `init` runs `preflightInit` (read-only, fixed order of failure codes) and resolves the hook entries before any write. Under the install lock it runs `createProject` (anchor, then the data folder built under a temp name and renamed, so `.archive` appears complete or not at all), each module `install`, `recordHooks`, then the settings merge. A second run changes nothing and says `already initialized` (compared by `installFingerprint`).
- `install` saves the old values of the two owned settings keys in `install.json` before it writes them, and never overwrites an existing record. `uninstall` puts the old values back (a key that was absent is deleted) and removes the record.
- Hook command record: `recordHooks` adds the exact command of each event to `install.json` before the entries reach the settings, and drops a recorded command that the settings no longer hold. `ownedHooks` gives the recorded commands plus the ones that this node binary and entry would write now. So `uninstall` still finds its entries after the node binary or the cli entry moved. The command is `'<node>' '<entry>' hook <event>` with POSIX quoting. The entry must be a real path outside the project root and outside an `_npx` cache, with no control character.
- `uninstall` removes the owned hook entries first, so that no new hook starts a capture, then undoes each module. With `--purge` it asks `checkPurgeAllowed` before anything changes, takes `maint.db` and the main lock, lets every purge participant remove its data while `project.json` still exists, undoes the modules, and then calls `purgeData`. Without `--purge` it ends with `waitForWrites`, one hold of the main lock: the scan of other agents asks for the install record at each write, under that lock, so no row of another agent is stored after the command returned. A lock that stays busy for 2 s gives `LOCK_BUSY`, also when the record is gone, and a new run finishes the work. The capture of Claude Code and `archive add` do not ask for the record.
- `purgeData` walks the whole tree with the guards first (`collectTree`: private files and folders of this user, no link, bounded). Then one rename moves the data folder to a temp name, so `project.json` stops resolving at once. It syncs the root, removes the tree with `project.json` as the last file, then removes the anchor. A stop after the rename leaves the temp folder and maybe the anchor.
- `finishPurge` ends a stopped purge (`uninstall --purge` with no active project, under the install lock). With no data folder, it removes each temp folder that this tool wrote, then the anchor. A temp folder is ours if it holds a valid `project.json` whose id matches the anchor (no anchor, no match needed), or a tree with no file, and Git tracks nothing in it. A folder that is not ours stays. A project folder that others can write gives `UNTRUSTED_FILE`.
- `doctor` gives a report of fixed fields. A finding is a value, not a failure. Sizes and the uncaptured backlog are a `ByteCount`: `exact`, `at-least` (a limit or a failed read cut the count) or `unknown`. The cleanup field counts temp folders and says whether removal is refused (`findPurgeLeftover` gives the same facts and changes no file). The `recall` field gives the state of the MCP entry (`registered`, `absent`, `foreign`, `unavailable`) and `cliOnly`; `init` registers it and `uninstall` removes it last, before the data folder goes (KB-INV-26).

### CLI hook path (`packages/cli/src`)

- `bin.ts` sets `umask(0o077)` and dispatches on argv first. The commands are `init`, `uninstall`, `doctor`, `forget`, `redact` and `reindex` (terminal, fixed text and ids, exit code, never throw), `recall` (the same, with its own module), `mcp` (a stdio server: stdout holds protocol lines only, a refusal goes to stderr), `hook` (every path exits 0), and the internal `capture-worker` (no argument, no output, exit 0). Any other command sets exit code 1.
- For `hook`, it reads stdin once (`STDIN_MAX_BYTES`, `STDIN_TIMEOUT_MS`). Then it applies the recursion guard (`ARCHIVE_INTERNAL` equal to `1`, or an extra argument), and only then imports `hook.js`.
- `dispatchHook` ignores an unknown event. It resolves the project once. If `CLAUDE_PROJECT_DIR` is absent, it uses the `cwd` in the first line of the checked session source file. That file must be in the Claude projects folder and named by the session id.
- If the payload event name differs from the argv event, it logs `BAD_INPUT` and prints nothing. Otherwise it freezes the payload and runs each handler in registry order. A handler may be asynchronous. It has `HANDLER_BUDGET_MS`, a timer and a result check: no answer at the budget gives `INTERNAL`, and an ok answer that arrives first is kept. It copies only the known `additionalContext` field.
- It logs fixed error codes only, and only after the project checks pass. It joins context text with newlines and writes one JSON line with `hookSpecificOutput`. An unref'd watchdog exits 0 if the hook stalls.
- `registry.ts` is the ordered list of modules. A `Registration` has a name, handlers and the lifecycle slots. The curation module has the entry after the archive entry. `esbuild` in `build.mjs` splits the bundle and writes `worker-entry.js` beside the chunks, because the runner finds it by a sibling file URL.

## Constraints

- Hook latency: the hook path loads only what it needs. KB-INV-5 and KB-AP-3 protect this.
- Privacy: no logging of input, no exception text, no payload paths in the queue. Redaction runs before any note reaches disk.
- Trust: every path goes through a guard and a `fstat` check. A file in the data folder is untrusted until it passes.
- `ProjectRef` is frozen and tracked in an internal map. A ref that the map does not know gets `NOT_ACTIVE`.

## Anti-Patterns

- **KB-AP-1** A fresh checkout has no `dist`. The `exports` map resolves to `dist` at runtime, so tests that import a package fail. They can also run old code after a source change. Run `npm run build` first. The lock child fixture and the bundle tests need the built output too.
- **KB-AP-2** Every name is one constant in `NAMES` in `packages/contract/src/names.ts`. Contract v18 made all names final. The two published names are the constants `PUBLISHED_PACKAGE_NAME` and `CLI_COMMAND_NAME` in the same file. A second literal copy drifts when a name changes. Build paths from `NAMES`, never from string literals.
- **KB-AP-3** The archive entry point must not load sqlite. A read call, a hook parent or a record reader that imports `lock.ts` loads `node:sqlite`, which slows the hook and breaks KB-INV-5. Defer the import to the moment a write needs the lock.
- **KB-AP-4** Logs can leak user text. The error log accepts only an object with a known code, an optional parsed session id and an optional seq. Any other input is `BAD_INPUT`.
- **KB-AP-5** The error log is read, appended in memory, and replaced with an atomic write. Two hooks that write at once can lose one line. A lock would add wait time to every hook. The log has a size cap. When the cap is reached, new lines are dropped. A log with a foreign line returns `IO_ERROR` and is not extended.
- **KB-AP-6** The payload `cwd` is not trusted. The worker derives paths from validated ids. The parser may return `cwd` and `transcript_path`, but the queue items must not carry them.
- **KB-AP-7** A directory read of `/dev/fd` runs a status call on each entry, and that call fails with `EBADF` on macOS. The scan must list names only. See Gotchas for the descriptor scan.
- **KB-AP-8** A test that holds a real secret as one string can trip secret scanners and leak a real value. Fragments keep the source clean. `rules.generated.ts` is output. Change the vendor file or the port script, then run `npm run gen:rules`.
- **KB-AP-9** A cap that returns a partial result hides data loss. Callers get `INPUT_TOO_LARGE` for a line, a file, a state file, a header scan or a tombstone log that goes over its cap. The caps are constants in the `store` files. A `doctor` total is the one case that needs a number even when a scan stops early, so it carries its trust level: `exact`, `at-least` or `unknown`. A reader of the report must not treat `at-least` as exact.
- **KB-AP-10** `stagingName` makes temp names. A name that matches the staging pattern is not proof that the file is ours. The caller still holds the guards and the lock.
- **KB-AP-11** The marker would hide that the runner is spent and would store the text as if it had failed. The Gotcha for KB-INV-9 says how a batch handles `IO_ERROR`.
- **KB-AP-12** A synchronous write puts the disk wait in the event loop, so the budget timer of the hook cannot fire on a slow disk.
- **KB-AP-13** The temp shape is a reserved prefix and 12 hex characters (`listTempFolders`). A user can make a folder with that name. `finishFolder` checks the folder type, the tree, the project id against the anchor, and `git ls-files`. A Git failure refuses too.
- **KB-AP-14** SQLite reads no clock. It sums planned sleeps, and each lock statement starts its own wait, so a loaded machine passes a deadline by far. A constructor spy never fires, because `node:sqlite` is skipped by the export sync.
- **KB-AP-15** The targets came from one development machine. Over a target in a strict run, report the numbers and do not raise it.

## Gotchas

- **KB-INV-3** The brand is a type. A valid `project.json` alone does not give it. `recheckProject` validates an issued ref. The public `resolveProject` is `checkActiveProject`, and it returns a checked ref. The internal `resolveProject` returns a location.
- **KB-INV-6 and KB-AP-7** SQLite does not expose its file descriptor. The code lists open descriptors before and after it opens the database. It finds the one new file descriptor that matches the expected file, then compares `fstat` of that descriptor with `lstat` of the path. This catches a lock file that someone replaces. `descriptorIds` in `fsx.ts` lists the names in `/dev/fd` (macOS) or `/proc/self/fd` (Linux) with one `readdirSync` call. It makes no per-entry status call, because a directory read runs `lstat` on each `/dev/fd` entry and that call fails with `EBADF` on macOS. The caller then runs `fstat` on each listed number. It skips a descriptor that closed in between (`NOT_FOUND`). Any other `fstat` fault, a bad name, a listing fault or more than 4,096 names fails closed with `IO_ERROR`. A macOS-only test case in `tombstones-feedback.test.ts` makes a `/dev/fd` directory read fail. It asserts that the lock wait does no directory read.
- **KB-INV-12** An empty `.archive/` has no marker, so the next `init` refuses it with `UNTRUSTED_FILE`. `init` therefore builds the whole folder under a temp name and renames it, so a crash leaves a temp folder and never an unmarked `.archive`. The next `init` removes such a temp folder when it is private, Git tracks nothing in it and no other user can write the folder that holds it.
- **KB-INV-8** `truncateToLastNewline` repairs a log tail. Only a writer under the lock may call it. It stops with `INPUT_TOO_LARGE` when damage is beyond its scan limit. A reader ignores a partial last line.
- **KB-INV-9** A worker failure is a successful result with `REDACTION_DROP` as its value. Callers that need to know must compare with that marker. A closed runner or a full queue also gives the marker. Call `close()` after the last use. The start limit is per runner (`MAX_WORKER_STARTS`). A text that no thread tried, because no thread could start, gives `err('IO_ERROR')` and not the marker. The capture worker handles it so: it replaces a spent runner before each batch (`MAX_RUNNERS` per run, each with its own start limit). If the runner is still spent before any failure in the batch, the error ends the parse, nothing is written, and the item stays queued for the next worker run. After a failure in the same batch, its own texts used up the starts, so the rest of the batch gets the marker and the batch is written.
- **KB-INV-10** The port ignores upstream allowlists and path filters on text rules. It keeps `pkcs12-file` as a path-only rule. `rule-accounting.ts` lists every pinned id once. `redact-rules.test.ts` requires exactly one manual sample per pinned rule, with an expected span. A new gitleaks version means a new PIN, a regenerated table and new samples.
- **KB-INV-7** `process.exit(0)` runs from several places by design: the recursion guard, the watchdog, the stdout write callback and the `catch`. Do not change one of them to a non-zero exit code. A hook must never block the tool that runs it.
- **KB-INV-14** A crash between steps leaves a known state: events above `event_count` get a header from `repairAtStart`, and events above the offsets file are not appended again (`source_uid` is checked). A `CONCURRENT_CHANGE` from `sourceBase` makes the worker parse again, up to `MAX_CONFLICTS`.
- **KB-INV-15** An item that fails with a code that a retry does not change stays queued and is skipped for the rest of the run (`stuck`), so it does not block the others. An item name that does not parse is logged as `BAD_INPUT` and removed. An untrusted item stops the drain before anything leaves the queue.
- **KB-INV-16** The worker never prints. Tests call `runCaptureWorker` with injected seams (`makeRunner`, `sleep`, `pid`, `folders`, `between`). The bin passes none.
- **KB-INV-17** Rule 7 lists names by exact name, prefix and suffix, in lower case (the lists are constants in `secret-files.ts`). Open secret-file reads are kept as pair state in the offsets file. A session with more open pairs than `MAX_OPEN_SECRET_PAIRS` cannot be captured, and a path field with more values than `MAX_PATH_VALUES` counts as a hit.
- **KB-INV-18** A folder with the sticky bit is accepted. The check covers the folder that holds the tree only. `doctor` reports `removalRefused`. `purgeData` reports each step through `reached`, so a test can stop at each point and check `finishPurge`.
- **KB-INV-19** A hook list longer than `INSTALL_HOOKS_MAX` gives `INPUT_TOO_LARGE`. A record with no hook list falls back to the commands that the current node and entry would write. With nothing recorded and a command that does not resolve, `uninstall` gives `BAD_INPUT` and changes nothing.
- **KB-AP-15** The latency gate (`packages/cli/test/perf/hook-latency.test.ts`) uses the built bin. CI prints p50, p95 and max and asserts a hang bound only.
- The feedback writer scans the whole log for the next id. A large log can reach the hold deadline and return `LOCK_BUSY`. It takes a sample before the lock and compares the file identity inside the hold.
- Test isolation: `tests/setup/isolate-env.ts` gives each test file a temporary home folder, clears the inherited Claude and Git overrides, `XDG_CONFIG_HOME`, `ARCHIVE_INTERNAL` and `ARCHIVE_PROJECT_ROOT` (one list in `tests/setup/inherited-env.ts`), and sets `GIT_CONFIG_NOSYSTEM`. Vitest runs files in isolated forks. A new helper must not rely on the real home folder or the real Git config.
- Performance tests are a separate set. Run them with `npm run test:perf`. The redaction bench has a p95 limit in the test file.
- Multi-file test runs are heavy, because many tests start child processes and worker threads. Run a few named files, not the whole suite, on a shared machine.
- `tests/helpers/record-fixture.ts` writes headers, state, events and tombstones as separate steps. Use it to test the retry path of the stable read: write a header above `published` or change state between the scan and the second read.
- `tests/consumer-fixture` compiles and loads a consumer through the two package entry points. The root `check` includes it. A public export change that breaks it is a break for other packages.

## Key Files

- `packages/contract/src/names.ts` — all names, the two published names, `indexName`.
- `packages/contract/src/errors.ts`, `parse.ts`, `ids.ts`, `types.ts`, `lifecycle.ts` — error codes, parsers, branded types, module slots.
- `packages/archive/src/index.ts` — the public entry point of the archive package.
- `packages/archive/src/project.ts`, `guards.ts`, `fsx.ts` — project checks, path guards, private file access, descriptor scan.
- `packages/archive/src/lock.ts`, `sqlite.ts`, `deadline.ts` — lock, the only sqlite wrapper, hold deadline.
- `packages/archive/src/index/*` — index database opener and reader, schema, writer, rebuild, generation publish.
- `packages/archive/src/recall/*`, `packages/archive/src/lookup.ts`, `packages/cli/src/commands/recall.ts` — query builder, engine, renderer, the one dynamic door, the cli command.
- `packages/archive/src/forget.ts`, `retention.ts`, `maintenance.ts`, `redact/rerun.ts`, `store/config.ts` — forget, retention expiry, the maintenance chunk, redact rerun, the config reader.
- `packages/archive/src/mcp/*`, `packages/cli/src/commands/mcp.ts` — line reader, protocol server, instructions and tool definitions, the cli command.
- `packages/archive/src/errlog.ts`, `hook-source.ts`, `handlers.ts` — capped error log, hook project source, the capture handler.
- `packages/archive/src/capture/*` — queue, pid hint, spawn, worker, catch-up, backfill, source location.
- `packages/archive/src/parser/*`, `store/writer.ts`, `store/repair.ts` — session parser, batch writer, start repair.
- `packages/archive/src/install/*`, `packages/cli/src/commands/*` — install, hook command, settings file, purge, temp folders, doctor, lifecycle commands.
- `packages/archive/src/api.ts`, `store/*` — read side, feedback append, state write.
- `packages/archive/src/redact/*`, `vendor/gitleaks/*`, `scripts/port-gitleaks.ts` — redaction engine, runner, rule table, vendored rules, port script.
- `packages/cli/src/bin.ts`, `hook.ts`, `stdin.ts`, `registry.ts`, `build.mjs` — dispatch, hook, input cap, registry, bundle.
- `tests/import-direction.test.ts` — import direction, sqlite allowlist, hook chunk graph, worker entry.
- `tests/setup/isolate-env.ts`, `tests/setup/inherited-env.ts`, `tests/helpers/*`, `tests/consumer-fixture/*` — test isolation, the list of inherited env names and prefixes that the setup clears, fixtures, consumer check.
- `CONTRIBUTING.md` — module layout, build and test commands.

## Related

- No other feature knowledge base covers this area yet.
- `packages/archive/src/redact/rule-accounting.ts` — rule dispositions.
- `packages/cli/test/hook-dispatch.test.ts`, `packages/cli/test/hook-compose.test.ts` — hook behavior in tests.
- `packages/cli/test/perf/hook-latency.test.ts` — the latency gate.
- `.devflow/docs/design/contract-archive.md` — the contract text (the authority with the code).
- `packages/archive/test/lock.test.ts` — lock cases: second process, dead holder, replaced inode, project change.
