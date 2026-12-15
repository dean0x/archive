---
feature: archive-foundation
name: Archive foundation (contract, archive read side, redaction, lock, hook dispatcher)
description: "Use when changing project checks, locks, hook dispatch, redaction rules, the archive read API, or contract names. Keywords: archive, ProjectRef, lock, hook, redaction, gitleaks, NAMES, Result."
category: architecture
directories: [packages/contract, packages/archive, packages/cli, tests]
created: 2026-12-14
updated: 2026-12-15
---

# Archive foundation

## Rules

- **KB-INV-1** The contract package does no I/O. It parses unknown input at the boundary and returns a `Result` with a fixed error code and a fixed message.
- **KB-INV-2** Every file and folder name comes from contract `NAMES` and the id parsers. Pass a root-relative path to `guardPath` before any I/O.
- **KB-INV-3** Only the archive project checks give the `ProjectRef` brand. Never build, copy or serialize a `ProjectRef` by hand.
- **KB-INV-4** Each package has one SQLite owner file. In the archive it is `packages/archive/src/sqlite.ts`, and only `lock.ts` imports that wrapper. In curation it is `packages/curation/src/shell/db.ts`. `tests/import-direction.test.ts` enforces the owner list. SQLite never loads on the hook path (KB-INV-5).
- **KB-INV-5** The built hook bundle never loads the lock, sqlite, the archive index or the redaction worker. A test walks the built chunk graph.
- **KB-INV-6** After a holder gets `lock.db` or `maint.db`, it compares `fstat` of its handle with `lstat` of the path. If it cannot find the descriptor, it fails closed.
- **KB-INV-7** Every hook path exits 0 and writes stdout at most once. Each handler runs under a time budget.
- **KB-INV-8** Record readers do not use the lock, sqlite or the index. A reader never repairs a file. Only a writer under the lock repairs a tail.
- **KB-INV-9** Redaction fails closed. A worker failure or a timeout gives the fixed drop marker. The runner never replays that item.
- **KB-INV-10** `rules.generated.ts` must match the output of `npm run gen:rules` byte for byte. `npm run gen:rules:check` proves it.
- **KB-INV-11** Other packages import only the package entry points. Do not rename or remove a public export without agreement from the packages that use it.
- **KB-INV-12** `checkAdoptable` adopts an existing `.archive/` only if it holds this tool's valid `project.json`. An empty folder or the folder of another tool gives `UNTRUSTED_FILE`, and nothing changes. A purge removes the rest of the folder, so it must never reach files that this tool did not write.
- **KB-AP-1** Do not run runtime tests before `npm run build`. The `exports` map resolves to `dist`, so the tests fail or use old code. `npm run check` needs no build.
- **KB-AP-2** Do not write a name as a literal in code. Every name lives in `NAMES` in `packages/contract/src/names.ts`. The two published names are the constants `PUBLISHED_PACKAGE_NAME` and `CLI_COMMAND_NAME` in the same file.
- **KB-AP-3** Do not import `lock.ts` statically in a hook parent or a record reader. It loads sqlite. `store/feedback.ts` uses a dynamic import for this reason.
- **KB-AP-4** Do not log input, exception text or paths. The error log keeps codes, session ids and seqs only.
- **KB-AP-5** Do not add a lock to the error log. It can drop a line under a concurrent update. This is deliberate, because the hook must not take the lock.
- **KB-AP-6** Do not use the payload `cwd` to find the project. Do not copy `cwd` or `transcript_path` into queue items.
- **KB-AP-7** Do not list `/dev/fd` with a directory read, and do not add a per-entry status call to the scan in `fsx.ts`. That call fails with `EBADF` on macOS, and every lock call then gives `IO_ERROR` in place of `LOCK_BUSY`. The scan lists names only.
- **KB-AP-8** Do not hand-edit `rules.generated.ts`. Do not write a test secret as one literal string. Build it from fragments.
- **KB-AP-9** Do not return a partial result when a size cap is hit. Return `INPUT_TOO_LARGE`.
- **KB-AP-10** Do not treat a staging name as permission to remove a file. The name parser returns the name only.

## Overview

This area is the base of the session archive. It has three packages. `contract` holds types, parsers, error codes and names. `archive` holds project checks, guarded file access, the lock, the read side of the stored records, and redaction. `cli` holds the private `bin`, the hook dispatcher and the registry of modules.

The base has no capture handlers and no install commands yet. The archive hook handler list is empty. The lifecycle functions `install`, `uninstall` and `doctor` return `INTERNAL`, so they fail closed. Later work fills these in. The base must stay safe for a hook that runs on every Claude Code event, so most rules here limit what the hook path can load, touch or print.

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
- `scanSecrets` is synchronous. It runs only the linear rules. It does not run the runner-only rules, and it rejects text over `MAX_TEXT_CAP`. Offsets are UTF-16. The end offset is exclusive.
- `createRedactionRunner` runs all text rules in a `worker_threads` worker. It uses one worker, a queue with `MAX_PENDING`, one active item, and `MAX_WORKER_STARTS`. A deadline of `REDACTION_DEADLINE_MS` starts at admission and includes queue time. On expiry or any failure, the result is `ok(REDACTION_DROP)`.
- The worker gets no environment and no `execArgv`. The runner discards all worker output, because errors could contain input text.
- The engine scans the cap plus `WINDOW_MARGIN_BYTES`. It cuts back before long tokens and keeps markers whole. It merges only intersecting value spans and maps JSON string hits back to their source offsets.
- Path-target rules stay out of text scans. File-context redaction is not part of this base.

