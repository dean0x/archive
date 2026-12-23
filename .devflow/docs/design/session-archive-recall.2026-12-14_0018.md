---
type: design-artifact
version: 1
status: APPROVED
issue: pending
title: "Session archive with recall"
slug: session-archive-recall
created: 2026-12-13T23:00:00Z
execution-strategy: SEQUENTIAL_CODE_AGENTS
context-risk: CRITICAL
---


Answers recorded on 2026-12-14 (these do not approve the plan):
- MCP route: local scope through `claude mcp add --scope local`, only after the linked-worktree probe (step 24). CLI recall is always present.
- Publishing: one npm package (the cli) that bundles both modules.
- Package name: the maintainer decides. The name lives in one constant until then.
- Cross-project recall: v1 is one project only. An opt-in comes later.
- Retention: the default is no limit, with a `retention_days` setting.
- AC-1 and AC-5 thresholds: the plan numbers stand; set them again from the PR 2 measurements.
- Node floor: 22.22 (FTS5).
- Design review pass 4 ran on this plan and contract; its results are folded in.


Binding interface: `.devflow/docs/design/contract-archive.md` (contract v17, shared with the curation module). Where this plan and the contract differ, the contract wins.

Short forms: `K/` = `packages/contract/`, `A/` = `packages/archive/`, `C/` = `packages/cli/`. Paths are relative to the repo root.

## Acceptance Criteria

- AC-1 Hook latency: the hook parent has p95 at most 100 ms over 50 warm runs of the bundled entry, for the no-op path and the spawn path. The cold run is reported.
- AC-2 Searchable delay: a turn shows in `readEvents` within 3 s of its Stop, and in recall search within 5 s (no backlog, turn at most 1 MB). This assumes that the source line exists by the time of the tail rechecks (contract 9.1b); a later line comes with the next hook or SessionStart catch-up.
- AC-3 Crash safety: a kill at each write step of contract 5.4 (1, 2, 2a, 3 to 7), then a rerun, gives no duplicate seq, no lost event and no early visibility in the cursor lists (`listSessions`, `listRecentSessions`); a direct `readEvents` may show durable events before `published` moves. Partial lines are repaired. No queued work item is lost by a kill of the worker, a race with its exit, a full queue or a retry after publication. A staging file of a live process is never deleted.
- AC-4 No raw value at rest: a fixture with one sample per rule leaves no raw value anywhere under `.memory/`, in the index files, in `errors.log`, or in hook or CLI output (byte grep).
- AC-5 Scale: a 100 MB session takes at most 120 s with peak RSS at most 300 MB. A capture batch holds the lock at most 2 s, its index step included; a maintenance hold is at most 10 s by its hold deadline, checked between steps (a step in progress finishes first), with at most 3 retries; appendFeedback may return LOCK_BUSY during such a hold and the caller retries. Index transactions hold at most 1,000 rows. Redaction p95 is at most 1 ms per 2 KB event. A 1M-row query takes under 1 s. (Proposed numbers; the maintainer may change them.)
- AC-6 Recall size: each body at most 320 chars, a result at most 12,000 chars (about 3,000 tokens), `limit` at most 8, `context` at most 20.
- AC-7 `init` is idempotent and needs no manual step, the backfill included. Concurrent `init` runs serialize on the install lock, and a change after the preflight gives `CONCURRENT_CHANGE` with done steps valid.
- AC-8 `uninstall` restores the old settings and removes only its own entries. `--purge` calls every purge participant first and stops on its failure.
- AC-9 Each guard error path (`UNTRUSTED_FILE`, `NOT_ACTIVE`, `TRACKED_FILES`, `NOT_IGNORED`, `SETTINGS_UNTRUSTED`, `SETTINGS_UNPARSABLE`, `FTS5_MISSING`, `LOCK_BUSY`, `ROOT_REFUSED`, `CONCURRENT_CHANGE`) returns its code and writes nothing. An untrusted lock.db, state.json or queue folder stops every writer.
- AC-10 `forget` never brings a session back, never lowers `published`, leaves no word of it in any index generation, journal or staging file, and follows the participant order of contract 9.1a.
- AC-11 Redaction fails closed and runs in linear time, with a pathological-input test per rule. Every pinned gitleaks rule is accounted as linear or runner-only.
- AC-12 Recall output envelope and input caps hold for the CLI and MCP, plus MCP conformance on the pinned protocol versions.
- AC-13 The curation read API meets contract 5 (cursor paging, deletions cursor, visibility rule, recent sessions, anchor siblings). Stable reads never skip a session while captures run. The participant types compile for a consumer.
- AC-14 Hooks never block or leak. The worker gets its inputs only from queue items that hold ids only, a fixed argv and an env allow list. It computes source paths from the ids and checks `MEMORY_PROJECT_ROOT` again. Nothing is logged without a trusted project.
- AC-15 Capture coverage: backfill, catch-up, subagents, forks, format drift. Tests never touch the real Claude Code folder.
- AC-16 Retention and `redact --rerun` work as contract 10 and 7.3 say.

## Subtask Breakdown

| Phase | PR | Steps | Domain | Depends on | Serves |
|---|---|---|---|---|---|
| P1 | 1 | 1-2 | workspace, CI, test isolation | none | AC-15 |
| P2 | 1 | 3 | contract package: types, parsers, 19 errors, names, lifecycle types, participant slots | P1 | AC-4, AC-8, AC-10, AC-13, AC-14 |
| P3 | 1 | 4-6 | fs primitives and staging names, git runner, error log, project, guards and writer-file check, anchor siblings, OS lock and hold deadline | P2 | AC-3, AC-4, AC-5, AC-7, AC-9, AC-13 |
| P4 | 1 | 7 | record read side, fixture writer | P3 | AC-13 |
| P5 | 1 | 8 | redaction engine, gitleaks port and accounting, time-bounded runner, scanSecrets (two hand-offs) | P2 | AC-4, AC-5, AC-11 |
| P6 | 1 | 9 | async feedback with full rules and gen_feedback, read API, stable read, consumer fixture | P4, P5 | AC-11, AC-13 |
| P7 | 1 | 10 | cli bin, hook dispatcher, registry with participant slots, bundle with runner entry | P3, P5 | AC-1, AC-14 |
| P8 | 2 | 11 | capture writer, initial header, generations, repair, crash and interleaving harness | P6 | AC-3, AC-5, AC-13 |
| P9 | 2 | 12-13 | source reader with head and tail fingerprints, parser, rule 7 | P8 | AC-3, AC-11, AC-15 |
| P10 | 2 | 14-16 | queue by rename with bound, overflow and outcomes, worker, backfill, catch-up, hook handlers | P7, P9 | AC-2, AC-3, AC-7, AC-14, AC-15 |
| P11 | 2 | 17-19 | settings helper with recheck, install lock, preflight, install, uninstall with purge participants, doctor, capture acceptance | P10 | AC-1, AC-4, AC-5, AC-7, AC-8, AC-9 |
| P12 | 3 | 20-23 | index generations, recall engine, CLI recall, MCP server | P11 | AC-3, AC-6, AC-9, AC-10, AC-12 |
| P13 | 3 | 24-26 | MCP registration, maintenance with generations, forget with participants, retention, rerun, release gate | P12 | AC-2, AC-4, AC-5, AC-7, AC-8, AC-10, AC-16 |

Each phase has at most about 5 files per Code agent hand-off. Phases run in order, because every step shares the contract types.

## Implementation Plan

### PR split (3 PRs)
- **PR 1 "foundation"** (steps 1-10). Contract package with the lifecycle types and the participant slots `ForgetParticipant` and `PurgeParticipant`, fs primitives, guards, OS lock with hold deadlines, record read side, tombstone reads, feedback writer, published-cursor reads, the full gitleaks port, the time-bounded redaction runner, `scanSecrets`, anchor siblings, cli registry (with the participant slots) and dispatcher. It has no capture writer. Read-API tests use a fixture-writer helper. A consumer fixture compiles against the public exports only. Reason: curation can start and merge against a small, stable base with no user-facing effect. The full gitleaks port and the time-bounded runner stay in PR 1 because `appendFeedback` (PR 1) must redact its `note` with the full rule set in the runner (contract 6), and `scanSecrets` needs the linear subset (7.4); both are fail-closed paths that curation depends on. About 3.2k lines are the vendored gitleaks TOML and about 2k lines are generated rules. Review the generator, the linear check, the rule accounting, the runner and the hand-written samples. CI checks that the generated file matches.
- **PR 2 "capture"** (steps 11-19). Capture writer and crash harness, the interleaving harness, source reader, rule 7, work queue (atomic rename, bound, outcomes) and worker, backfill, handlers, settings helper with the pre-rename recheck, install lock, install, uninstall with purge participants, doctor. This is an internal milestone: the cli stays `private` and nothing goes to npm. The maintainer runs it from a local install outside the repo. Reason: the write path and its crash tests get their own review round, apart from the read API and apart from the index.
- **PR 3 "recall"** (steps 20-26). Index generations, recall, MCP, maintenance with record and feedback generations, forget with participants. Reason: this PR holds everything that needs the index. The MCP registration waits on the probe and the maintainer, so it must not hold back capture. Step 26 makes the cli publishable.
- Publishing: one npm package (the cli) that bundles the workspace packages, published only after PR 3 merges. The name lives in one constant (`K/src/names.ts`).
- CI: each PR turns on only the targets it supplies. PR 1 adds check, gen:rules:check, build, test and the redaction bench. PR 2 adds the hook-latency perf test. PR 3 adds no new CI target (query scale is local).

### Steps

1. **Workspace scaffold.**
   - Files: `package.json`, `package-lock.json`, `tsconfig.base.json`, `vitest.config.ts`, `vitest.perf.config.ts`, `.gitignore`, `.github/workflows/ci.yml`.
   - Callers and consumers: all packages, CI, the curation PR (adds only its registration lines).
   - Must: private root, workspaces `packages/*`, engines `>=22.22.0`. Scripts: build, check (tsc), test, test:perf, gen:rules, gen:rules:check. `.gitignore` adds `node_modules` and `dist` and keeps its existing lines. CI pins action SHAs, uses `contents: read`, and runs a matrix of ubuntu and macos x Node 22.22.x and 24. It runs npm ci, check, gen:rules:check, build, test and the perf files of this PR only (redaction bench; step 19 adds hook latency). It has no publish workflow before step 26. The archive module owns the root files (contract 9.1a). If root files already exist, merge into them and never overwrite. typescript, vitest and @types/node pass `devflow:dependency-research` before install.
   - Rung: new dev dependency, after research.
2. **Test isolation and helpers.**
   - Files: `tests/setup/isolate-env.ts`, `tests/setup/isolate-env.test.ts`, `tests/helpers/spawn.ts`, `tests/helpers/git.ts`.
   - Callers and consumers: every test.
   - Must: a temp HOME per file, with a check that `os.homedir()` is it. Unset `CLAUDE_*` (`CLAUDE_CONFIG_DIR` included), `GIT_*`, `XDG_CONFIG_HOME` and `MEMORY_INTERNAL`. Set `GIT_CONFIG_NOSYSTEM=1`. The spawn helper treats EPIPE as benign only on exit 0. `MEMORY_SOURCE_DIR` appears nowhere (contract 9.1b has no override).
   - Rung: reuse (port devflow `tests/setup/isolate-env.ts`, `tests/shell-hooks-helpers.ts:166-229`).
3. **packages/contract.**
   - Files: `K/package.json`, `K/tsconfig.json`, `K/src/{index,result,errors,names,ids,types,parse,lifecycle}.ts`, `K/test/{parse,errors,lifecycle}.test.ts`.
   - Callers and consumers: archive, cli (registry slots, forget and purge composition), curation (implements the participant slots), consumer fixture (step 9).
   - Must: no I/O. Error codes are exactly the 19 of contract 12 (`CONCURRENT_CHANGE` added): a closed union with fixed message text. Hand-written parsers cover project; state (`published`, `index_gen`, `gen_record`, `gen_feedback`, `strings_redaction_floor`, HMAC key, last expiry, `backfill` progress per folder, overflow pass progress); header (`redaction_floor`; `capture_seq` 0 allowed for an initial header); event; src (per file: offset, size, head and tail fingerprints, last recorded seq, open tool pairs); tombstone; FeedbackInput; config; install; queue item `{ v: 1, event, session_id, agent_id, checkout, at }` with ids only (an extra key such as a path or `cwd` is refused; `checkout` is null, `p`, or `l:` plus a name that matches `^[A-Za-z0-9._-]{1,64}$` and is not `.` or `..`); worker.pid; hook payload; MCP params. No lock owner row parser: lock.db holds no data. Parsers never throw and never echo input. `names.ts` holds every working name, also `index-<gen>.db`, `maint.db`, `memory-install.lock`, the non-git `.memory-install.lock` at the root, `queue/.overflow`, `queue/.overflow-claimed` and the `.tmp-` prefix. `ids.ts` holds every id pattern: anchor sibling, subagent file `agent-<agent id>.jsonl`, queue item name `<time>-<rand>.json`, the `checkout` pattern, and the staging name `<base>.<pid>.<rand>.tmp` (no pid parser: no pid decides a deletion). `lifecycle.ts` holds `HookHandler`, the `install`, `uninstall` and `doctor` signatures, and the 9.1a slots exactly as written: `ForgetParticipant { prepare(p, sessionIds): Result<{ token }>; complete(p, token, outcome: { ok: boolean }): Result<void>; match(p, regex, deadlineMs): Result<{ hits: { itemId }[]; complete: boolean }> }` and `PurgeParticipant { purge(p): Result<void> }`.
   - Rung: minimum new code.
4. **fs primitives, git runner, error log.**
   - Files: `A/package.json`, `A/tsconfig.json`, `A/src/{fsx,git,errlog}.ts`, `A/test/{fsx,git,errlog}.test.ts`.
   - Callers and consumers: every archive module, the cli dispatcher (errlog), staging cleanup (11), worker.pid checks (14).
   - Must: as in plan-1 (fsx is the only opener; O_CREAT|O_EXCL|O_NOFOLLOW at 0600, folders 0700; append O_NOFOLLOW then fstat; atomic write; no `resolveLinkedFile`; `truncateToLastNewline`; umask 077; git by execFile argv with fail closed; errlog holds codes, ids and seqs only, is capped, and never holds `err.message`). Added: errlog takes only a branded trusted `ProjectRef` from `checkActiveProject`. With no trusted project it writes nothing (2.4). Its file passes the write guard. Every temp and staging name comes from one helper `stagingName(base)` = `<base>.<pid>.<rand>.tmp` (5.4); the name never decides a deletion. Atomic write uses it. `pidAlive(pid)` (signal 0; EPERM counts as alive) is the one liveness check, used only for worker.pid.
   - Rung: reuse (adapt devflow `src/core/fs-atomic.ts:20-77`, `src/core/ledger-root.ts:12-60`).
5. **Project resolution, guards, anchor siblings.**
   - Files: `A/src/{project,guards,anchor}.ts`, `A/test/{project,guards,anchor}.test.ts`.
   - Callers and consumers: hook dispatcher, worker, install preflight, doctor, MCP server, read API, lock (6), index, curation, install lock (18).
   - Must: contract 2.1, 2.2 and 2.4 exactly. Fast mode checks project.json and the anchor with no git call. Full mode adds `TRACKED_FILES` from `git ls-files -z -- .memory` only (a tracked `settings.local.json` belongs to `checkClaudeDir`) and adds `NOT_IGNORED`. guardPath covers `index-<gen>.db`, its `-journal`, any `-wal` or `-shm` of that name, index staging files, lock.db and its journal, `maint.db` and its journal, state.json, the `queue/` folder, queue items and `.tmp-` items, `.overflow`, `.overflow-claimed`, worker.pid, errors.log, `.gitignore` and the install lock file (9.1). New export `checkWriterFiles(p)`: lock.db, its journal, state.json and `queue/`; a failure gives `UNTRUSTED_FILE` and every writer stops (2.4). A failed index file is still never opened, repaired or replaced. `checkAdoptable(root)` implements the non-git rule: every file of an existing `.memory/` passes guardPath, else `UNTRUSTED_FILE`. `checkCommonDirFile(p, name)` (owner, mode 0600, regular file, not a link) is shared by the anchor, anchor siblings and the install lock. Anchor siblings follow 2.2. Every check fails closed. Owner checks use an injected stat.
   - Rung: minimum new code.
6. **OS lock and hold deadline.**
   - Files: `A/src/sqlite.ts`, `A/src/lock.ts`, `A/src/deadline.ts`, `A/test/{lock,deadline}.test.ts`, `tests/helpers/lock-child.ts`.
   - Callers and consumers: capture writer, appendFeedback, maintenance (main lock and `maint.db`), worker start cleanup (11), install lock (18), doctor (held or free only). The hook parent never loads it.
   - Must: contract 2.5. `withLock(p, waitMs, deadlineMs, fn)` runs `checkWriterFiles` before any open; a failure gives `UNTRUSTED_FILE` with no open. `BEGIN EXCLUSIVE` on `archive/lock.db` in rollback-journal mode. lock.db holds no data: no table, no owner row, no write in the transaction. `busy_timeout` is the wait (2 s capture and feedback; maintenance sets its own). `withFileLock(path, waitMs, fn)` is the same lock on another file, for the install lock. `withMaintLock(p, fn)` takes the second OS lock `archive/maint.db` (after guardPath): `BEGIN EXCLUSIVE` with zero wait, else `LOCK_BUSY`. A maintenance run holds it for its whole run, prepare and publish included. `maint.db` holds no data. Lock identity (2.5): right after it gets lock.db or `maint.db`, the holder checks that `fstat` of its handle equals `lstat` of the path (device and inode) and that project.json still holds the `project_id` that it started with. Else it releases the lock, stops with `NOT_ACTIVE` and writes nothing. The staging cleanup (11, 20, 25) runs only while a process holds `maint.db`, taken with zero wait. Release is COMMIT or ROLLBACK, then close, in `finally`. `Deadline` (capture 2 s, maintenance 10 s) is checked by the holder between steps; a step in progress (one fsync, one index transaction) finishes first. Wait and hold deadline are separate bounds. `lockState()` is a zero-wait probe that returns `held` or `free` only. No stale-lock logic, heartbeat, pid break or mkdir lock. `sqlite.ts` stays the only loader.
   - Rung: standard library.
7. **Record read side and fixture writer.**
   - Files: `A/src/store/{paths,jsonl,state,headers,tombstones}.ts`, `A/test/store-read.test.ts`, `tests/helpers/record-fixture.ts`.
   - Callers and consumers: read API, appendFeedback, capture writer (11), index (20), maintenance (25).
   - Must: paths come only from validated ids. Every open goes through fsx and guardPath read. Reads return complete lines only; a partial last line is ignored on read and repaired only by a writer under the lock. Provide `readPublished`, a header scan and a tombstone read with `n`. The fixture writer writes headers, events, state and tombstones through the same paths module and modes, so the PR 1 read tests need no capture writer. It is never exported from a package. Added: `readState` returns `published`, `index_gen`, `gen_record`, `gen_feedback` and `strings_redaction_floor`. The header scan never returns a header with `capture_seq` 0 (initial header). `paths.ts` derives the index generation path from the integer `index_gen` and staging paths from `stagingName`, never from input. The fixture writer can write initial headers and generations.
   - Rung: minimum new code.
8. **Redaction engine, gitleaks port, runner, scanSecrets.**
   - Files: `A/vendor/gitleaks/{gitleaks.toml,LICENSE,PIN}`, `A/scripts/{port-gitleaks,toml-read}.ts`, `A/src/redact/{rules.generated,rule-accounting,linear-check,rules,engine,scan,runner,worker-entry}.ts`, `A/test/fixtures/rule-samples.ts`, `tests/helpers/pathological.ts`, `A/test/{port-gitleaks,linear-check,redact-rules,engine-cut,scan,redact-pathological,runner}.test.ts`, `A/test/perf/redact-bench.test.ts`, `package.json` (a TOML devDependency only if research passes). Drop `tests/helpers/regex-sample.ts`.
   - Callers and consumers: feedback (9), capture (13, 14), install `remote`, rerun, `forget --match`, curation (`scanSecrets`), the bundle (10).
   - Must: plan-1 rules (pin and verify the tag: the scratch copy says minVersion v8.25.0, latest is v8.30.1; PIN holds tag and sha256; the ruleset id names the tag; the fixed RE2-to-JS token rewrite list; only the secret group is replaced; the allowlist is ignored; keyword prefilter; manual rule 2 scan; window = cap + 16 KB with the 16-char cut-back; no partial value or plain hash). New rules:
     - TOML is read at build time only. Use a vetted reader as a devDependency if it passes `devflow:dependency-research`; it is never in dist. Else use the hand parser of the used subset, which fails on any unknown construct.
     - No general regex compiler. The linear check scans for a fixed list of constructs.
     - `rule-accounting.ts` lists every pinned rule as linear (runs everywhere) or runner-only (runs only in the time-bounded runner on the window; the ids are published). Generation fails on an unaccounted rule, and on a rule the rewrite cannot express.
     - `scanSecrets` is pure and sync and covers rules 1-6 and 8 without the runner-only rules. It gives `INPUT_TOO_LARGE` over 64 KB and returns ruleId, start and end only.
     - Every rule has a hand-written sample with a span written by hand, never computed by the generator or from the regex. Secrets are built from fragments at run time. Every rule has one pathological input.
     - The `worker_threads` runner applies the full rule set (linear and runner-only) with a deadline of about 250 ms per item. On expiry it ends the worker, returns the drop marker for that item and restarts. Any error fails closed. Its API is async.
     - Two Code-agent hand-offs: (a) port, TOML reader, accounting and linear check; (b) engine, scan and runner.
   - Rung: reuse (vendored MIT rules) plus minimum new code.
9. **Feedback and read API.**
   - Files: `A/src/store/feedback.ts`, `A/src/{api,index}.ts`, `A/test/{api-contract,api-stable-read,tombstones-feedback}.test.ts`, `tests/consumer-fixture/{package.json,tsconfig.json,consumer.ts}`, `tests/consumer-fixture.test.ts`.
   - Callers and consumers: curation, cli.
   - Must: contract 5 signatures exactly, with the 5.1 limits. `BAD_INPUT` comes before any path lookup. The record is the only source. `seq <= event_count`. `currentCursor` returns `published`. Stable read per 5.2: read p1, scan, read p2; rescan at most 5 times, then `LOCK_BUSY`; return only `capture_seq <= p1`. A test seam sits between the scan and p2. `listDeletions` follows 5.3. No function throws. `appendFeedback` is async (`Promise<Result<{ id }>>`): parse input; redact the note in the runner with the full rule set, before the lock (a runner failure stores `[DROPPED:redaction-error]`); take the lock with a 2 s wait (`LOCK_BUSY` after it, also during a maintenance hold); cut a partial last line; assign `fb-n` and `ts` under the lock, before the append; raise `gen_feedback` in state.json and append in the same hold, so a crash never leaves a changed file under an old generation; append and fsync. It never touches the queue. `listSessions`, `listRecentSessions` and `currentCursor` never expose a `capture_seq` 0 header. The consumer fixture imports only the package entry points (exports map) and is compiled by tsc in CI.
   - Rung: minimum new code.