### CLI hook path (`packages/cli/src`)

- `bin.ts` sets `umask(0o077)` and dispatches on argv first. `hook` is the only command. Any other command sets exit code 1.
- For `hook`, it reads stdin once (`STDIN_MAX_BYTES`, `STDIN_TIMEOUT_MS`). Then it applies the recursion guard (`ARCHIVE_INTERNAL` equal to `1`, or an extra argument), and only then imports `hook.js`.
- `dispatchHook` ignores an unknown event. It resolves the project once. If `CLAUDE_PROJECT_DIR` is absent, it uses the `cwd` in the first line of the checked session source file. That file must be in the Claude projects folder and named by the session id.
- If the payload event name differs from the argv event, it logs `BAD_INPUT` and prints nothing. Otherwise it freezes the payload and runs each handler in registry order. A handler has `HANDLER_BUDGET_MS`, a timer and a result check. It copies only the known `additionalContext` field.
- It logs fixed error codes only, and only after the project checks pass. It joins context text with newlines and writes one JSON line with `hookSpecificOutput`. An unref'd watchdog exits 0 if the hook stalls.
- `registry.ts` is the ordered list of modules. A `Registration` has a name, handlers and the lifecycle slots. The curation module will add one entry after the archive entry. `esbuild` in `build.mjs` splits the bundle and writes `worker-entry.js` beside the chunks, because the runner finds it by a sibling file URL.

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
- **KB-AP-9** A cap that returns a partial result hides data loss. Callers get `INPUT_TOO_LARGE` for a line, a file, a state file, a header scan or a tombstone log that goes over its cap. The caps are constants in the `store` files.
- **KB-AP-10** `stagingName` makes temp names. A name that matches the staging pattern is not proof that the file is ours. The caller still holds the guards and the lock.

## Gotchas

- **KB-INV-3** The brand is a type. A valid `project.json` alone does not give it. `recheckProject` validates an issued ref. The public `resolveProject` is `checkActiveProject`, and it returns a checked ref. The internal `resolveProject` returns a location.
- **KB-INV-6 and KB-AP-7** SQLite does not expose its file descriptor. The code lists open descriptors before and after it opens the database. It finds the one new file descriptor that matches the expected file, then compares `fstat` of that descriptor with `lstat` of the path. This catches a lock file that someone replaces. `descriptorIds` in `fsx.ts` lists the names in `/dev/fd` (macOS) or `/proc/self/fd` (Linux) with one `readdirSync` call. It makes no per-entry status call, because a directory read runs `lstat` on each `/dev/fd` entry and that call fails with `EBADF` on macOS. The caller then runs `fstat` on each listed number. It skips a descriptor that closed in between (`NOT_FOUND`). Any other `fstat` fault, a bad name, a listing fault or more than 4,096 names fails closed with `IO_ERROR`. A macOS-only test case in `tombstones-feedback.test.ts` makes a `/dev/fd` directory read fail. It asserts that the lock wait does no directory read.
- **KB-INV-12** An `init` that creates `.archive/` before it writes `project.json` leaves a folder that the next `init` refuses with `UNTRUSTED_FILE`, because an empty folder has no marker. The `init` code in a later PR must account for a crash between the two steps.
- **KB-INV-8** `truncateToLastNewline` repairs a log tail. Only a writer under the lock may call it. It stops with `INPUT_TOO_LARGE` when damage is beyond its scan limit. A reader ignores a partial last line.
- **KB-INV-9** A worker failure is a successful result with `REDACTION_DROP` as its value. Callers that need to know must compare with that marker. A closed runner or a full queue also gives the marker. Call `close()` after the last use. After the worker start limit, each next item gets the marker.
- **KB-INV-10** The port ignores upstream allowlists and path filters on text rules. It keeps `pkcs12-file` as a path-only rule. `rule-accounting.ts` lists every pinned id once. `redact-rules.test.ts` requires exactly one manual sample per pinned rule, with an expected span. A new gitleaks version means a new PIN, a regenerated table and new samples.
- **KB-INV-7** `process.exit(0)` runs from several places by design: the recursion guard, the watchdog, the stdout write callback and the `catch`. Do not change one of them to a non-zero exit code. A hook must never block the tool that runs it.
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
- `packages/archive/src/errlog.ts`, `hook-source.ts`, `handlers.ts` — capped error log, hook project source, empty handler list.
- `packages/archive/src/api.ts`, `store/*` — read side, feedback append, state write.
- `packages/archive/src/redact/*`, `vendor/gitleaks/*`, `scripts/port-gitleaks.ts` — redaction engine, runner, rule table, vendored rules, port script.
- `packages/cli/src/bin.ts`, `hook.ts`, `stdin.ts`, `registry.ts`, `build.mjs` — dispatch, hook, input cap, registry, bundle.
- `tests/import-direction.test.ts` — import direction, sqlite allowlist, hook chunk graph, worker entry.
- `tests/setup/isolate-env.ts`, `tests/setup/inherited-env.ts`, `tests/helpers/*`, `tests/consumer-fixture/*` — test isolation, the list of inherited env names and prefixes that the setup clears, fixtures, consumer check.
- `README.md` — module layout, build and test commands.

## Related

- No other feature knowledge base covers this area yet.
- `packages/archive/src/redact/rule-accounting.ts` — rule dispositions.
- `packages/cli/test/hook-dispatch.test.ts`, `packages/cli/test/hook-compose.test.ts` — hook behavior in tests.
- `packages/archive/test/lock.test.ts` — lock cases: second process, dead holder, replaced inode, project change.