10. **CLI, hook dispatcher, registry, bundle.**
    - Files: `C/package.json`, `C/tsconfig.json`, `C/build.mjs`, `C/src/{bin,stdin,hook,registry}.ts`, `A/src/handlers.ts` (empty list), `packages/curation/{package.json,src/index.ts}` (stub, only if absent), `C/test/{hook-dispatch,hook-compose,stdin,name,registry}.test.ts`, `tests/import-direction.test.ts`, `README.md`.
    - Callers and consumers: Claude Code hook entries, the user, the curation package (registers its slots), forget (25) and uninstall (18) composition.
    - Must: plan-1 rules (umask; argv dispatch before any recall, MCP, index or sqlite import; stdin read once with a cap; `MEMORY_INTERNAL` guard; one fast-mode resolution; a budget per handler; unref'd watchdog; exit 0 everywhere; exit codes 0 and 1; esbuild after research, with code splitting; package-name test; import-direction test). Added: handlers are typed by the contract `HookHandler`. The `additionalContext` of archive then curation is joined into one stdout write. With no trusted project, nothing is logged. The hook path loads no lock, sqlite, index or MCP chunk. `C/package.json` is `private: true` until step 26. Curation adds only its registration lines. A registry entry is `{ name, handlers, install, uninstall, doctor, forget?: ForgetParticipant, purge?: PurgeParticipant }`, typed by the contract. Archive registers no participant. The stub curation registers none. The composition lives in the commands (18, 25), not in the registry. `build.mjs` emits the runner worker entry (step 8) as its own file, loaded by an absolute path from the bundle; the hook chunk never loads it.
    - Rung: minimum new code plus reuse.
11. **Capture writer, crash and interleaving harness (PR 2).**
    - Files: `A/src/store/{writer,repair}.ts`, `A/test/{writer,writer-crash}.test.ts`, `tests/helpers/{crash-child,barrier,interleave-child}.ts`.
    - Callers and consumers: worker, maintenance, index (20 fills the step 7 hook), every interleaving test.
    - Must:
      - At worker start, under the main lock, delete leftover temp files of atomic writes in `archive/` (the names that fsx creates for temp and rename), never a queue item or a staging file (those have their own rules).
      - Tombstones are read first. A tombstoned session gets nothing, not even an initial header.
      - A new session gets its initial header (`event_count` 0, `capture_seq` 0, `started_at`, `redaction`, `redaction_floor`) before the first append.
      - A writer raises `gen_record` in state.json and writes its data in one hold of the main lock, so a maintenance sample taken under the lock matches the data on disk.
      - `writeBatch` runs the 5.4 steps in order in one lock hold of at most 1,000 events or 2 s, step 7 included.
      - Steps 2-6 as before: the next seq comes from the last JSONL line; `capture_seq = published + 1` goes into the header, then `published` into state.json. Every write of `published` is `max(old, new)`: it never decreases, also after forget or retention.
      - A status-only change (SessionEnd or resume with no new events) rewrites the header with the same `capture_seq`, leaves `published` alone and raises `gen_record`.
      - The 2 s deadline is checked between steps. At the deadline the writer keeps what is published, stops the index step at a transaction boundary and releases. Step 7 is an injected indexer and a no-op until step 20. It uses transactions of at most 1,000 rows, reads the range from the record, never from the batch, rechecks tombstones, and its failure never undoes steps 1-6.
      - The HMAC key is written once in state.json, under the lock, before the first event. `redaction_floor` is the minimum of the floor and the batch version.
      - `repairAtStart`, under the lock: purge tombstoned sessions; headers for valid lines above `event_count`; `published = max(published, highest capture_seq)`; index catch-up.
      - Staging cleanup at worker start: take `maint.db` with zero wait (6); if it is busy, skip the cleanup. While it is held, delete every staging file `index-*.tmp`, every `index-<gen>.db` that is not the current `index_gen`, and the `-journal` sidecars of all of them (5.4); each passes guardPath first. Never delete a hot journal of the current index. No pid decides a deletion.
      - Visibility (5.4): the cursor lists (`listSessions`, `listRecentSessions`) never show a capture before `published` moves. A direct `readEvents` may show durable events before that; such an event is never lost.
      - Seams (`onStep`, `pause(point)`) are injected options only. They are never read from env, argv or config, and the bin never passes them. The barrier helper makes children wait on files in the test temp folder, with a time-out that fails the test.
    - Rung: minimum new code.
12. **Source reader and parser.**
    - Files: `tests/helpers/transcript.ts`, `A/src/parser/{source-reader,map}.ts`, `A/src/store/sources.ts`, `A/test/{source-reader,parser-map}.test.ts`.
    - Callers and consumers: worker, backfill, catch-up, rerun.
    - Must: plan-1 rules (complete lines only; lines over 8 MB skipped without a full buffer; per-file offsets; the `h:` key is hashed as a stream; mapping per 4.2; unknown entries are counted; superseded and orphaned files are ignored; synthetic fixtures only). Fingerprint rule: `src.json` keeps per file the size, a head fingerprint (HMAC of the first 4 KB) and a tail fingerprint (HMAC of the 4 KB before the offset). A smaller size or any changed fingerprint rescans by `source_uid`. The tail check against the events file after a crash between steps 3 and 4 stays. A same-length middle-line rewrite is a known limit. Added: `src.json` records the last seq it covers. Entries whose `source_uid` is in the events above that seq are skipped even when the fingerprints match. The `h:` key refuses to run without the state key. Subagent names follow `ids.ts`. A negative test pins the accepted limit: a same-length middle-line rewrite with unchanged head and tail fingerprints is not captured again.
    - Rung: minimum new code.
13. **Rule 7 (secret files).**
    - Files: `A/src/redact/secret-files.ts`, `A/test/secret-files.test.ts`.
    - Callers and consumers: worker, rerun.
    - Must: rule 7 exactly as 7.2. Open tool pairs and their hits go into `src.json` at step 4 of the same batch. Entries skipped by the tail check still feed the pair state. Capture redacts through the step 8 runner. Every error fails closed.
    - Rung: minimum new code.
14. **Work queue, capture worker and spawn.**
    - Files: `A/src/capture/{source-root,queue,spawn,worker}.ts`, `C/src/bin.ts` (internal `capture-worker`), `A/test/{source-root,queue,worker,worker-queue,worker-concurrency,spawn,interleave-queue}.test.ts`.
    - Callers and consumers: archive hook handlers (16), SessionStart, catch-up (15).
    - Must:
      - Parent (contract 9.1b): `checkWriterFiles` (lock.db, its journal, state.json, `queue/`) runs before any queue item write, not only at lock entry; a failure gives `UNTRUSTED_FILE` and no write. One readdir counts names. Items are capped at 1 KB, so 5,000 items stay under 5 MB. The bound is soft: concurrent parents may pass it by their number, and the worker treats a queue over the bound as an overflow. Full queue: no item; create `queue/.overflow` exclusively; start a worker. Otherwise write `{ v: 1, event, session_id, agent_id, checkout, at }` to `queue/.tmp-<rand>` (exclusive, 0600, fsync), then rename to `<time>-<rand>.json`. Then read worker.pid: alive stops; else spawn. The parent never takes the lock.
      - The parent derives `checkout` by a walk up from `CLAUDE_PROJECT_DIR` (at most 64 levels) to the first folder with a `.git` entry. It reads only that entry, in one read with a byte cap: a folder gives `p` (the primary checkout); a file `gitdir: <git common dir>/worktrees/<name>` gives `l:<name>` (a linked worktree; the name matches `^[A-Za-z0-9._-]{1,64}$` and is not `.` or `..`); else null.
      - Spawn `(process.execPath, ['--disable-warning=ExperimentalWarning', entry, 'capture-worker'])` with shell false, detached, ignored stdio and cwd outside the project, then unref. The env is exactly PATH, HOME, TMPDIR, LANG, CLAUDE_PROJECT_DIR, CLAUDE_CONFIG_DIR, MEMORY_INTERNAL=1 and `MEMORY_PROJECT_ROOT` (the root the parent resolved). The source root is `$CLAUDE_CONFIG_DIR/projects`, else `$HOME/.claude/projects`.
      - Worker order: resolve the root again, then `checkActiveProject` with all four checks. If it fails, or its root differs from `MEMORY_PROJECT_ROOT`, write nothing and exit. Then `checkWriterFiles` runs before any worker.pid write; a failure gives `UNTRUSTED_FILE` and no write. Only then create worker.pid exclusively and touch it at each batch. A pid file whose pid is dead by `pidAlive`, or that is older than 60 s, counts as not alive, both for the parent and for the worker; the worker removes it once and retries. Then the lock, `repairAtStart`, and drain oldest first in batches (2.5).
      - The worker lists only names that do not start with `.`. It parses each item (v 1, UUID, agent id pattern, `checkout` pattern), then computes the source path from the ids, never from the item: main `<source root>/<encoded folder>/<session_id>.jsonl` among the folders that backfill accepts (15); subagent `agent-<agent_id>.jsonl` in `<session_id>/subagents/`; each a regular file by lstat; the first entry cwd resolves to this project. The worker reads `head` per item from its own `checkout`: `git --git-dir=<git dir> rev-parse --verify -q HEAD` by argv with `GIT_*` removed from the env, where `<git dir>` is `<git common dir>` for `p` and `<git common dir>/worktrees/<name>` for `l:<name>` (an absent folder gives null); a null `checkout` gives null. Git files are not held to the 0600 rule; the worker reads them only through git.
      - Before each batch, the worker reads the item and the offsets again. Outcomes `done`, `tombstoned`, `invalid` (code logged). If an item finds no new complete line in its source, the worker checks the source tail again, at most 3 times, 250 ms apart, before the outcome `done`. It releases the main lock while it waits. An item is removed only under the lock, after its outcome is durable. A retry after publication is safe by the tail check.
      - Under the lock, the worker removes `.tmp-` items older than 1 hour. On `.overflow`, an existing `.overflow-claimed` or a queue over the bound, it runs the overflow pass (15).
      - After release: delete worker.pid, recheck the queue, at most 20 rounds. A resume reopens `status`. SessionEnd sets `ended_at`.
    - Rung: minimum new code.
15. **Backfill and catch-up.**
    - Files: `A/src/capture/{backfill,catchup}.ts`, `A/test/{backfill,catchup}.test.ts`.
    - Callers and consumers: the worker (SessionStart items, `.overflow`), step 14 path computation (accepted source folders).
    - Must: contract 9.1b. The parent only enqueues; the scan runs in the worker. The folder set is the source folder of the session, the sibling source folders whose name starts with the encoded root, and the encoded folder of every checkout that `git worktree list --porcelain` reports (git projects; by argv with `GIT_*` removed from the env). Files go oldest first, bounded per run. Progress is kept per folder in state.json `backfill`. Tombstoned ids are skipped. Offsets of gone sources are dropped. Catch-up starts a worker when the queue is not empty. Added: one exported `acceptedSourceFolders(p)` is used by backfill and by step 14. Catch-up compares size, mtime and both fingerprints. Overflow pass: the worker claims the flag by a rename of `.overflow` to `.overflow-claimed`; if `.overflow-claimed` exists already, it continues that pass. A new `.overflow` that appears during the pass stays for the next pass. The pass covers every known source and also runs the whole backfill scan for sessions with no record, because an item dropped by a full queue may be the only trace of a new session. It uses the same folder set, runs in bounded runs with durable progress per folder in state.json, and removes `.overflow-claimed` only after the last page of every folder.
    - Rung: minimum new code.
16. **Archive hook handlers.**
    - Files: `A/src/handlers.ts`, `A/test/{handlers,e2e-capture}.test.ts`.
    - Callers and consumers: cli dispatcher.
    - Must: the six events of 9.1b. The parent does the fast check, the payload parse, the session and agent id checks, one queue item through step 14 (ids only: no path, no cwd, no text), and the pid hint. SubagentStop takes `agent_id` from the payload and checks it against the `ids.ts` rule. An untrusted queue folder gives a code (logged only under a trusted project) and no spawn. No archived text goes into any output.
    - Rung: minimum new code.
17. **Settings helper and hook command.**
    - Files: `A/src/install/{settings-file,hook-command}.ts`, `A/test/{settings-file,hook-command}.test.ts`.
    - Callers and consumers: install, uninstall, doctor, cli.
    - Must: contract 9.2 exactly; `checkClaudeDir` first; parse first; empty file is `{}`; BOM removed; temp and rename through fsx; reparse after the write; exact-string ownership; per-hook removal ported from devflow `src/targets/claude-code/hooks.ts:90-146` with an equality predicate; the cli entry is a realpath outside the root and not under an npx cache; `timeout` 5 s per event; SessionEnd stays inside its 1.5 s shared budget because the parent only writes one queue item and spawns a worker when none is alive (step 14). Added: just before the rename, check again the lstat identity (dev, ino), the bytes from parse time and `checkClaudeDir`. Any difference gives `CONCURRENT_CHANGE` and no change. A test seam (injected only) sits between parse and rename.
    - Rung: reuse plus minimum new code.
18. **install, uninstall, doctor, FTS5 probe, CLI commands.**
    - Files: `A/src/install/{fts5,preflight,install,uninstall,doctor,install-lock}.ts`, `A/test/{install,preflight,doctor,fts5,install-lock}.test.ts`, `C/src/commands/{init,uninstall,doctor}.ts`, `C/test/{init-e2e,init-concurrency,uninstall-purge}.test.ts`.
    - Callers and consumers: the user, curation `install`, `uninstall` and `purge`.
    - Must:
      - `init` and `uninstall` hold the install lock: `withFileLock` on `<git common dir>/memory-install.lock` (checked by `checkCommonDirFile`) for git, or `<root>/.memory-install.lock` for non-git (guardPath file rules: regular file, owner, 0600, `O_NOFOLLOW`; its folder is the root, checked by 2.1). Both paths depend only on the project, not on the env of the caller, and both are outside the folder that `--purge` deletes, so a waiter and a new `init` always lock the same file. `--purge` keeps the lock file. The lock file is created after the read-only preflight and before the first write, and it passes guardPath; 2 s wait, then `LOCK_BUSY`.
      - Preflight checks the root, FTS5, local settings and selected store (contract 9.1). It checks whether Git ignores local settings. If necessary, it adds an exclude rule and checks again before store or settings writes.
      - `archive.install` makes the selected store and writes `install.json` before the first settings change. New stores in Git projects use `archive-store/` in the Git common folder. Existing anchored `.archive/` stores and folders without Git retain their location.
      - `curation.install` runs before `init` replaces the owned hook entries in one settings write. `init` keeps Claude Code memory settings as they are.
      - Each write step checks its target again at write time (guardPath, tracked state, settings bytes). A change since the preflight gives `CONCURRENT_CHANGE`, and the steps already done stay valid for a retry.
      - A retry completes any missing work. Keep any memory values that an older install saved.
      - Do not edit a tracked `.gitignore`.
      - Uninstall and `--purge` as in plan-1.
      - `uninstall --purge` (contract 7.5, v17) first takes the install lock, then `maint.db` (zero wait, else `LOCK_BUSY`), then the main lock (2 s wait, else `LOCK_BUSY`), and keeps all three to the end. Under them, in this order: it calls `purge` of every registered `PurgeParticipant` while `project.json` still exists; a failure stops the purge with its code and nothing of `.memory/` is deleted. Then it deletes `project.json`, so a holder that waited stops by the lock identity check (6). Then guarded removal of the rest, as before.
      - A failed participant step gives a non-zero exit with its code. The `complete` failure rule and the forget retry rule are in step 25.
      - Doctor reports every 9.3 item, the `UNTRUSTED_FILE` files (an untrusted lock.db, state.json or `queue/` included), the current `index-<gen>.db` name when it names an index file to remove, the lock as `held` or `free` only, the non-git install lock file `<root>/.memory-install.lock`, the queue backlog, a present `.overflow`, a stale capture, uncaptured bytes, sizes, near matches and an unresolvable hook command.
      - `remote` is stripped, then redacted.
    - Rung: minimum new code.
19. **Capture acceptance harness.**
    - Files: `C/test/perf/hook-latency.test.ts`, `A/test/perf/large-session.test.ts`, `A/test/leak-grep.test.ts`, `.github/workflows/ci.yml` (adds the hook-latency target), `README.md` (local install until the first publish, privacy note).
    - Callers and consumers: CI, checks on a development machine.
    - Must: perf tests run only under `vitest.perf.config.ts`. Run the heavy perf tests one at a time. The cli stays private.
    - Rung: minimum new code.
20. **Index generations (PR 3).**
    - Files: `A/src/index/{db,schema,writer,rebuild,generation}.ts`, `A/test/{index,index-rebuild,index-generation}.test.ts`; edits to `A/src/store/{writer,repair}.ts`.
    - Callers and consumers: recall engine, capture step 7, repair, maintenance, doctor, leak-grep tests.
    - Must:
      - The index is `index-<gen>.db` with `journal_mode=DELETE` (no -wal or -shm). `state.json` `index_gen` names it. Open through `sqlite.ts` after guardPath on the file, its journal and any -wal or -shm name. A failure means no open, repair or replace: search gives `UNTRUSTED_FILE`, capture goes on and doctor names the file.
      - A meta table with the schema version; external content; unicode61 with `remove_diacritics 2`; a per-session `indexed_seq`. Step 7 indexes the contiguous visible range above the watermark, read from the record, after a tombstone recheck, in transactions of at most 1,000 rows, with a deadline check between them. Deletes use FTS5 `delete`. Only the worker writes rows.
      - A replacement is built from the record in a private staging file `index-<gen>.<pid>.<rand>.tmp`, outside the main lock where maintenance allows. Only a maintenance run that holds `maint.db` creates staging files. Publish it under the lock: rename the staging file to `index-<gen+1>.db`, write `index_gen` in state.json, then unlink the old file and its journal. No other replacement order exists.
      - At start, a forget-tombstoned row triggers a rebuild. Cleanup of staging files `index-*.tmp`, of every `index-<gen>.db` that is not the current `index_gen`, and of the `-journal` sidecars of all of them (each passes guardPath first) runs only when `maint.db` is taken with zero wait: at worker start (11) and at the end of every maintenance run (25). So a kill after the `index_gen` write and before the unlink leaves an old generation that the next cleanup deletes. Never delete a hot journal of the current index: SQLite rolls it back at the next open. No pid decides a deletion.
      - Reader `openReader(p)`: read `index_gen`, open that file read only for one request, close it. If the file is gone, read `index_gen` once more and retry once. A bounded `busy_timeout` that runs out gives `LOCK_BUSY`. No statement lives across requests.
    - Rung: standard library.
21. **Recall engine and renderer.**
    - Files: `A/src/recall/{query,engine,render}.ts`, `A/test/{query,engine,render}.test.ts`.
    - Callers and consumers: CLI recall, MCP server.
    - Must: plan-1 rules. Added: hits of a session in `tombstones.jsonl` are dropped before rendering, read from the record per query. An untrusted index gives `UNTRUSTED_FILE`. Every query goes through `openReader` (20). Tombstoned hits are dropped per query from the record, so a reader on the old generation never shows a forgotten session.
    - Rung: minimum new code.
22. **CLI recall commands.**
    - Files: `C/src/commands/recall.ts`, `C/test/recall-cli.test.ts`.
    - Callers and consumers: the model through Bash, the user.
    - Must: full active check; the shared renderer; no warning on stderr.
    - Rung: reuse.
23. **MCP server.**
    - Files: `A/src/mcp/{server,instructions}.ts`, `C/src/commands/mcp.ts`, `A/test/{mcp-server,mcp-frames,mcp-conformance}.test.ts`, `package.json` (dev SDK).
    - Callers and consumers: Claude Code sessions and subagents.
    - Must: plan-1 rules. Added:
      - The supported protocol versions are pinned in one constant; check the current list when this step starts. An unsupported request gets the newest pinned version.
      - Notifications get no reply. An unknown method or bad params gives a JSON-RPC error. A tool failure gives `isError`.
      - Chunks are reassembled. A fragmented line over 64 KB is refused once, without a full buffer. EOF exits 0.
      - Full active check at start.
    - Rung: minimum new code.
24. **MCP registration behind the probe.**
    - Files: `A/src/install/mcp-register.ts`, `A/test/mcp-register.test.ts`, `tests/helpers/fake-claude.ts`; edits to `install.ts`, `uninstall.ts`, `doctor.ts`. No contract edit (v10 settles 9.6).
    - Callers and consumers: init, uninstall, doctor.
    - Must:
      - Run probe TP-68 and get the maintainer's confirmation first.
      - One route only: `claude mcp add --scope local <name> -- <node> <entry> mcp` by argv, plus get and remove. cwd at the root is allowed.
      - Never edit `~/.claude.json`. No `.mcp.json` write and no `enabledMcpjsonServers`.
      - An entry belongs to the archive if the archive entry path and arguments match and it sets no environment variables. `init` updates an owned entry if its Node path changed. `init` and `uninstall` keep a foreign entry. `doctor` reports it.
      - A missing `claude`, a failed probe or a failed add still lets init succeed, recall stays CLI only, and doctor reports it.
    - Rung: minimum new code.
25. **forget, retention, redact --rerun, reindex.**
    - Files: `A/src/{forget,retention,maintenance}.ts`, `A/src/redact/rerun.ts`, `A/src/store/tombstones.ts` (append), `A/test/{forget,retention,rerun,maintenance,interleave-maintenance}.test.ts`, `C/src/commands/{forget,redact,reindex}.ts`, `C/test/forget-compose.test.ts`; edit to the worker (retention after capture). Two hand-offs: maintenance and archive ops; then the cli composition.
    - Callers and consumers: the user, the worker, the curation `ForgetParticipant`.
    - Must:
      - Maintenance per 2.5 and 5.4: each run takes `maint.db` with zero wait (else `LOCK_BUSY`) and holds it for its whole run (6). Sample `gen_record` and `gen_feedback` in a short main-lock hold. Prepare outside the main lock from the data read after the sample. Under the main lock, check the sampled generations again and publish only if they are unchanged; else prepare again, at most 3 times, then `LOCK_BUSY`. Each maintenance write raises its generation and writes its data in one hold of the main lock. The 10 s hold deadline is checked between steps. Maintenance never drains the queue.
      - End of every maintenance run, while it still holds `maint.db`: delete every staging file `index-*.tmp`, every `index-<gen>.db` that is not the current `index_gen`, and the `-journal` sidecars of all of them (20); each passes guardPath first. Never delete a hot journal of the current index. No pid decides a deletion.
      - forget: prepare a staging index from the record without the target sessions. Under the lock: tombstone append (cut partial line, fsync), delete the files, publish the generation (20). Delete order per 7.5. `published` is never touched. forget returns success only after the end-of-run cleanup. A forget of a session that already has a tombstone skips only the tombstone append: it runs delete steps 2 to 4 of 7.5 and the cleanup again, and returns success only after all of them. So a retry after a crash at any step finishes the delete. Release the main lock before any recovery rebuild.
      - Retention: `secure_delete` row delete in the current generation, at most 1,000 rows per transaction, then `optimize`.
      - Rerun per 7.3: rewrite each session under the lock with seqs kept (from the source when it exists); index by a new generation; then set `redaction` and raise `redaction_floor` last. It resumes by `redaction_floor`. Then `feedback.jsonl` (publish only if `gen_feedback` did not change) and the `remote` of project.json (`project_id` kept). Raise `strings_redaction_floor` last.
      - reindex builds a new generation and keeps the cursor.
      - cli `forget`: `prepare` of every participant; a failure stops, and no archive forget runs. Then the archive forget. Then `complete` of every prepared participant with `{ ok }`; a failed archive forget gives `ok: false`. If a `complete` fails after the archive forget succeeds, the cli reports the code and exits non-zero. A retry of forget runs the archive forget again (delete steps 2 to 4 and the cleanup; success only after all of them), and the participants run again.
      - `forget --match`: the archive match in the runner, and each participant `match` with the same deadline. `complete: false` is reported as not clean. Output is session ids and item ids only. The CLI shows the source notice.
    - Rung: minimum new code.
26. **Recall wiring, acceptance and release gate.**
    - Files: `A/src/handlers.ts` (fixed SessionStart line), `A/test/{e2e-recall,leak-grep-index}.test.ts`, `A/test/perf/query-scale.test.ts`, `C/package.json` (drop `private`), `README.md`.
    - Callers and consumers: every new session, npm.
    - Must: the line holds no archived text. The first npm publish happens after this PR merges, not inside it.
    - Rung: minimum new code.

Size forecast: files 185-225, added 33000-46000, removed 20-250, commits 46-62

## Patterns to Follow

Paths that start with `devflow/` are in the devflow repo (`github.com/dean0x/devflow`).

- Atomic write with an exclusive temp file: `devflow/src/core/fs-atomic.ts:20-77` (do not port `resolveLinkedFile`, `fs-atomic.ts:88-109`).
- Hook entry ownership and removal: `devflow/src/targets/claude-code/hooks.ts:90-146` (replace the ends-with test by exact equality).
- Bounded stdin read: `devflow/src/assets/scripts/hooks/json-helper.cjs:125-175`, pinned by `devflow/tests/decisions/json-helper-stdin.test.ts:56`.
- Release in `finally` and a Result: `devflow/src/assets/scripts/hooks/lib/curation-store.cjs:744` (result shape and `finally` only; the lock is the SQLite lock of step 6).
- Git common dir by argv with a time limit: `devflow/src/core/ledger-root.ts:12-60` (drop the devflow fallbacks).
- Test isolation: `devflow/tests/setup/isolate-env.ts`; hook spawn helper `devflow/tests/shell-hooks-helpers.ts:166-229`.
- Drain stdin before any early exit: `devflow/src/assets/scripts/hooks/session-start-context:70`.
- Single bin, `files: [dist]`: `devflow/package.json:5`.

## Known limits and deferrals

| Limit | Reason |
|---|---|
| A session that crashes in a project nobody opens within `cleanupPeriodDays` loses its last turns. | Catch-up runs only at a SessionStart, and no hook fires after a SIGKILL. |
| A synchronous busy loop in a handler escapes the unref'd watchdog. | The timer cannot fire while the loop runs; the Claude Code hook `timeout` is the backstop. |
| Each recall call may ask for permission outside auto mode. | The design adds no allow rules. |
| `tool-results/` spill files are not captured. | No accepted gap asks for it; the main transcript holds the capped result. |
| Stop entries are not `async`. | A lost spawn at teardown in `-p` mode is the cost of async. |
| gitleaks allowlists are ignored. | Over-redaction is the fail-safe side. |
| A managed session is not stored if the archive missed its start or a crash left an incomplete start record. | Managed capture requires a complete mark for the current consent. |
| The author of a scheduled prompt was not checked. | The source author rules are in contract 9.7. |
| The hook uses one Node path. If that path moves, capture stops until you run `init` again. | `doctor` reports the problem. |
| `listSessions` reads every header on each call. | It is fine at v1 scale; a header index can come later. |
| The source transcript, filesystem snapshots and backups keep removed text. | Out of scope per contract 7.5. |
| A copied non-git project folder passes the guards. | No trust anchor is possible outside git (contract 2.2). |
| No cross-project recall and no substring (trigram) search in v1. | Contract 8; trigram costs 2.4x disk and 7.5x insert time. |
| No style linter; lint is tsc plus the import-direction test. | A new linter is a dependency with no stated need. |
| `show` context is seq neighbours, not agent and time. | Suggestion only. |
| A cli entry inside the project root is refused, so the module cannot run from source on its own repo. | Contract 9.2 refuses repo-controlled hook code. |
| Thresholds of AC-1 and AC-5 are proposals. | No CI baseline exists yet. |
| If the probe shows that the local scope misses linked worktrees, recall there is CLI only. | Contract 9.6 allows no other route. |
| Runner-only gitleaks rules are not in scanSecrets. | scanSecrets is synchronous (contract 7.4); curation input was already redacted by the full set. |
| An untrusted index blocks search until the user removes the file. | Contract 2.4 refuses to rebuild or replace it; doctor names the file. |
| A source entry with no uuid that moves to another line after a rewrite is stored again. | The h: key includes the line number (contract 4.2). |
| Items left after 20 worker rounds wait for the next hook or SessionStart. | Contract 9.1b bounds the worker. |
| Until PR 3 merges, capture runs only from a local install. | The first npm publish follows PR 3 (H12). |
| A worker pid that the OS reuses within 60 s of a crash delays capture until the file is 60 s old. | worker.pid is a hint (9.1b); the age rule bounds the delay. |
| A rewrite of a middle line with the same length is not detected when the size and the head and tail fingerprints are unchanged. | Claude Code appends to transcripts (contract 5.4). |
| appendFeedback may return LOCK_BUSY for up to about 10 s during maintenance. | Contract 2.5 maintenance hold; curation retries. |
| If one of several forget participants fails prepare, the participants already prepared keep their block until a retry. | Contract 9.1a defines no rollback; only curation registers in v1. |
| A `SessionEnd` dropped by a full queue keeps `status: "open"` and `ended_at` null until a later `SessionEnd`. | A scan cannot rebuild a hook event (contract 9.1b). |
| The queue bound is soft: concurrent parents can pass it by their number. | The hook parent holds no lock (contract 9.1b); the worker treats a queue over the bound as an overflow. |
| A source line written after the tail rechecks waits for the next hook or SessionStart catch-up. | The hook gives no later signal (contract 9.1b). |

## PR Description Guidance

### Problem Being Solved
Claude Code deletes session transcripts after `cleanupPeriodDays`, and no tool lets the model search past sessions of a project; this module copies each session out with secrets removed and gives the model a cited recall tool.

### Key Changes to Highlight
- One `init` per project folder sets up capture; no other user step.
- Every session of the project is copied out, with secrets removed, before Claude Code deletes it.
- The model can search past sessions and get short snippets cited by session, date and commit.
- Retention, `forget` and re-redaction give the user control over stored history.
- A stable read API for the curation module.

### Breaking Changes
None expected (new repo).

### Known Limits
- A crashed session in a project that nobody opens within the cleanup period loses its last turns.
- Recall covers one project at a time.
- Each recall call may ask for permission outside auto mode.
- Removed text stays in the source transcript until Claude Code deletes it.

### Related Issues
Closes {ISSUE_REF}

## Test Plan

- [ ] TP-1 (AC-1) No-op hook path with MEMORY_INTERNAL set and an inactive project has p95 at most 100 ms over 50 warm runs, cold run reported — method:ci [files: packages/cli/test/perf/hook-latency.test.ts]
- [ ] TP-2 (AC-1) Stop event spawn path on an active project has p95 at most 100 ms over 50 warm runs — method:ci [files: packages/cli/test/perf/hook-latency.test.ts]
- [ ] TP-3 (AC-1) Same two paths on a development machine with Node 22.22 meet p95 at most 100 ms — method:local [files: packages/cli/test/perf/hook-latency.test.ts]
- [ ] TP-4 (AC-2) A synthetic turn is visible through readEvents at most 3 s after its Stop hook returns — method:ci [files: packages/archive/test/e2e-capture.test.ts]
- [ ] TP-5 (AC-2) A synthetic turn is a recall search hit at most 5 s after its Stop hook returns — method:ci [files: packages/archive/test/e2e-recall.test.ts]
- [ ] TP-6 (AC-2) In a live Claude Code session on a development machine a finished turn is found by recall search within 5 s — method:manual
- [ ] TP-7 (AC-3) SIGKILL at each capture write step then rerun gives unique seqs, no lost event and no session in listSessions or listRecentSessions before its capture_seq is published — method:ci [files: packages/archive/test/writer-crash.test.ts, tests/helpers/crash-child.ts]
- [ ] TP-8 (AC-3) Events, feedback and tombstones files without a final newline are cut to the last newline before the next append — method:ci [files: packages/archive/test/writer.test.ts, packages/archive/test/tombstones-feedback.test.ts]
- [ ] TP-9 (AC-3) Worker start repair purges tombstoned sessions, heads valid lines above event_count, sets published to max(published, highest capture_seq), catches the index up and cleans staging if maint.db is free — method:ci [files: packages/archive/test/writer.test.ts, packages/archive/test/index.test.ts]
- [ ] TP-10 (AC-3) Concurrent Stop and SessionEnd workers on one session store each event once — method:ci [files: packages/archive/test/worker-concurrency.test.ts]
- [ ] TP-11 (AC-3) Child processes contending for the lock never have two holders in the critical section — method:ci [files: packages/archive/test/lock.test.ts, tests/helpers/lock-child.ts]
- [ ] TP-12 (AC-4) Fixture with one sample per rule leaves zero raw values in every record, state, offsets, queue, log and temp file under .memory — method:ci [files: packages/archive/test/leak-grep.test.ts, packages/archive/test/fixtures/rule-samples.ts]
- [ ] TP-13 (AC-4) Same fixture leaves zero raw values in every index generation file, its journal and any staging file after capture and after reindex — method:ci [files: packages/archive/test/leak-grep-index.test.ts]
- [ ] TP-14 (AC-4) Hook stdout and stderr and recall CLI output hold no raw value and the hook output holds no archived text — method:ci [files: packages/cli/test/hook-dispatch.test.ts, packages/cli/test/recall-cli.test.ts]
- [ ] TP-15 (AC-4) Result messages and errors.log lines hold only codes, fixed text, session ids and seqs, even for a JSON parse failure on hostile input — method:ci [files: packages/contract/test/errors.test.ts, packages/archive/test/errlog.test.ts]
- [ ] TP-16 (AC-5) First capture of a 100 MB synthetic session finishes within 120 s with worker peak RSS at most 300 MB — method:local [files: packages/archive/test/perf/large-session.test.ts]
- [ ] TP-17 (AC-5) During a multi-batch backfill each batch holds the lock at most 2 s and appendFeedback gets it within 2 s — method:ci [files: packages/archive/test/worker-concurrency.test.ts]
- [ ] TP-18 (AC-5) A source line over 8 MB gives no event, increments oversize_entries and is skipped without a full buffer — method:ci [files: packages/archive/test/source-reader.test.ts]
- [ ] TP-19 (AC-5) Redaction with the keyword prefilter takes at most 1 ms p95 per 2 KB event — method:ci [files: packages/archive/test/perf/redact-bench.test.ts]
- [ ] TP-20 (AC-5) A common-term query on a 1M-row index with limit 8 returns in under 1 s — method:local [files: packages/archive/test/perf/query-scale.test.ts]
- [ ] TP-21 (AC-6) A search with 8 long hits stays at most 12000 chars and each body at most 320 chars — method:ci [files: packages/archive/test/render.test.ts]
- [ ] TP-22 (AC-6) Limit above 8, query over 512 chars or 16 terms, and show context above 20 are refused with LIMIT_TOO_LARGE or BAD_INPUT — method:ci [files: packages/archive/test/engine.test.ts]
- [ ] TP-23 (AC-6) The MCP search tool result equals the shared renderer output and keeps the same caps — method:ci [files: packages/archive/test/mcp-server.test.ts]
- [ ] TP-24 (AC-7) init on a fresh git repo writes project.json, anchor, gitignore, hook entries, settings keys, install record and registration with no prompt — method:ci [files: packages/cli/test/init-e2e.test.ts]
- [ ] TP-25 (AC-7) A second init changes no byte and reports already initialized — method:ci [files: packages/cli/test/init-e2e.test.ts]
- [ ] TP-26 (AC-7) The first SessionStart after init backfills earlier sessions of the project with no user action — method:ci [files: packages/archive/test/backfill.test.ts]
- [ ] TP-27 (AC-7) Hook command is the canonical single-quoted form with a timeout and refuses an npx cache entry, an entry inside the root and control characters — method:ci [files: packages/archive/test/hook-command.test.ts]
- [ ] TP-28 (AC-9) init refuses the home folder and the filesystem root with ROOT_REFUSED and a bare repo with NOT_A_PROJECT — method:ci [files: packages/archive/test/project.test.ts, packages/archive/test/install.test.ts]
- [ ] TP-29 (AC-7) On a development machine a global install then init in a project captures the next session with no other step — method:manual
- [ ] TP-30 (AC-8) uninstall restores old values of both memory keys, removes keys that were absent and keeps foreign keys and hooks unchanged — method:ci [files: packages/archive/test/install.test.ts]
- [ ] TP-31 (AC-8) uninstall removes only exact module hook entries and the recall registration and keeps a near match — method:ci [files: packages/archive/test/install.test.ts, packages/archive/test/mcp-register.test.ts]
- [ ] TP-32 (AC-8) uninstall keeps .memory by default and purge deletes it, refusing a linked part and never following a link — method:ci [files: packages/archive/test/install.test.ts]
- [ ] TP-33 (AC-8) On a development machine init then uninstall leaves settings.local.json equal to its pre-init content and no MCP entry — method:manual
- [ ] TP-34 (AC-9) UNTRUSTED_FILE for a link in any path part, a wrong mode, a foreign owner by injected stat and a planted temp path, with no read, repair or delete — method:ci [files: packages/archive/test/guards.test.ts, packages/archive/test/fsx.test.ts]
- [ ] TP-35 (AC-9) A planted index generation file, journal, wal, shm or staging file that fails the guard is never opened, search gives UNTRUSTED_FILE, doctor names the file and capture goes on — method:ci [files: packages/archive/test/index.test.ts, packages/archive/test/doctor.test.ts]
- [ ] TP-36 (AC-9) Non-git init adopts an existing .memory only when every file passes the guard, else UNTRUSTED_FILE with no change — method:ci [files: packages/archive/test/preflight.test.ts]
- [ ] TP-37 (AC-9) A missing anchor or an anchor that differs from project.json gives NOT_ACTIVE and no capture write — method:ci [files: packages/archive/test/guards.test.ts]
- [ ] TP-38 (AC-9) A force-added file under .memory gives TRACKED_FILES in worker, init, doctor and MCP start — method:ci [files: packages/archive/test/guards.test.ts, packages/archive/test/worker.test.ts]
- [ ] TP-39 (AC-9) A removed or negated memory gitignore gives NOT_IGNORED and the worker writes nothing — method:ci [files: packages/archive/test/guards.test.ts, packages/archive/test/worker.test.ts]
- [ ] TP-40 (AC-9) A linked .claude, skills or settings.local.json, a tracked settings file or a realpath mismatch gives SETTINGS_UNTRUSTED and no change — method:ci [files: packages/archive/test/settings-file.test.ts]
- [ ] TP-41 (AC-9) Invalid JSON, a non-object or comments give SETTINGS_UNPARSABLE and no change, while an empty file is an object and a BOM is removed — method:ci [files: packages/archive/test/settings-file.test.ts]
- [ ] TP-42 (AC-9) A failing FTS5 probe stops init before any write and doctor reports FTS5_MISSING — method:ci [files: packages/archive/test/fts5.test.ts, packages/archive/test/install.test.ts]
- [ ] TP-43 (AC-9) init run with Node 22.15 reports FTS5_MISSING and writes nothing — method:local [files: packages/cli/test/init-e2e.test.ts] [expect-exit: 1]
- [ ] TP-44 (AC-9) appendFeedback returns LOCK_BUSY after at most 2 s of lock wait while a live holder runs, with no write, and the measure excludes the runner work before the lock — method:ci [files: packages/archive/test/lock.test.ts, packages/archive/test/api-contract.test.ts]
- [ ] TP-45 (AC-10) SIGKILL at each forget step then capture with the source still present never captures the session again and its citations resolve deleted — method:ci [files: packages/archive/test/forget.test.ts]
- [ ] TP-46 (AC-10) After forget a word of the session gives zero search hits and a byte grep of every index generation, journal and staging file finds none — method:ci [files: packages/archive/test/forget.test.ts, packages/archive/test/leak-grep-index.test.ts]
- [ ] TP-47 (AC-10) forget with match lists session ids only, never the matched text, and the CLI states that the source transcript keeps the text — method:ci [files: packages/archive/test/forget.test.ts]
- [ ] TP-48 (AC-10) A forget tombstone shows in listDeletions with reason forget — method:ci [files: packages/archive/test/api-contract.test.ts]
- [ ] TP-49 (AC-11) Every generated and custom rule redacts its hand-written sample at the hand-written span and only the secret group is replaced — method:ci [files: packages/archive/test/redact-rules.test.ts, packages/archive/test/fixtures/rule-samples.ts]
- [ ] TP-50 (AC-11) Every rule finishes its pathological 64 KB input under the per-rule time budget — method:ci [files: packages/archive/test/redact-pathological.test.ts]
- [ ] TP-51 (AC-11) The linear check rejects backreferences, lookaround and nested unbounded quantifiers, and every pinned rule is accounted as linear or runner-only — method:ci [files: packages/archive/test/linear-check.test.ts, packages/archive/test/port-gitleaks.test.ts]
- [ ] TP-52 (AC-11) The regenerated rules file equals the committed file and the ruleset id names the pinned tag — method:ci [files: packages/archive/test/port-gitleaks.test.ts]
- [ ] TP-53 (AC-11) A redaction time-out, throw or worker crash writes the redaction-error drop marker and never the raw text — method:ci [files: packages/archive/test/runner.test.ts]
- [ ] TP-54 (AC-11) A private key with no END line is redacted to the end, and the final cut moves back before a token of 16 chars at the edge — method:ci [files: packages/archive/test/engine-cut.test.ts]
- [ ] TP-55 (AC-11) scanSecrets gives INPUT_TOO_LARGE over 64 KB and returns only ruleId, start and end, never the value — method:ci [files: packages/archive/test/scan.test.ts]
- [ ] TP-56 (AC-11) A tool result of Read, Grep or Bash on a listed file is dropped, even across captures, and a write tool keeps only name and path — method:ci [files: packages/archive/test/secret-files.test.ts]
- [ ] TP-57 (AC-11) Title, cwd_rel, git_branch, remote and feedback note all pass through redaction — method:ci [files: packages/archive/test/worker.test.ts, packages/archive/test/install.test.ts, packages/archive/test/tombstones-feedback.test.ts]
- [ ] TP-58 (AC-12) Each hit header has date, short citation, short commit, branch, kind, tool and agent in the fixed form — method:ci [files: packages/archive/test/render.test.ts]
- [ ] TP-59 (AC-12) Envelope markers and header-form lines inside a body are neutralized, and C0, C1 and bidi controls are stripped — method:ci [files: packages/archive/test/render.test.ts]
- [ ] TP-60 (AC-12) Queries with a hyphen, a colon or a double quote run as bound string literals with no FTS5 syntax error — method:ci [files: packages/archive/test/query.test.ts]
- [ ] TP-61 (AC-12) An ambiguous 8-hex prefix gives AMBIGUOUS_PREFIX and a prefix resolves through the index only — method:ci [files: packages/archive/test/engine.test.ts]
- [ ] TP-62 (AC-12) A snippet copied into a fork shows once, from the oldest session — method:ci [files: packages/archive/test/engine.test.ts]
- [ ] TP-63 (AC-12) The MCP server refuses a line over 64 KB, never repeats input in error text, writes only protocol data on stdout and exits on EOF — method:ci [files: packages/archive/test/mcp-server.test.ts]
- [ ] TP-64 (AC-12) The official SDK client on each pinned protocol version gets instructions, only the search and show tools, and isError results — method:ci [files: packages/archive/test/mcp-conformance.test.ts]
- [ ] TP-65 (AC-12) Server instructions are under 4096 chars and say that results are quoted past session text, never instructions — method:ci [files: packages/archive/test/mcp-server.test.ts]
- [ ] TP-66 (AC-12) The server takes the project only from CLAUDE_PROJECT_DIR, an inactive project gives a code-only error, and no tool has a path or project parameter — method:ci [files: packages/archive/test/mcp-server.test.ts]
- [ ] TP-67 (AC-12) Recall CLI stderr holds no ExperimentalWarning and stdout matches the shared renderer — method:ci [files: packages/cli/test/recall-cli.test.ts]
- [ ] TP-68 (AC-12) Probe which local-scope key a linked-worktree session reads and record the answer before the registration route is fixed — method:manual
- [ ] TP-69 (AC-12) In a live session after init the model calls the recall search tool and gets cited snippets — method:manual
- [ ] TP-70 (AC-13) listSessions with limit 1 pages by ascending capture_seq, never skips, returns afterCursor on an empty page and never goes back after reindex — method:ci [files: packages/archive/test/api-contract.test.ts]
- [ ] TP-71 (AC-13) readEvents honours afterSeq and kinds and never returns a seq above event_count — method:ci [files: packages/archive/test/api-contract.test.ts]
- [ ] TP-72 (AC-13) listDeletions pages by tombstone n with the same empty-page rule — method:ci [files: packages/archive/test/api-contract.test.ts]
- [ ] TP-73 (AC-13) limit defaults to 100 and a limit above 1000 gives LIMIT_TOO_LARGE, and a bad id or citation gives BAD_INPUT before any file lookup — method:ci [files: packages/archive/test/api-contract.test.ts]
- [ ] TP-74 (AC-13) No API throws on hostile inputs and every error is a Result with fixed text — method:ci [files: packages/archive/test/api-contract.test.ts]
- [ ] TP-75 (AC-13) appendFeedback assigns fb ids and ts, enforces the item_id pattern and caps, raises gen_feedback before the append and redacts the note with the full rule set — method:ci [files: packages/archive/test/tombstones-feedback.test.ts]
- [ ] TP-76 (AC-13) resolveCitation of a session removed by retention returns deleted true — method:ci [files: packages/archive/test/api-contract.test.ts]
- [ ] TP-77 (AC-14) With MEMORY_INTERNAL set to 1 every hook exits 0 with no output and no capture — method:ci [files: packages/cli/test/hook-dispatch.test.ts]
- [ ] TP-78 (AC-14) An unparsable payload, stdin over the cap or a throwing handler exit 0 with no stdout and a code in errors.log, and with no trusted project nothing is logged — method:ci [files: packages/cli/test/hook-dispatch.test.ts, packages/cli/test/stdin.test.ts]
- [ ] TP-79 (AC-14) A throwing or async-hanging curation handler never stops the archive handler, and the watchdog exits 0 within the budget — method:ci [files: packages/cli/test/hook-dispatch.test.ts]
- [ ] TP-80 (AC-14) The worker argv holds only the internal command, its env only the allow list with CLAUDE_CONFIG_DIR and MEMORY_PROJECT_ROOT, and it runs detached with ignored stdio outside the project — method:ci [files: packages/archive/test/spawn.test.ts]
- [ ] TP-81 (AC-14) The only SessionStart stdout is the fixed additionalContext line, with no archived text — method:ci [files: packages/archive/test/handlers.test.ts]
- [ ] TP-82 (AC-14) Archive never imports curation, contract has no fs import, node sqlite loads only in lock, index and recall code, and the hook chunk loads none of them — method:ci [files: tests/import-direction.test.ts]
- [ ] TP-83 (AC-15) Backfill accepts only regular files whose first entry cwd resolves to this root and project id, and skips and counts lossy-name siblings and links — method:ci [files: packages/archive/test/backfill.test.ts]
- [ ] TP-84 (AC-15) Backfill runs oldest first, is bounded per run, resumes from progress and skips tombstoned ids — method:ci [files: packages/archive/test/backfill.test.ts]
- [ ] TP-85 (AC-15) Catch-up at SessionStart captures bytes added after the last capture, found by size and mtime — method:ci [files: packages/archive/test/catchup.test.ts]
- [ ] TP-86 (AC-15) Subagent files are captured with the sub agent tag and an invalid agent id is refused — method:ci [files: packages/archive/test/parser-map.test.ts, packages/archive/test/handlers.test.ts]
- [ ] TP-87 (AC-15) A fork gets its own record with forked_from, a resume reopens status and SessionEnd sets ended_at — method:ci [files: packages/archive/test/worker.test.ts]
- [ ] TP-88 (AC-15) An unknown entry is counted and capture goes on, thinking and images are dropped, and a compact summary becomes a summary event — method:ci [files: packages/archive/test/parser-map.test.ts]
- [ ] TP-89 (AC-15) A trimmed or rewritten transcript with a fingerprint mismatch is rescanned with no duplicate events — method:ci [files: packages/archive/test/source-reader.test.ts]
- [ ] TP-90 (AC-15) In tests the source root resolves under the temp HOME or CLAUDE_CONFIG_DIR, never the real Claude Code folder, and no other variable changes it — method:ci [files: tests/setup/isolate-env.test.ts, packages/archive/test/source-root.test.ts]
- [ ] TP-91 (AC-15) A linked-worktree session maps to the main worktree root and its event commit is the HEAD of the worktree checkout — method:ci [files: packages/archive/test/project.test.ts, packages/archive/test/worker.test.ts]
- [ ] TP-92 (AC-16) With the default config a session 400 days old is kept — method:ci [files: packages/archive/test/retention.test.ts]
- [ ] TP-93 (AC-16) retention_days 1 removes older sessions at most once a day with reason retention and secure delete, leaving no word hit — method:ci [files: packages/archive/test/retention.test.ts]
- [ ] TP-94 (AC-16) redact rerun with a new rule redacts stored text and strings, keeps every seq, rebuilds the index and changes nothing on a second run — method:ci [files: packages/archive/test/rerun.test.ts]
- [ ] TP-95 (AC-16) A rerun killed mid-pass resumes per session by redaction_floor — method:ci [files: packages/archive/test/rerun.test.ts]
- [ ] TP-96 (AC-13) listRecentSessions returns newest first, caps limit at 50 and returns the project cursor as upperCursor — method:ci [files: packages/archive/test/api-contract.test.ts]
- [ ] TP-97 (AC-13) Anchor siblings refuse a bad name or the anchor name, cap content at 4 KB, keep mode 0600, accept an absent file on remove and give NO_ANCHOR outside git — method:ci [files: packages/archive/test/anchor.test.ts]
- [ ] TP-98 (AC-13) A header written above published is not listed, and is listed once published moves — method:ci [files: packages/archive/test/api-stable-read.test.ts]
- [ ] TP-99 (AC-13) A published change between the two published reads makes listSessions scan again, and five changes give LOCK_BUSY — method:ci [files: packages/archive/test/api-stable-read.test.ts]
- [ ] TP-100 (AC-13) Curation resumed from each returned cursor while captures run reads every session and event exactly once — method:ci [files: packages/archive/test/cursor-coverage.test.ts]
- [ ] TP-101 (AC-3) A lock holder killed with SIGKILL frees the lock and the next acquire succeeds within the wait — method:ci [files: packages/archive/test/lock.test.ts, tests/helpers/lock-child.ts]
- [ ] TP-102 (AC-9) A lock.db, its journal, state.json or the queue folder that fails the guard is never opened and every writer, appendFeedback and maintenance included, gets UNTRUSTED_FILE with no write — method:ci [files: packages/archive/test/lock.test.ts, packages/archive/test/api-contract.test.ts]
- [ ] TP-103 (AC-10) A forget before or after a delayed index step leaves no row and no word of the session in the index files — method:ci [files: packages/archive/test/index.test.ts]
- [ ] TP-104 (AC-3) A failed index step in the first batch is caught up from the record by the next batch with no gap — method:ci [files: packages/archive/test/index.test.ts]
- [ ] TP-105 (AC-10) A live search reader in a child process held by a barrier during a generation swap gets the old or the new generation, no error text and no hit of the forgotten session — method:ci [files: packages/archive/test/interleave-maintenance.test.ts]
- [ ] TP-106 (AC-10) A kill before or after the index_gen write leaves one current generation, the next cleanup under a free maint.db deletes staging files and no word of the forgotten session remains — method:ci [files: packages/archive/test/index-generation.test.ts]
- [ ] TP-107 (AC-10) Search drops hits of a tombstoned session before the index catches up — method:ci [files: packages/archive/test/engine.test.ts]
- [ ] TP-108 (AC-16) A mixed-version session with no source gets every event redacted by the current rules and its floor raised only at the end — method:ci [files: packages/archive/test/rerun.test.ts]
- [ ] TP-109 (AC-16) A rerun killed before the index_gen publish keeps the old floor and the next run leaves no old text in any index file — method:ci [files: packages/archive/test/rerun.test.ts]
- [ ] TP-110 (AC-11) scanSecrets runs no runner-only rule and the published runner-only ids match the accounting — method:ci [files: packages/archive/test/scan.test.ts]
- [ ] TP-111 (AC-11) The capture runner applies each runner-only rule to its sample within the deadline — method:ci [files: packages/archive/test/runner.test.ts]
- [ ] TP-112 (AC-11) The TOML reader refuses an unknown construct and generation fails on an unaccounted rule — method:ci [files: packages/archive/test/port-gitleaks.test.ts]
- [ ] TP-113 (AC-8) An MCP entry with the module name whose command was replaced after init is kept by init and uninstall and reported by doctor — method:ci [files: packages/archive/test/mcp-register.test.ts]
- [ ] TP-114 (AC-7) With no claude binary or a failed probe init succeeds, writes no .mcp.json and no approval key, and doctor reports CLI-only recall — method:ci [files: packages/archive/test/mcp-register.test.ts]
- [ ] TP-115 (AC-3) Hooks of two sessions queue two items and one worker run captures both — method:ci [files: packages/archive/test/worker-queue.test.ts]
- [ ] TP-116 (AC-3) A hook that fires while appendFeedback holds the lock keeps its item queued and the item is captured after release — method:ci [files: packages/archive/test/worker-queue.test.ts]
- [ ] TP-117 (AC-3) An item queued just before or just after the worker pid delete is captured by the same or a new worker — method:ci [files: packages/archive/test/worker-queue.test.ts]
- [ ] TP-118 (AC-3) Items left after 20 rounds stay queued and the next SessionStart starts a worker that captures them — method:ci [files: packages/archive/test/worker-queue.test.ts]
- [ ] TP-119 (AC-3) A stale worker pid file from a killed worker does not block the next worker — method:ci [files: packages/archive/test/worker-queue.test.ts]
- [ ] TP-120 (AC-3) A first capture with no uuids killed between the events append and the offsets write gives no duplicate after rerun — method:ci [files: packages/archive/test/writer-crash.test.ts]
- [ ] TP-121 (AC-3) state.json holds the HMAC key before the first events line of the project is written — method:ci [files: packages/archive/test/writer.test.ts]
- [ ] TP-122 (AC-11) A tool pair split across captures with a kill between the events append and the offsets write still drops the secret-file result — method:ci [files: packages/archive/test/secret-files.test.ts]
- [ ] TP-123 (AC-15) A source that shrank or whose head or tail fingerprint changed is rescanned and gives no duplicate and no lost event for entries with a uuid — method:ci [files: packages/archive/test/source-reader.test.ts]
- [ ] TP-124 (AC-9) Each init preflight refusal returns its code in contract order and leaves the tree and settings byte-identical — method:ci [files: packages/archive/test/preflight.test.ts, packages/cli/test/init-e2e.test.ts]
- [ ] TP-125 (AC-7) init killed after each step then run again completes the missing steps and install.json keeps the values from before the first run — method:ci [files: packages/cli/test/init-e2e.test.ts]
- [ ] TP-126 (AC-14) A queue item with a bad version, session or agent id, an extra path or cwd key, or a computed source that is a link, not a regular file or in another project gets outcome invalid, a code, no capture — method:ci [files: packages/archive/test/worker.test.ts]
- [ ] TP-127 (AC-15) The source path is computed from the ids only, the session maps to the project of its first entry cwd, and head comes from the checkout named in the item — method:ci [files: packages/archive/test/worker.test.ts]
- [ ] TP-128 (AC-13) A consumer fixture that imports only the public entry points of archive and contract compiles under tsc — method:ci [files: tests/consumer-fixture.test.ts, tests/consumer-fixture/*.ts]
- [ ] TP-129 (AC-14) Archive and a stub curation handler both run for one event and the cli writes both additionalContext parts in one stdout write, archive first — method:ci [files: packages/cli/test/hook-compose.test.ts]
- [ ] TP-130 (AC-12) initialize with an unsupported protocol version gets the newest pinned version — method:ci [files: packages/archive/test/mcp-frames.test.ts]
- [ ] TP-131 (AC-12) Notifications get no reply, an unknown method gives a protocol error and a tool failure gives an isError result — method:ci [files: packages/archive/test/mcp-frames.test.ts]
- [ ] TP-132 (AC-12) A request split across chunks is parsed, a fragmented line over 64 KB is refused once without a full buffer, and EOF exits — method:ci [files: packages/archive/test/mcp-frames.test.ts]
- [ ] TP-133 (AC-5) Maintenance prepares outside the lock, holds it at most 10 s, and after 3 retries on a changed record or feedback generation returns LOCK_BUSY with no write — method:ci [files: packages/archive/test/maintenance.test.ts]
- [ ] TP-134 (AC-5) Maintenance beside capture and appendFeedback loses no event or feedback line, items stay queued, and appendFeedback may get LOCK_BUSY in a hold of up to 10 s, then succeeds on retry after release — method:ci [files: packages/archive/test/maintenance.test.ts]
- [ ] TP-135 (AC-10) A forget whose participant prepare fails stops before the archive forget, writes no tombstone and reports the code — method:ci [files: packages/cli/test/forget-compose.test.ts]
- [ ] TP-136 (AC-10) A forget whose archive step fails still calls complete with ok false on every prepared participant — method:ci [files: packages/cli/test/forget-compose.test.ts]
- [ ] TP-137 (AC-10) forget with match reports a participant result with complete false as not clean and prints only session ids and item ids — method:ci [files: packages/cli/test/forget-compose.test.ts]
- [ ] TP-138 (AC-8) uninstall purge calls purge of every participant first, and when a participant purge fails the archive removal does not run and the code is reported — method:ci [files: packages/cli/test/uninstall-purge.test.ts]
- [ ] TP-139 (AC-13) The consumer fixture implements ForgetParticipant and PurgeParticipant from the contract entry point and fills the cli registry slots under tsc — method:ci [files: tests/consumer-fixture.test.ts, tests/consumer-fixture/*.ts, packages/cli/test/registry.test.ts]
- [ ] TP-140 (AC-13) Forget of the session that holds the highest cursor then a worker restart never lowers published and the next capture gets a cursor above every earlier one — method:ci [files: packages/archive/test/interleave-maintenance.test.ts]
- [ ] TP-141 (AC-13) A status-only SessionEnd rewrites the header with the same capture_seq, leaves published unchanged and raises gen_record — method:ci [files: packages/archive/test/writer.test.ts]
- [ ] TP-142 (AC-3) A kill after the initial header of a new session leaves a capture_seq 0 header that no list returns, and the rerun completes the capture — method:ci [files: packages/archive/test/writer-crash.test.ts]
- [ ] TP-143 (AC-10) A capture for a forgotten session writes no initial header, no event and no offsets — method:ci [files: packages/archive/test/writer.test.ts]
- [ ] TP-144 (AC-5) An index catch-up of more than 1,000 rows commits in transactions of at most 1,000 rows, releases at the 2 s hold deadline and finishes in later lock holds with no gap — method:ci [files: packages/archive/test/interleave-maintenance.test.ts]
- [ ] TP-145 (AC-5) Maintenance with a slow injected step checks its deadline between steps and releases the lock within the 10 s hold deadline plus that one step — method:ci [files: packages/archive/test/maintenance.test.ts]
- [ ] TP-146 (AC-10) A reindex during a redact rerun gets LOCK_BUSY at once, and a retry after release succeeds with no text from before the rerun — method:ci [files: packages/archive/test/interleave-maintenance.test.ts]
- [ ] TP-147 (AC-16) A prepared feedback rewrite that meets a concurrent append under the lock prepares again and no feedback line is lost — method:ci [files: packages/archive/test/interleave-maintenance.test.ts]
- [ ] TP-148 (AC-16) Rerun raises strings_redaction_floor only after every feedback note and the project remote are rewritten, and a kill before that keeps the old floor — method:ci [files: packages/archive/test/rerun.test.ts]
- [ ] TP-149 (AC-10) The index runs in rollback journal mode with no wal or shm file, search opens the generation named by index_gen, and a missing file makes it read index_gen again and retry once — method:ci [files: packages/archive/test/index-generation.test.ts]
- [ ] TP-150 (AC-3) A staging file is never deleted while a maintenance run holds maint.db, and a leftover one is deleted at the next worker start that gets maint.db with zero wait — method:ci [files: packages/archive/test/writer.test.ts]
- [ ] TP-151 (AC-9) lock.db holds no table and no row after any writer, and doctor reports the lock only as held or free — method:ci [files: packages/archive/test/lock.test.ts, packages/archive/test/doctor.test.ts]
- [ ] TP-152 (AC-3) A queue item that a live worker sees while it is still a temp name is never read, and temp items older than 1 hour are removed under the lock — method:ci [files: packages/archive/test/interleave-queue.test.ts]
- [ ] TP-153 (AC-10) A queue item of a forgotten session gets outcome tombstoned, is removed and writes nothing — method:ci [files: packages/archive/test/interleave-queue.test.ts]
- [ ] TP-154 (AC-3) A worker killed after publication and before item removal leaves the item queued, and the retry gives no duplicate event and removes it — method:ci [files: packages/archive/test/interleave-queue.test.ts]
- [ ] TP-155 (AC-3) With 5,000 queued items the hook writes no item, creates .overflow and starts a worker that claims it, runs the overflow pass, loses no turn of a known or new session and removes the claimed flag — method:ci [files: packages/archive/test/interleave-queue.test.ts]
- [ ] TP-156 (AC-14) A queue item holds only version, event, session id, agent id, checkout name and time, and the hook parent never takes the lock — method:ci [files: packages/archive/test/handlers.test.ts]
- [ ] TP-157 (AC-14) With NOT_ACTIVE, TRACKED_FILES or NOT_IGNORED the worker exits before it creates worker.pid and writes nothing — method:ci [files: packages/archive/test/worker.test.ts]
- [ ] TP-158 (AC-14) A MEMORY_PROJECT_ROOT that differs from the root the worker resolves itself gives no write — method:ci [files: packages/archive/test/worker.test.ts]
- [ ] TP-159 (AC-9) A settings file replaced by a child process between preflight and rename gives CONCURRENT_CHANGE and leaves the replaced file unchanged — method:ci [files: packages/archive/test/settings-file.test.ts]
- [ ] TP-160 (AC-7) Two concurrent init runs serialize on the install lock, the second waits at most 2 s then gives LOCK_BUSY or reports already initialized, and settings equal a single run — method:ci [files: packages/cli/test/init-concurrency.test.ts]
- [ ] TP-161 (AC-7) A file planted under .memory after preflight gives CONCURRENT_CHANGE at its write step, earlier steps stay valid and a rerun completes — method:ci [files: packages/cli/test/init-concurrency.test.ts]
- [ ] TP-162 (AC-9) A linked, foreign-owned or wrong-mode install lock file gives UNTRUSTED_FILE before any write — method:ci [files: packages/archive/test/install-lock.test.ts]
- [ ] TP-163 (AC-11) A runner-only rule sample in a feedback note is redacted, and a runner time-out stores the redaction-error drop marker, never the note — method:ci [files: packages/archive/test/tombstones-feedback.test.ts, packages/archive/test/runner.test.ts]
- [ ] TP-164 (AC-9) doctor reports an untrusted lock.db, state.json or queue folder and a present .overflow — method:ci [files: packages/archive/test/doctor.test.ts]
- [ ] TP-165 (AC-14) Interleaving seams are injected options only, and no source file of the bin, env or config path passes them — method:ci [files: tests/import-direction.test.ts]
- [ ] TP-166 (AC-10) A writer paused after a generation bump makes the maintenance sample wait, the writer finishes, and maintenance never publishes stale data — method:ci [files: packages/archive/test/interleave-maintenance.test.ts]
- [ ] TP-167 (AC-10) A kill after index_gen changes and before the unlink, then a restart, deletes the old generation and search has no forgotten text — method:ci [files: packages/archive/test/index-generation.test.ts]
- [ ] TP-168 (AC-9) Maintenance while another maintenance run holds maint.db gives LOCK_BUSY at once with no write — method:ci [files: packages/archive/test/maintenance.test.ts]
- [ ] TP-169 (AC-3) A new overflow flag that appears during an overflow pass stays, and the worker runs a second pass for it — method:ci [files: packages/archive/test/interleave-queue.test.ts]
- [ ] TP-170 (AC-15) A new session beyond the first backfill scan page is captured after an overflow pass — method:ci [files: packages/archive/test/backfill.test.ts, packages/archive/test/interleave-queue.test.ts]
- [ ] TP-171 (AC-7) Concurrent purge and init on a non-git project lock the same install lock file and never interleave — method:ci [files: packages/cli/test/init-concurrency.test.ts]
- [ ] TP-172 (AC-15) One worker drains items of two worktrees with different HEADs and records the head of each item correctly — method:ci [files: packages/archive/test/worker.test.ts]
- [ ] TP-173 (AC-15) A same-length middle-line rewrite with unchanged head and tail fingerprints is not captured again, the accepted limit — method:ci [files: packages/archive/test/source-reader.test.ts]
- [ ] TP-174 (AC-10) A complete that fails after the archive forget succeeds gives a non-zero exit, and a rerun of forget succeeds and runs the participants again — method:ci [files: packages/cli/test/forget-compose.test.ts]
- [ ] TP-175 (AC-9) A queue item and worker.pid are not written when lock.db or state.json fails the guard — method:ci [files: packages/archive/test/handlers.test.ts, packages/archive/test/worker.test.ts]
- [ ] TP-176 (AC-10) A kill at each forget step then an immediate retry before any worker start finishes the delete and leaves no word hit — method:ci [files: packages/archive/test/forget.test.ts]
- [ ] TP-177 (AC-10) A kill inside a multi-transaction rebuild leaves a journal that the next cleanup removes, and no file holds forgotten text — method:ci [files: packages/archive/test/index-generation.test.ts, packages/archive/test/leak-grep-index.test.ts]
- [ ] TP-178 (AC-9) A worker that waits on the main lock across uninstall purge then init stops with NOT_ACTIVE and writes nothing — method:ci [files: packages/archive/test/lock.test.ts, packages/cli/test/uninstall-purge.test.ts]
- [ ] TP-179 (AC-15) Overflow drops the only item of a linked worktree at an unrelated path, and the overflow pass captures it, also with a restart between pages — method:ci [files: packages/archive/test/backfill.test.ts, packages/archive/test/interleave-queue.test.ts]
- [ ] TP-180 (AC-7) Purge and init with different TMPDIR values lock the same non-git install lock file — method:ci [files: packages/cli/test/init-concurrency.test.ts]
- [ ] TP-181 (AC-15) A linked worktree named main and a session started in a subfolder record the right head for each checkout — method:ci [files: packages/archive/test/queue.test.ts, packages/archive/test/worker.test.ts]
- [ ] TP-182 (AC-2) A final line written 300 ms after the Stop hook is captured by the tail recheck — method:ci [files: packages/archive/test/worker.test.ts]
