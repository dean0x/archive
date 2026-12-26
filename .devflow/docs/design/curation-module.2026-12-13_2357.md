---
type: design-artifact
version: 1
status: APPROVED
issue: pending
title: "Curation module: scoped lessons, pitfalls and decisions from the session archive"
slug: curation-module
created: 2026-12-13T23:57:00
execution-strategy: SEQUENTIAL_CODE_AGENTS
context-risk: HIGH
---
Status APPROVED: the maintainer approved this plan on 2026-12-14. Public cleanup (2026-12-17): local paths and internal process names are removed from this text. The sha256 values in the amendments refer to the text before that cleanup.

## Acceptance Criteria

- **AC-1 — Store and transactions.** Keep curation state in `<root>/.memory/curation/curation.db` with `node:sqlite` on Node `>=22.22.0`. Set umask `077` before every open. Guard the curation directory, database, WAL, SHM and rollback journal before SQLite can touch them. Create a new store exclusively. For an existing store, verify the exact schema definitions, version, project identity and WAL mode before any persistent change. Refuse an unknown or foreign store unchanged. Use `synchronous=FULL`, foreign keys, secure delete, memory temp storage and `trusted_schema=OFF`. Use deferred `BEGIN` for reads. Roll back a transaction on every failed `Result`, throw or commit error. Check project identity, enabled state and generation inside mutation transactions, except for authorized purge paths. Retain source links for history and graveyard rows.
- **AC-2 — Item lifecycle.** Use `candidate`, `active`, `deprecated`, `retired` and `promoted` states. Automatic activation needs two distinct sessions and a batch-bound main-agent user citation. Reinforcement and changes to active items need such a citation. Assistant-only evidence can create a candidate, but cannot make it active without an explicit user `accept`. Expire candidates after 60 days. Cap active items at 30 total and 10 per type, candidates at 50, and source session IDs at 20 per item. Refuse at a cap without eviction. Retire only unpinned items after two contradictions from distinct sessions or 90 days without use.
- **AC-3 — Model output.** Parse into new objects with a strict schema. Refuse unknown or trusted-field keys, `__proto__`, `constructor`, more than three deltas and stdout over 64 KB. Bind every citation to the sent batch and derive its session ID in code. Normalize to NFC and enforce the stated Unicode classes. Refuse curator changes to pinned items. Apply the full delta set or none of it.
- **AC-4 — Content and secret checks.** Apply the same deterministic content filter at write and render. Refuse URLs, code fences, backticks, shell command lines and model-control text. Run archive `scanSecrets` on every field at write, render and promotion. Treat a scan error as a hit. Refuse the whole delta set on a hit. Log codes and safe metadata only, never event text, field values or curator stdout.
- **AC-5 — Loader.** For `startup`, `clear` and `compact`, render a single in-memory index of active items. Do not inject on `resume`. Take the root from `CLAUDE_PROJECT_DIR`. Before each read, pass the full `checkActiveProject`, `checkClaudeDir` and database path guards. Use a read-only database and one deferred read transaction. Require matching enabled identity and no pending purge. Return nothing on any refusal, absent store or empty index. Frame the index as past-session data that cannot override the user or `CLAUDE.md`. Limit it to 30 lines, 120 characters per line and 4,000 index characters, plus a frame of at most 400 characters. Rank pinned items, decisions, pitfalls, lessons and recent use. A non-git project is inactive.
- **AC-6 — Child isolation.** Run the detached worker and model child with `MEMORY_INTERNAL=1`, umask `077` and a working directory outside the project. Use a new empty `0700` model working directory, an environment allow-list, no tools, strict empty MCP, one model turn, hooks disabled, no project or local settings, safe mode, no slash commands and no session persistence. Do not read, copy or log sign-in credentials. Before every version probe or launch, validate the executable path and identity against the trusted install record in the git common directory. Refuse an absent or mismatched record, an unsafe executable, an unsafe temp directory, an unsupported version or an expired deadline.
- **AC-7 — Input, cursors and ownership.** Read only published main-agent `user`, `assistant` and `summary` events. Bootstrap from the ten newest live sessions and freeze the upper cursor. Persist independent header-scan and per-session eligibility-scan cursors, counts and delivery positions. Reserve read calls for delivery. Process at most five header pages and 20 `readEvents` calls per run. Do not skip an eligible event or move a cursor back. Bound serialized input at 40,000 characters, including at most 12,000 characters of deduplication context and 9,000 characters per event. Check the claim token, install generation, pending purges and store revision before dispatch and in the commit transaction. Commit deltas, signals and cursor moves atomically.
- **AC-8 — Scheduling and failures.** Stop triggers when the published cursor gap is at least five; SessionStart and SessionEnd can trigger without a new capture; PreCompact requires a new capture. The 30-minute spawn window applies, except that a pending purge can start work outside it. Use one durable spawn stamp and reserve model slots in the claim transaction. Recheck the limits there: at most one model run per 30 minutes and ten per day per project. Do not call the model until five eligible user events are counted. Drain deletions before budget and minimum-event checks. Retry archive busy or untrusted feedback errors without batch failure or back-off. Use one-, six- and 24-hour back-offs for other failures; after three batch-specific failures, park the range and move past it. Never park an environment failure. Run maintenance at most once per seven days. Stop a worker after 300 seconds.
- **AC-9 — Feedback.** Store a durable signal key for each item, session and signal kind. Queue at most 200 outbox rows and send at most 20 per run. Await `appendFeedback`, which returns a `Promise<Result>`. Keep a row until success. Stop the drain and retry `LOCK_BUSY` or `UNTRUSTED_FILE` on the next run without a batch failure. On `NOT_ACTIVE` (the archive project changed or was purged during the wait), keep the row, end the run and count no batch failure. Delivery is at least once because the archive has no idempotency key. Do not write `item_loaded` rows or receipts.
- **AC-10 — Forget, match and purge.** Implement the contract v17 (b2ff04b) participants. Before archive forget, `prepare(p, sessionIds) -> {token}` durably records pending sessions, raises the store revision and blocks load, promotion and model work. Stop and confirm the exit of any in-flight model child before prepare succeeds. If prepare fails, archive forget does not run. Afterward, `complete(p, token, outcome: {ok})` purges forget-related copies only when `ok` is true and a tombstone for every affected session is confirmed by `listDeletions` or `resolveCitation` returning deleted. Otherwise keep the row and block; retry the archive operation through the CLI on the next run or forget. An archive `LOCK_BUSY` (another maintenance run holds `maint.db`) is a refusal: keep the block and retry without a batch failure or back-off. Bind completion to its token. The delete transaction sets checkpoint debt. Clear debt only after a verified `wal_checkpoint(TRUNCATE)` and guarded stage cleanup. Report `purge incomplete` until both succeed. Match returns `{hits: itemId[], complete}` within the supplied deadline; incomplete is not clean and the CLI exits nonzero. Preserve source links until matching history and graveyard copies are removed. Retention marks sources gone without a contradiction. The purge participant runs before archive removal of `.memory/`; failure stops removal.
- **AC-11 — Commands.** Provide `status`, `show`, `pin`, `unpin`, `retire`, `accept`, `restore`, `purge`, `promote` and `doctor`. Show source citations and archive head commits where available. Run each mutation through the common planner and record one text-free operation. Report pending forgets, checkpoint debt, sources gone, promoted-skill notices and parked batches. Do not support hand edits of stored items.
- **AC-12 — Explicit promotion.** Only a user can promote an active item. Validate the slug, content, secret scan and `.claude` paths. Refuse an existing target. Under the same writer lock used by promotion recovery and competing lifecycle mutations, create the target folder with exclusive `mkdir`. Record its device and inode with the intent in a short writer transaction that rechecks item revision, install generation and pending purges. Create `SKILL.md` with `O_CREAT|O_EXCL|O_NOFOLLOW`, sync the file and folder, and commit `promoted`. Recovery acts only on the recorded folder identity and verified intended bytes; every other case is a reported conflict. Never rename, replace or delete a skill. Print the full skill and never stage it in git.
- **AC-13 — Install and removal.** Archive read-only preflight and archive install precede curation install. Store the validated executable install record through `writeAnchorSibling(p, "memory-curation-install", ...)` in the trusted git common directory. An enabled matching reinstall changes nothing; only reactivation increments the generation. Uninstall disables the identity, raises its generation, revokes claims and restores guarded devflow changes while keeping items and skills. The purge participant runs under the three archive locks while `project.json` still exists. It checks the project identity, closes store users and removes guarded curation files. Then the archive deletes `project.json` and `.memory/`. Doctor reports guard and install state, pending work, executable status, a stray recursion guard and the reason for `NO_ANCHOR`.
- **AC-14 — Devflow switch.** For each verified git checkout, disable devflow curation only when `.devflow/` exists and its untracked, safe `config.json` has no explicit key. Guard before the fast-path read. Record file identities and an undo intent. Serialize the final identity check and rename with disable and restore. Repeat every path, ownership, tracking, size, parse and no-follow guard on restore. Preserve user changes. On refusal, change nothing and let doctor offer the manual disable command. Never modify `.devflow/project.json` or the devflow repository.
- **AC-15 — Cost.** Enforce the loader, prompt, input, stdout and delta caps. Measure input and output tokens separately for typical and multilingual fixtures. Label token and daily cost figures as estimates.
- **AC-16 — Hook contract and deadline.** Use archive contract `HookHandler` and return `Result<{ additionalContext?: string }>`. Honor `MEMORY_INTERNAL=1`. Exit zero on hook errors and emit only planned context. The deadline of at most 60 ms limits the worker start. The notes load also after the deadline. Target under 60 ms at p95 for curation SessionStart handlers on a warm cache. Reuse a verified check result only where the contract permits it. On `NO_ANCHOR`, every curation handler, the loader and worker do nothing; doctor says why. Measure the whole hook process under warm-cache and contention conditions.
- **AC-17 — Boundaries and rollout.** Keep `core/` free of I/O and bind only public archive and contract exports. Use fake home directories and scripted ports for fault tests, and the real archive on temporary git projects for integration tests. PR 1 registers nothing in `packages/cli`, changes no archive behavior and is tested as a library. PR 2 registers commands, hooks, forget and purge participants after archive PR 1 merges. Production activation waits for archive PR 3 and successful end-to-end forget and purge tests.
- **AC-18 — Installed CLI checks.** Before implementation and again before release, verify the installed CLI flags, isolation, lack of transcript, subscription sign-in, model fixture quality, token counts and error shapes. Record the subagent context result, but keep v1 main-thread only.

## Subtask Breakdown

Use **SEQUENTIAL_CODE_AGENTS**. The plan spans more than ten files and shares security-critical contracts. Context risk is **HIGH**. Each phase has at most five files and six steps. Each phase hands its interfaces, schema, guard order and test results to the next phase. Paths in phase descriptions are under `packages/curation` unless stated otherwise.

| Phase | Domain and files | Steps | Dependencies | PR | Serves |
|---|---|---|---|---|---|
| 1 | Feasibility: `tests/fixtures/lessons/known-lessons.json` | 1 | None; run first | 2 | AC-1, AC-6, AC-15, AC-18 |
| 2 | Ports: `package.json`, `tsconfig.json`, `src/index.ts`, `src/shell/ports.ts`, `tests/fixtures/archive-stub.ts` | 2 | archive PR 1 (foundation) branch | 1 | AC-16, AC-17 |
| 3 | Pure rules: `src/core/text.ts`, `schema.ts`, `rules.ts`, `tests/validate.test.ts`, `rules.test.ts` | 3 | Phase 2 | 1 | AC-2, AC-3, AC-4, AC-9 |
| 4 | Database: `src/shell/db.ts`, `errlog.ts`, `tests/db.test.ts`, `tests/fixtures/env.ts` | 4 | Phases 1 and 2 | 1 | AC-1, AC-4, AC-16, AC-17 |
| 5 | Store and purge: `src/shell/store.ts`, `purge.ts`, `match-worker.ts`, `tests/store.test.ts`, `purge.test.ts` | 5–6 | Phases 3 and 4 | 1 | AC-1, AC-3, AC-7, AC-8, AC-9, AC-10 |
| 6 | Library commands: `src/shell/commands.ts`, `tests/commands.test.ts`, `tests/purge.test.ts` | 7 | Phase 5 | 1 | AC-10, AC-11, AC-17 |
| 7 | Library integration: `tests/integration.test.ts`, `boundaries.test.ts`, `README.md`, workspace `package-lock.json` | 8 | Phase 6; archive PR 1 (foundation) merge | 1 | AC-7, AC-10, AC-17 |
| 8 | Curator core: `src/core/curator-io.ts`, `schedule.ts`, `render.ts`, `tests/curator-io.test.ts`, `render-schedule.test.ts` | 9 | Phase 3 | 2 | AC-3, AC-4, AC-5, AC-7, AC-8, AC-15 |
| 9 | File content: `src/core/promote.ts`, `devflow-config.ts`, `tests/promote.test.ts`, `devflow.test.ts` | 10 | Phase 3 | 2 | AC-12, AC-14 |
| 10 | Guarded file operations: `src/shell/devflow-switch.ts`, `promote.ts`, `purge.ts`, `tests/devflow.test.ts`, `promote.test.ts` | 11 | Phases 5 and 9 | 2 | AC-10, AC-12, AC-14 |
| 11 | Lifecycle: `src/shell/install.ts`, `commands.ts`, `src/index.ts`, `tests/install.test.ts`, `commands.test.ts` | 12 | Phase 10 | 2 | AC-6, AC-11, AC-13, AC-14 |
| 12 | Hooks: `src/shell/loader.ts`, `hooks.ts`, `tests/loader.test.ts`, `hooks.test.ts` | 13 | Phases 4, 5, 8 and 10 | 2 | AC-5, AC-8, AC-9, AC-14, AC-16 |
| 13 | Worker: `src/shell/spawn.ts`, `worker.ts`, `tests/fixtures/fake-claude.mjs`, `tests/spawn.test.ts`, `worker.test.ts` | 14 | Phases 1, 5, 8 and 12 | 2 | AC-3, AC-6, AC-7, AC-8, AC-9, AC-10 |
| 14 | Activation: archive-owned `packages/cli` registry, `tests/cli-chain.test.ts`, `README.md`, `tests/integration.test.ts` | 15 | Phases 7, 11–13; archive PR 1 (foundation) merge; archive PR 3 for end-to-end activation | 2 | AC-10, AC-13, AC-16, AC-17, AC-18 |

## Implementation Plan

All paths below are under `packages/curation/` unless they start with `packages/`. Use contract v17 (b2ff04b). A branch wait means the archive PR 1 (foundation) exports must exist before binding; scripted ports can support earlier unit work. A merge wait means archive PR 1 (foundation) must merge. Archive PR 3 is a separate activation and end-to-end wait. Do not change an archive-owned file in PR 1.

### Step 1 — Feasibility probes

- **Files:** `tests/fixtures/lessons/known-lessons.json` in PR 2.
- **Callers and consumers to update:** Database open, model spawn, worker scheduling, release checks and cost documentation.
- **Must:** First, run the planned installed CLI from an empty temporary directory outside any project, with the restricted environment. Verify every planned flag, no tools, no user hook, no transcript, subscription sign-in, error shapes and a fixture with known lessons, noise and multilingual text. Select a configurable cheapest passing model and record input and output tokens separately.
- **Must:** Probe Node SQLite cold read-only WAL opens, file modes, busy waits, secure deletion, verified checkpoint truncation, stderr warnings and any supported no-follow open. Do not assume that a raw unsafe open must create unsafe modes. If a required safe open or isolation rule cannot be shown, change the design or stop before implementation. Repeat the installed CLI checks before release.
- **Rung:** Reuse the installed CLI and Node.

### Step 2 — Scaffold and narrow ports

- **Files:** `package.json`, `tsconfig.json`, `src/index.ts`, `src/shell/ports.ts`, `tests/fixtures/archive-stub.ts`.
- **Callers and consumers to update:** Every shell module and test fixture. Wait for the archive PR 1 (foundation) branch for real bindings.
- **Must:** Import `ProjectRef`, `Result`, `HookHandler` and participant and lifecycle types from `packages/contract`. Bind narrow public archive exports directly, including both checks, `guardPath`, cursor and event reads, deletion and citation reads, `appendFeedback`, `scanSecrets`, and trusted anchor-sibling operations. Do not create a second guard, archive, adapter or registry. Script `Result` sequences only in the fault-test port.
- **Must:** Keep contract v17 (b2ff04b) participant signatures. Handle async feedback as `Promise<Result>`. Respect the monotonic `published` cursor: forget and retention never lower it, and status-only header changes keep their `capture_seq` and do not appear in `listSessions`.
- **Rung:** Reuse public package exports.

### Step 3 — Text, schema and item rules

- **Files:** `src/core/text.ts`, `src/core/schema.ts`, `src/core/rules.ts`, `tests/validate.test.ts`, `tests/rules.test.ts`.
- **Callers and consumers to update:** Store, worker, renderer, promotion, purge and commands.
- **Must:** Normalize NFC; allow Unicode categories L, N, P, S, Zs and retained M marks. Refuse control, format, private-use, surrogate and unassigned characters, variation selectors and tag characters. Only the body may contain a newline. Count code points; cap title at 80, line at 110, body at 1,000, why at 300 and reason at 200.
- **Must:** Refuse URL forms, backticks, code fences, shell lines and model-control phrases. Strictly allow-list schema keys; refuse trusted fields, `__proto__` and `constructor`. Build new objects. Use a slug plus a 12-character random suffix for item IDs. Accept only archive citation syntax and the `add`, `reinforce`, `patch`, `supersede`, `retire`, `applied` and `contradicted` deltas.
- **Must:** Enforce AC-2 states, evidence, caps and maintenance. A bound main-agent user citation is required for automatic activation, reinforcement and active-item changes. A user can explicitly accept an assistant-only candidate. The curator cannot patch, retire or supersede a pinned item. A deleted source is not a contradiction. Keep these functions pure and return `Result`.
- **Rung:** Standard library plus minimum new code.

### Step 4 — Database, schema and error log

- **Files:** `src/shell/db.ts`, `src/shell/errlog.ts`, `tests/db.test.ts`, `tests/fixtures/env.ts`.
- **Callers and consumers to update:** Store, loader, worker, purge, commands, install, hooks, promotion and devflow switch. Wait for archive PR 1 (foundation) guard exports.
- **Must:** Set umask `077` before every SQLite open. Guard the directory and database, `-wal`, `-shm` and `-journal` paths, including their owners, modes and non-link path parts; apply archive absent-file rules. Separate exclusive new-store creation from opening an existing store. Do not treat an unknown empty file as a new store. Recover an interrupted empty creation only with trusted proof that this install created that exact file; otherwise refuse unchanged.
- **Must:** Before any persistent change to an existing store, verify the exact expected table and index definitions and constraints, no views or triggers, `user_version` 1, project identity and WAL mode. Refuse foreign or unknown versions without changing bytes or journal mode. Set WAL only during exclusive creation and verify it on later opens. Prove that a cold read-only open has no persistent side effect; if the platform cannot do this safely, fail closed. Apply the remaining AC-1 pragmas only at a safe point.
- **Must:** Use `BEGIN IMMEDIATE` for writers and deferred `BEGIN` for reads. `withTx` rolls back on every failed `Result`, thrown error and commit error; it never commits a partial refusal. Define identity, config, items, history, item and retained-history sources, signals, graveyard and its sources, notices, text-free ops, cursors, session and header scan positions, budgets, slots, parked batches, claims, pending purges, durable signal keys, outbox, devflow undo and promotion intents. Preserve source links across item deletion until the relevant copies are purged.
- **Must:** Before a writer proceeds with checkpoint debt, retry verified `wal_checkpoint(TRUNCATE)` and guarded stage cleanup. Do not clear debt on a busy or partial result. Guard error-log appends and rotation; keep only codes, safe field names, lengths, session IDs and sequence numbers. Drop a log line on a secret-scan hit or error. Never log before project trust passes. Use temporary git projects and a fake HOME in tests.
- **Rung:** Standard library `node:sqlite` and `fs` plus minimum new code.

### Step 5 — Snapshot, commit planner and claims

- **Files:** `src/shell/store.ts`, `tests/store.test.ts`.
- **Callers and consumers to update:** Purge, commands, install, promotion, hooks, loader and worker.
- **Must:** Use one snapshot reader and one commit planner. Give the hook a narrow active-index query rather than reading all history. In one writer transaction check identity, enabled state, generation and, for a worker, live claim token. Before a model dispatch and at commit, also require no pending purge and the same store revision used to pack the batch. Refuse stale output without counting a batch failure.
- **Must:** Apply validated deltas, sources, signals, text-free ops, cursor positions and outbox rows atomically. Keep three history versions and at most 200 graveyard rows, with independent source links. Reject backwards cursors and raise the store revision for each mutation and every purge path. Keep durable signal keys after an outbox row is acknowledged.
- **Must:** Claim with an owner token and generation; allow takeover after a 900-second stale heartbeat and heartbeat every 30 seconds. In the same claim transaction recheck slot limits and reserve a slot. Free unused slots. Use a transactional compare-and-set spawn stamp. Serialize promotion and recovery with the same writer lock used by forget, uninstall and competing item mutations.
- **Rung:** Minimum new code.

### Step 6 — Forget, deletion drain and match

- **Files:** `src/shell/purge.ts`, `src/shell/match-worker.ts`, `tests/purge.test.ts`.
- **Callers and consumers to update:** Library participant, PR 2 CLI registration, worker, commands, loader and promotion. Wait for archive PR 1 (foundation) participant types; end-to-end command composition waits for archive PR 3.
- **Must:** Implement `prepare(p, sessionIds) -> {token}` as an atomic durable pending-purge record and revision increase before archive forget. Bind the token to all sessions. Block loader, promotion and new model dispatch while any row is pending. Stop any in-flight model child and confirm its exit before prepare succeeds; check ownership before signalling a process. Fence late output with revision and pending checks. If the child cannot be stopped, fail prepare and stop archive forget.
- **Must:** Implement `complete(p, token, outcome: {ok})` after archive forget. Only a true outcome plus a confirmed tombstone for each session authorizes a forget-related purge. Confirm through `listDeletions` or `resolveCitation` returning deleted. An `ok:false`, absent confirmation, wrong token or interrupted command keeps the row blocked. The next run or forget retries the archive operation through the CLI; if a safe retry cannot run, keep the block and report it. An archive `LOCK_BUSY` keeps the block, with no batch failure or back-off. A concurrent completion cannot clear another operation's row. Do not purge live-source data merely because a row was prepared.
- **Must:** In the deletion transaction remove every matching item, history version, graveyard entry, outbox row and session position; retain only a notice with the promoted skill path and source IDs. Set checkpoint debt in that same transaction. Clear it only after a verified truncating WAL checkpoint and guarded stage cleanup; a held reader, crash, orphan stage or failed cleanup leaves debt and status `purge incomplete`. Preserve source links through cascades so later matches can find every retained copy. Run explicit item purge and authorized purge paths even when identity is disabled.
- **Must:** Drain `listDeletions` before budget checks, over at most 20 pages per run, until an empty page. Do not call the model until the drain is complete. For forget, require the successful outcome and tombstone proof above; retain the block if either is missing. For retention, mark sources gone, keep active status and expire a candidate when all its sources are gone. A status-only header update does not arrive through `listSessions`.
- **Must:** Implement `match(p, regex, deadlineMs) -> {hits: itemId[], complete}`. Page item, history, graveyard and guarded staged text under one deadline; use a bounded worker for regex execution and bound memory. Return IDs only. A bad regex, deadline, guard or worker error returns `complete:false`; the CLI reports not clean and exits nonzero. Never scan or delete user-owned published skills; list their paths for the user.
- **Rung:** Standard library `worker_threads` and minimum new code.

### Step 7 — Library commands and participant exports

- **Files:** `src/shell/commands.ts`, `tests/commands.test.ts`, `tests/purge.test.ts`.
- **Callers and consumers to update:** PR 2 CLI composition and the library integration suite. Wait for archive PR 1 (foundation) types.
- **Must:** Export command descriptors and the forget participant as library APIs. Export the purge participant only after its implementation in Step 12. Implement `status`, `show` and item purge through the common planner; show archive head commits where available. Surface pending rows, unconfirmed forgets and checkpoint debt without exposing stored text in logs. Resume only a confirmed successful forget; otherwise keep the block and request a safe retry.
- **Must:** Test participant ordering with a scripted caller as a library. In PR 1 add no `packages/cli` registration, hook, command or archive behavior change. Do not invent a CLI route or a no-store token outside the contract; use the agreed absent-store behavior.
- **Rung:** Minimum new code.

### Step 8 — Real archive library integration and PR 1 boundary

- **Files:** `tests/integration.test.ts`, `tests/boundaries.test.ts`, `README.md`, workspace `package-lock.json` entries.
- **Callers and consumers to update:** PR 1 reviewers and the PR 2 library consumer. Wait for the archive PR 1 (foundation) merge.
- **Must:** Test real public archive calls on temporary git projects for paging, repeated captures, deleted sessions, deletion cursors, tracked paths, links, modes and both project checks. Test the monotonic published cursor and status-only header behavior. Test pure-core and public-import boundaries, curation-only error codes and fake HOME isolation.
- **Must:** Test PR 1 only as a library. Verify that it adds no registry lines and changes no existing CLI command or archive behavior. Document library state and the deliberate lack of activation. Confirm the archive's four active-project checks and absent WAL, SHM and journal rules before activation.
- **Rung:** Minimum new code.

### Step 9 — Curator input, scheduling and rendering

- **Files:** `src/core/curator-io.ts`, `src/core/schedule.ts`, `src/core/render.ts`, `tests/curator-io.test.ts`, `tests/render-schedule.test.ts`.
- **Callers and consumers to update:** Loader, hooks and worker.
- **Must:** Keep the fixed system prompt within 6,000 characters. Send archive events as JSON on stdin, separate from the fixed system prompt. Pack only main-agent user, assistant and summary events. Record each sent citation and its kind; derive its session in code. Cap the full serialized input at 40,000 characters, deduplication context at 12,000 and each event at 9,000. Mark a truncated event. Pack the first eligible event and never skip an unpacked eligible event outside an explicitly parked range.
- **Must:** Persist a separate header scan cursor and counts, plus per-session scan and delivery positions. Reserve `readEvents` calls for delivery so assistant-only header pages cannot starve a partial pack. Permit scan progress without delivery progress when fewer than five user events are known. Move the project delivery cursor only past complete headers. A full pack can run after eligibility reaches five even when that pack contains fewer than five user events.
- **Must:** Strictly parse the response, allow at most one surrounding JSON fence, refuse other envelope text and `is_error`, and validate all deltas atomically. Apply the text-class check, deterministic filter and `scanSecrets` with errors treated as hits. Render a framed index with the same checks, ranking and caps. Drop a failing item with a safe code. Implement the schedule, back-off and maintenance bounds in AC-8.
- **Rung:** Minimum new code.

### Step 10 — Promotion and devflow content

- **Files:** `src/core/promote.ts`, `src/core/devflow-config.ts`, `tests/promote.test.ts`, `tests/devflow.test.ts`.
- **Callers and consumers to update:** Promotion and devflow file operations.
- **Must:** Derive a lowercase slug that matches `^[a-z0-9][a-z0-9-]{0,63}$`; refuse an empty slug. Emit only `name` and `description` in frontmatter. Refuse skill shell-command syntax and argument placeholders. Calculate final bytes and digest and run the content and secret checks.
- **Must:** Parse devflow config only under 4,096 bytes, with no BOM, duplicate key or parse error. Preserve other keys. Plan only `features.curation:false`. Restore only a key still equal to the value this module wrote, and remove a created file only if it contains that key alone.
- **Rung:** Minimum new code.

### Step 11 — Guarded promotion and devflow switch

- **Files:** `src/shell/devflow-switch.ts`, `src/shell/promote.ts`, `src/shell/purge.ts`, `tests/devflow.test.ts`, `tests/promote.test.ts`.
- **Callers and consumers to update:** Hooks, install, uninstall, commands and purge matching. Wait for archive PR 1 (foundation) guards.
- **Must:** Resolve the git checkout from `CLAUDE_PROJECT_DIR` and verify that it belongs to the same git common directory. Guard the directory and config before even the fast-path read. Check every path component for links, ownership and tracked status; require an absent or untracked regular file. Apply the size and parse guards, no-follow reads and exclusive no-follow temporary creation. Never write `.devflow/project.json`.
- **Must:** Record an undo intent, expected file and parent identities, prior value and whether the file was created. Under one shared switch lock, serialize disable, final identity and guard checks, rename, and restore. Repeat all guards on restore, including project membership, tracking, mode, ownership, size, parse and no-follow checks. A failed or interrupted write must not let an undo remove a later user choice. Preserve user changes, report conflicts, and keep the undo record when restoration is unsafe. Cap undo rows at 50; skip busy or full work and retry within the hook deadline. Doctor offers `devflow curation --disable` on guard failure.
- **Must:** For promotion, check `checkClaudeDir`, all path parts, target absence, active item, content and secret checks. Hold the shared writer lock across live promotion; recovery uses the same lock and competing item, forget and uninstall paths honor it. Publish with exclusive `mkdir` of the target and refuse `EEXIST`. In one short writer transaction record target device and inode, digest and intent, while rechecking item revision, generation, enabled state and pending purges. Then create `SKILL.md` with `O_CREAT|O_EXCL|O_NOFOLLOW`, sync the file and target folder and sync required parent directories. Recheck state and commit `promoted`. Never use rename for publication.
- **Must:** Recovery acts only on the recorded target device and inode and verified intended bytes, under that same writer lock. A missing or changed identity, an unrecorded folder, partial file or foreign target is a reported conflict, even if bytes happen to match. Never delete, overwrite or adopt an unproven skill. A crash after `mkdir` but before intent can leave a conflict for the user; do not remove it. Scan guarded stage text for match and clean it only through purge debt handling. Print the full skill and do not run a git command that changes the repository.
- **Rung:** Standard filesystem primitives plus minimum new code.

### Step 12 — Lifecycle, doctor and mutations

- **Files:** `src/shell/install.ts`, `src/shell/commands.ts`, `src/index.ts`, `tests/install.test.ts`, `tests/commands.test.ts`.
- **Callers and consumers to update:** PR 2 `init`, `uninstall`, `doctor`, commands and participant registration. Wait for archive PR 1 (foundation) anchor and lifecycle exports.
- **Must:** Refuse curation install on `NO_ANCHOR`; do not create or adopt a store in a non-git folder. After archive preflight and install, validate the absolute `claude` realpath as a regular file outside the project and not writable by group or others. Store its trusted path and identity with `writeAnchorSibling(p, "memory-curation-install", ...)` in the git common directory. Validate the trusted record before any executable version probe or launch. Refuse a missing, copied, replaced or mismatched record. Never read or copy credentials.
- **Must:** Preflight all install conditions before persistent changes. A curation refusal leaves curation files unchanged, and a later init can safely finish an interrupted install without adopting an unproven file. Install a new matching identity and config safely. An enabled matching reinstall returns unchanged. Only reactivation increments the generation. Refuse foreign identity and unsafe or unknown stores unchanged. Uninstall disables identity, raises generation, revokes claims and unused slots, then performs guarded restore; preserve items and user skills. Route user mutations through the planner.
- **Must:** Expose `PurgeParticipant.purge(p)`. The archive calls it under its three locks, before it deletes `project.json` and `.memory/`. Check that the store identity matches the `project_id` in `project.json`; on a mismatch, delete nothing and fail. Close all store users first, then guardedly remove curation database, WAL, SHM, journal, logs and stages without following links. Report and keep an unknown or refused file; participant failure stops archive removal. Doctor reports `NO_ANCHOR`, guard results, identity, pending purges and debt, stray `MEMORY_INTERNAL`, executable validation and version, parked batches and switch state. Curation never writes hook settings directly.
- **Rung:** Minimum new code.

### Step 13 — Loader and hook handlers

- **Files:** `src/shell/loader.ts`, `src/shell/hooks.ts`, `tests/loader.test.ts`, `tests/hooks.test.ts`.
- **Callers and consumers to update:** PR 2 CLI handler registry. Wait for archive PR 1 (foundation) handler types and checks.
- **Must:** Register SessionStart load, switch and trigger handlers, and Stop, SessionEnd and PreCompact trigger handlers only in PR 2. Honor `MEMORY_INTERNAL=1` first. On `NO_ANCHOR`, do nothing. Before a trusted read or claim, require the full `checkActiveProject`, `checkClaudeDir` and relevant `guardPath` checks. Reuse one verified result per hook only when the contract permits; otherwise call the checks. Make no log write before project trust passes.
- **Must:** Loader uses a read-only database, one deferred transaction and only identity, pending purge and active-index fields. It checks all required guards, performs no archive calls except the specified checks and path guards, and writes nothing. Return framed context only for the allowed SessionStart sources. A pending purge, disabled identity, trust failure or empty store gives no output.
- **Must:** Use one deadline of at most 60 ms to limit the worker start. Load the notes also after the deadline. After the deadline, skip the hint and marker checks and the worker start. Target under 60 ms at p95 for curation SessionStart handlers on a warm cache. Measure the whole hook process with a warm cache and under contention. Start a detached worker only with a safe outside-project cwd, `MEMORY_INTERNAL=1` and the root in `CLAUDE_PROJECT_DIR`. Emit one planned context result and exit zero on failure.
- **Must:** Apply the trigger rules in AC-8. A pending purge may start a worker outside the normal spawn window; ordinary starts use the transactional spawn stamp. Never bypass the project, identity or no-anchor checks.
- **Rung:** Reuse contract handlers plus minimum new code.

### Step 14 — Child spawn and worker

- **Files:** `src/shell/spawn.ts`, `src/shell/worker.ts`, `tests/fixtures/fake-claude.mjs`, `tests/spawn.test.ts`, `tests/worker.test.ts`.
- **Callers and consumers to update:** Internal `curation run` route and hook triggers. Wait for archive PR 1 (foundation) read and trust exports.
- **Must:** Set umask `077` and a 300-second watchdog. Resolve the root from `CLAUDE_PROJECT_DIR`; on `NO_ANCHOR` do nothing. Require `ARCHIVE_INTERNAL` equal to `1` and a root equal to `ARCHIVE_PROJECT_ROOT`, as the capture worker does; else do nothing and make no model call. Pass both full project checks before a claim. Retry pending archive forgets safely and drain deletions before the budget or minimum-event checks; stop while confirmation, checkpoint debt or the empty deletion page is missing. Claim and reserve the slot atomically. Bootstrap ten newest live sessions and freeze the upper cursor.
- **Must:** Across runs scan at most five header pages and 20 event reads per run, with durable header and session scan cursors and counts. Reserve calls for delivery. Persist safe scan progress even when fewer than five eligible user events exist, without moving delivery past unsent eligible text. Pack, recheck pending purges and revision immediately before dispatch, then validate and commit only with the current claim and generation. A concurrent forget stops the model child, confirms its exit and makes any late output stale before prepare succeeds.
- **Must:** Revalidate the trusted anchor-sibling executable record and actual executable before every version probe or launch; never trust a path from the curation database alone. Use `-p`, a fixed system prompt, empty tools, strict empty MCP, `--max-turns 1`, `disableAllHooks`, user setting source only, safe mode, no slash commands, no session persistence and noninteractive permissions. Do not use `--bare`. Pass only `PATH`, `HOME`, `USER`, `LANG`, `TMPDIR`, `CLAUDE_CONFIG_DIR`, `MEMORY_INTERNAL=1` and the two documented context and auto-memory off switches. `PATH` keeps only the folders that are absolute and resolve to a physical path outside the project; the install search for `claude` reads the same folders; a call with no such folder is refused. `CLAUDE_CONFIG_DIR` passes only as the physical path of an absolute, normalized folder outside the project, and is left out otherwise. Drop endpoint overrides. Use a new empty `0700` cwd outside the project, remove it after use, and refuse an unsafe `TMPDIR`.
- **Must:** Cap stdout at 64 KB before parsing. Stop a 180-second child with termination then forced termination after five seconds. Never log stdout or credentials. Map archive absence, read errors, sign-out, usage limit, filter refusal, max-turns, timeout, invalid output, unsafe temp, version and stale batch to safe codes. Keep delivery cursors on failure; park only after three batch-specific failures.
- **Must:** Await async `appendFeedback`; send at most 20 rows and delete only after success. Stop on `LOCK_BUSY` or `UNTRUSTED_FILE`, retain the row and retry next run without a failure count or back-off. On `NOT_ACTIVE`, retain the row and end the run without a failure count or back-off. Reuse durable signal keys. A successful append followed by a crash can repeat delivery, as stated in Known limits.
- **Rung:** Standard child-process APIs plus minimum new code.

### Step 15 — CLI activation, release checks and documentation

- **Files:** archive-owned `packages/cli` registration lines, `tests/cli-chain.test.ts`, `tests/integration.test.ts`, `README.md`.
- **Callers and consumers to update:** CLI `init`, `uninstall`, `doctor`, `hook <event>`, `curation <sub>` and forget. Wait for archive PR 1 (foundation) merge. Wait for archive PR 3 for real forget and purge command dispatch and production activation.
- **Must:** Register all curation commands, hook handlers, forget participant and purge participant only in PR 2. Use the registry slots and types from archive PR 1. The CLI runs archive handlers before curation, joins planned contexts in one stdout write and sets umask before curation opens. Keep curation context within 4,400 characters of the 10,000-character hook cap. Settings writes go only through the archive helper.
- **Must:** Require archive preflight, archive install, then curation install. For uninstall, disable curation and restore safe switch changes. For purge, call the curation purge participant before archive removes `.memory/`, and stop on participant failure. Confirm actual registry signatures, all four checks, absent-file rules and safe archive reactivation with the archive owner before activation. Do not claim end-to-end forget or purge support until archive PR 3 calls the participants and the real CLI tests pass.
- **Must:** Obtain maintainer approval for the Gate 1 changes to editable item files and `item_loaded` before release. Run real CLI subprocess integration on temporary git projects and repeat the installed CLI feasibility tests. Document commands, main-thread scope, freshness, devflow fallback, purge debt, measured whole-hook latency and token estimates.
- **Rung:** Reuse the CLI registry and minimum new code.

### Token cost

- Hard bounds: loader index at most 4,000 characters plus a frame at most 400; no injection on `resume`. A session with `k` clears or compacts can receive `k + 1` injections. Empty stores inject nothing.
- Per curator run: system prompt at most 6,000 characters, serialized input at most 40,000 including 12,000 of deduplication context, stdout at most 64 KB, and at most three deltas. A project can use at most one model run per 30 minutes and ten per day.
- Estimates, not bounds: an English loader injection is about 1,100 tokens; multilingual text can approach 4,400 tokens. An English curator run is about 11,500 input and 1,500 output tokens. A one-hour session can overlap at most two runs, about 26,000 tokens, subject to the daily cap; ten runs are about 130,000 tokens per day. Measure typical and multilingual input and output separately. Curator tokens are outside the session context.

### PR split

- **PR 1 — Guarded curation library:** Steps 2–8. Ship pure rules, guarded store, purge primitives, the forget participant library API, and library tests. Register nothing in `packages/cli` and change no archive behavior. Reason: make the security-critical data layer reviewable without activating a partial trust chain.
- **PR 2 — Project curation and activation:** Steps 9–15 and the Step 1 fixture. Ship model isolation, loader, promotion, lifecycle, hooks, all CLI registrations and release tests together. Reason: activation must include the full validation, trust and deletion chain. Both PRs wait for archive PR 1 (foundation) to merge; PR 2 production activation and real end-to-end forget and purge checks also wait for archive PR 3.

Size forecast: files 50-56, added 6900-10200, removed 0-40, commits 15-19

## Patterns to Follow

- Use additive, idempotent settings composition, owned by the archive CLI, rather than a second settings writer. The existing devflow pattern is in `devflow/src/targets/claude-code/post-install.ts:1076` and its settings template is at `devflow/src/targets/claude-code/templates/settings.json:6`.
- Treat a project checkout separately from its shared git root. The existing root resolution starts at `devflow/src/assets/scripts/resolve-root.cjs:13`; the checkout-local curation key is read at `devflow/src/assets/scripts/hooks/session-start-context:117` and `devflow/src/assets/scripts/hooks/session-start-context:262`.
- Preserve shared capture hooks when devflow curation is disabled. Shared queue behavior is at `devflow/src/assets/scripts/hooks/queue-append:2` and the switch implementation starts at `devflow/src/targets/claude-code/curation-install.ts:2`.
- Use owner tokens, heartbeats and stale takeover rather than an unowned worker claim. The existing claim pattern is at `devflow/src/assets/scripts/hooks/lib/curation-store.cjs:1622`.
- Keep the loaded index small and factual. Existing context and decision-load entry points are at `devflow/src/assets/scripts/hooks/session-start-context:254` and `devflow/src/assets/commands/_partials/_decisions.mds:44`; the new implementation must not depend on a model directive to start work.
- Use temporary project trees, fake clocks, fake HOME and hook subprocesses. Examples are at `devflow/tests/decisions/curation-fixtures.ts:54`, `devflow/tests/capture-hooks.test.ts:35` and `devflow/tests/queue-append.test.ts:35`.
- Use two distinct sessions for automatic admission and explicit retention bounds. The requirements in this plan set the actual thresholds.

## Known limits and deferrals

### Gate 1 exclusions

- Workspace, user and global scopes: v1 is project-scoped only.
- Automatic skills: a user must explicitly promote an item.
- Devflow ledger import: the old ledger remains history and v1 does not migrate it.
- Joining clones by remote URL: each clone has its own archive project identity.
- Search index: archive recall supplies search and the curated store is small.
- mdscript: code renders the small index in memory.
- Path-scoped rules: there is no concrete v1 use case.
- Injection into subagents: behavior is not established and v1 stays main-thread only.
- Tool text as model input: it expands the untrusted input and token budget.
- Changes to the devflow repository: devflow remains standalone.

### Accepted limits and release dependencies

- Gate 1 described editable item files and `item_loaded`; this design instead uses database-only item changes and no load receipt. The maintainer must approve both scope changes before release.
- Feedback is at least once: the archive has no idempotency key, so a crash after acknowledgement and before outbox deletion can repeat a signal. Durable signal keys prevent duplicate local enqueue, not that acknowledgement gap.
- Non-git folders have no curation in v1: `NO_ANCHOR` fails closed. Doctor explains the restriction. Safe archive reactivation still requires archive-owner confirmation.
- A first-create crash can leave an empty store that cannot be proven to belong to this install. Refuse it unchanged rather than adopt an unknown file.
- An unrecorded or changed promotion folder is a conflict, even when it is empty or has matching bytes. This prevents adoption or replacement of a user skill.
- Published skills belong to the user. Forget and purge list affected skill paths but do not scan, edit or delete those files.
- Secret scanning uses the archive's linear rules and can miss an unrecognized form. It supplements archive redaction and the content filter; user purge and match remain available.
- Filesystem snapshots and backups can retain old database pages after purge. They are outside the live-store cleanup boundary.
- SQLite opens by path. A same-user race between the final guard and an open is outside the stated threat model unless the feasibility probe supplies a safe no-follow primitive; all specified guards still apply.
- The full project checks add latency. The implementation must meet the measured whole-hook deadline or be revised; optional work is skipped on expiry.
- Parked batches are not retried in v1. This bounds repeated failure on hostile or invalid input.
- The content filter can refuse a valid lesson. This is a deliberate fail-closed tradeoff.
- A stale model result is discarded and its used slot remains spent. This preserves consistency at a small budget cost.
- API-key authentication and third-party endpoints are not passed to the model child. A custom `CLAUDE_CONFIG_DIR` passes only when it is an absolute, normalized folder outside the project; otherwise the child uses the default config folder. The child uses the restricted environment and user sign-in.
- First run omits history older than the ten newest live sessions. This bounds initial work.
- Node may write an experimental SQLite warning to stderr. Hook stdout remains reserved for planned context.
- Character and byte caps are hard bounds; token counts are estimates. Multilingual text can cost more than English text of the same length.
- The exact CLI registration file and per-handler time budgets depend on archive PR 1. Confirm the full checks and absent-file rules with the archive owner.
- Archive PR 1 supplies the participant types and registry slots; archive PR 3 supplies the forget and uninstall purge commands that invoke them. Curation PR 2 can register after archive PR 1, but production activation and the real end-to-end forget and purge test wait for archive PR 3.
- Installed CLI flag support, isolation, error shapes and cold SQLite behavior require the first and release probes. Failure blocks activation until the design is corrected.
- After a failed archive forget and a failed withdraw of its pending rows, the rows stay and block model work until a forget of the same sessions succeeds.

### Maintainer choices

- **FC-1 — Approval gate:** Recommend automatic activation after two sessions with a bound main-user citation; assistant-only candidates wait for optional user `accept`. The alternative is a required user approval gate for every item.
- **FC-2 — Devflow switch:** Recommend a guarded per-checkout automatic off switch with safe restore; the alternative is to print the manual disable command only.
- **FC-3 — Curator model:** Recommend the cheapest configurable model that passes the known-lessons fixture, with a Haiku-class default if it passes; the alternative is a more expensive default.
- **FC-4 — First-run window:** Recommend the ten newest live sessions; the alternative is a wider initial archive scan.
- **FC-5 — Devflow ledger import:** Recommend no v1 import and keep the old ledger as history; the alternative is a migration.
- **FC-6 — Non-git folders:** Recommend curation inactive in v1 and fail closed; the alternative is a weaker guard-only mode.

### Gate 2

The design review ran three rounds (plan, revision 1, revision 2); the revise budget of 2 is used; the last review was BLOCKING with 5 critical and 5 high findings, all folded into Must lines above; the maintainer decides Accept or Restart at plan approval.

## PR Description Guidance

### Problem Being Solved

Project sessions need a small, reliable way to retain useful lessons without automatically creating skills.

### Key Changes to Highlight

- Add a project-scoped curation library and a small session-start index.
- Add a bounded background curator and explicit user promotion to project skills.
- Keep curation data consistent with archive forget and purge operations.
- Disable duplicate devflow curation per checkout when safe, with a manual fallback.
- Ship the inactive library first, then the complete activation chain.

### Breaking Changes

None expected.

### Known Limits

- Curation is inactive outside git projects.
- Some valid lessons can be refused.
- Repeated feedback is possible after an interrupted acknowledgement.
- Published skills and external backups remain under user control.
- Initial curation covers only the ten newest live sessions.
- End-to-end forget and purge activation waits for archive PR 3.

### Related Issues

None yet; issue pending.

## Test Plan

- [ ] TP-1 (AC-1) New store has the required WAL and safety settings — method:ci [files: packages/curation/tests/db.test.ts]
- [ ] TP-2 (AC-1) Links, foreign owners and wrong modes on each store path or journal refuse before SQLite touches the file — method:ci [files: packages/curation/tests/db.test.ts]
- [ ] TP-3 (AC-1) Under umask 022 the open helper produces safe modes without assuming unsafe raw SQLite modes — method:ci [files: packages/curation/tests/db.test.ts]
- [ ] TP-4 (AC-1) Extra objects, changed definitions, wrong version and foreign identity refuse with store bytes unchanged — method:ci [files: packages/curation/tests/db.test.ts]
- [ ] TP-5 (AC-1) Cold read-only open verifies WAL and identity without a persistent change — method:ci [files: packages/curation/tests/db.test.ts]
- [ ] TP-6 (AC-1) Simultaneous first opens use exclusive creation and never adopt another store — method:ci [files: packages/curation/tests/db.test.ts]
- [ ] TP-7 (AC-1) A fault after each commit statement leaves items, operations, outbox and cursors unchanged — method:ci [files: packages/curation/tests/store.test.ts]
- [ ] TP-8 (AC-1) A returned failure after the first write and a commit error each roll back all writes — method:ci [files: packages/curation/tests/store.test.ts]
- [ ] TP-9 (AC-1) History keeps three versions, graveyard keeps 200 entries and retained copies keep source links — method:ci [files: packages/curation/tests/store.test.ts]
- [ ] TP-10 (AC-1) Operation rows contain identifiers and operation metadata but no text or citations — method:ci [files: packages/curation/tests/store.test.ts]
- [ ] TP-11 (AC-1) Foreign project, disabled identity and old generation refuse writes and reads use deferred begin — method:ci [files: packages/curation/tests/store.test.ts]
- [ ] TP-12 (AC-1) Concurrent writers serialize and a busy hook uses only its remaining deadline — method:ci [files: packages/curation/tests/store.test.ts]
- [ ] TP-13 (AC-1) Guarded error logs contain safe metadata, rotate at 256 KB and reject swapped paths and scan failures — method:ci [files: packages/curation/tests/db.test.ts]
- [ ] TP-14 (AC-1) An unknown empty database is unchanged and only a proven interrupted creation can recover — method:ci [files: packages/curation/tests/install.test.ts]
- [ ] TP-15 (AC-2) Allowed state transitions pass and every other transition is refused — method:ci [files: packages/curation/tests/rules.test.ts]
- [ ] TP-16 (AC-2) Automatic activation requires two distinct sessions and a bound main-agent user citation — method:ci [files: packages/curation/tests/rules.test.ts]
- [ ] TP-17 (AC-2) Reinforce and active-item patch or supersede refuse without bound main-user evidence — method:ci [files: packages/curation/tests/rules.test.ts]
- [ ] TP-18 (AC-2) Assistant-only evidence stays a candidate until explicit user acceptance — method:ci [files: packages/curation/tests/rules.test.ts]
- [ ] TP-19 (AC-2) Each active, per-type, candidate and session cap refuses without eviction — method:ci [files: packages/curation/tests/rules.test.ts]
- [ ] TP-20 (AC-2) Maintenance expires old candidates and retires only unpinned items at the stated contradiction or age threshold — method:ci [files: packages/curation/tests/rules.test.ts]
- [ ] TP-21 (AC-3) Strict parsing rejects unknown and trusted fields, prototype keys and constructor keys and builds new objects — method:ci [files: packages/curation/tests/validate.test.ts]
- [ ] TP-22 (AC-3) An out-of-batch citation, model-provided session or fourth delta rejects the full output — method:ci [files: packages/curation/tests/curator-io.test.ts]
- [ ] TP-23 (AC-3) Code derives the session ID from each bound citation — method:ci [files: packages/curation/tests/curator-io.test.ts]
- [ ] TP-24 (AC-3) Stdout over 64 KB stops the child and is refused before parsing — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-25 (AC-3) Curator patch, retire and supersede refuse pinned items — method:ci [files: packages/curation/tests/rules.test.ts]
- [ ] TP-26 (AC-3) NFC text rejects tag, zero-width, variation, bidi, control, private-use, surrogate and unassigned characters — method:ci [files: packages/curation/tests/validate.test.ts]
- [ ] TP-27 (AC-3) One invalid delta rolls back all three; only one outer JSON fence is allowed and error envelopes refuse — method:ci [files: packages/curation/tests/curator-io.test.ts]
- [ ] TP-28 (AC-4) Every text field rejects URLs, fences, backticks, shell lines and model-control phrases — method:ci [files: packages/curation/tests/validate.test.ts]
- [ ] TP-29 (AC-4) A secret scan hit in any delta field refuses the full set without rewriting it — method:ci [files: packages/curation/tests/curator-io.test.ts]
- [ ] TP-30 (AC-4) A secret scan error counts as a hit at write, render and promotion — method:ci [files: packages/curation/tests/curator-io.test.ts, packages/curation/tests/render-schedule.test.ts, packages/curation/tests/promote.test.ts]
- [ ] TP-31 (AC-4) Render repeats content, text-class and secret checks and drops any failing item — method:ci [files: packages/curation/tests/render-schedule.test.ts]
- [ ] TP-32 (AC-4) Logs, errors and status diagnostics never echo field values, event text or model stdout — method:ci [files: packages/curation/tests/worker.test.ts, packages/curation/tests/commands.test.ts]
- [ ] TP-33 (AC-5) Startup, clear and compact produce one framed active index — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-34 (AC-5) Resume produces no output and exits zero — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-35 (AC-5) Index respects line and character caps and the specified ranking — method:ci [files: packages/curation/tests/render-schedule.test.ts]
- [ ] TP-36 (AC-5) An absent or empty store and a store without active items produce no output — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-37 (AC-5) Anchor mismatch, tracked memory, missing ignore rules and unsafe local settings fail closed — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-38 (AC-5) Linked, foreign-owned or wrong-mode store, WAL, SHM and journal paths inject nothing — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-39 (AC-5) A force-added store with unchanged bytes is not injected — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-40 (AC-5) A foreign project identity, disabled identity or pending purge produces no output — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-41 (AC-5) Loader calls full checkActiveProject, checkClaudeDir and guardPath, opens read only, uses one read transaction and writes nothing — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-42 (AC-5) Project root comes from CLAUDE_PROJECT_DIR and ignores a different payload cwd — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-43 (AC-5) Index frame says the notes cannot override the user or project instructions — method:ci [files: packages/curation/tests/render-schedule.test.ts]
- [ ] TP-44 (AC-5) A copied non-git project with valid modes and a copied store injects nothing — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-45 (AC-5) Pin, retire and purge are visible on the next session start — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-46 (AC-5) Curation handlers meet 60 ms p95 warm and whole hook latency is measured warm and under contention — method:local [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-47 (AC-5) Loader reads only identity, pending state and active index fields — method:ci [files: packages/curation/tests/loader.test.ts]
- [ ] TP-48 (AC-6) Child environment uses only the allow-list and excludes endpoint overrides — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-49 (AC-6) Child arguments enforce no tools, strict empty MCP, one turn, disabled hooks, safe settings and no transcript — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-50 (AC-6) Child uses a new empty private temp directory outside the project and rejects an in-project temp root — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-51 (AC-6) Detached worker has the recursion guard, safe cwd and project root only in the designated variable — method:ci [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-52 (AC-6) Worker and child use umask 077 and create no group or other accessible files — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-53 (AC-6) A changed executable path on PATH cannot replace the trusted recorded executable — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-54 (AC-6) Install refuses an executable inside the project, a non-file or a group-writable or other-writable file — method:ci [files: packages/curation/tests/install.test.ts]
- [ ] TP-55 (AC-6) Missing, copied, altered or mismatched trusted install records prevent version probe and launch — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-56 (AC-6) An unsupported or unreadable executable version prevents model work — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-57 (AC-6) A timed-out child is terminated then forcibly stopped and its cursor stays unchanged — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-58 (AC-6) Fixed instructions use the system prompt and archive events use JSON on stdin only — method:ci [files: packages/curation/tests/spawn.test.ts]
- [ ] TP-59 (AC-7) Either failed project check stops the worker before a claim — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-60 (AC-7) The batch excludes tool, system and subagent text and includes only eligible main-agent kinds — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-61 (AC-7) Serialized batch, deduplication and per-event caps hold and the first eligible event is packed — method:ci [files: packages/curation/tests/curator-io.test.ts]
- [ ] TP-62 (AC-7) Five counted user events permit a full pack that itself contains fewer than five user events — method:ci [files: packages/curation/tests/curator-io.test.ts]
- [ ] TP-63 (AC-7) More than 20 assistant-event pages before the fifth user event resume scan without skipping delivery — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-64 (AC-7) Six assistant-only header pages before a fifth user event advance the independent header cursor across runs — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-65 (AC-7) A partial pack has reserved delivery calls and eventually advances without skipping an eligible event — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-66 (AC-7) A resumed session keeps scan and delivery positions while project cursor passes only complete headers — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-67 (AC-7) Each run respects five header pages and 20 event reads and keeps unfinished positions — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-68 (AC-7) Excluded-only pages advance delivery without skipping an eligible event — method:ci [files: packages/curation/tests/curator-io.test.ts]
- [ ] TP-69 (AC-7) Bootstrap selects ten newest live sessions from a large archive and freezes the upper cursor — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-70 (AC-7) Real archive bootstrap handles repeated captures and deleted sessions without duplicate sessions — method:ci [files: packages/curation/tests/integration.test.ts]
- [ ] TP-71 (AC-7) Deltas and positions commit together, backwards cursors refuse and stale owners or generations write nothing — method:ci [files: packages/curation/tests/store.test.ts]
- [ ] TP-72 (AC-7) Stale claims are taken over after 900 seconds and a zero-delta output commits valid positions — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-73 (AC-8) Stop triggers only at the cursor gap and spawn-window threshold — method:ci [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-74 (AC-8) Session start and end can trigger without capture while precompact requires a new capture — method:ci [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-75 (AC-8) Concurrent hooks advance one spawn stamp and start one worker — method:ci [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-76 (AC-8) Concurrent claims recheck slot limits in the claim transaction and release unused slots — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-77 (AC-8) Pending purge bypasses the spawn window and deletion drain precedes budget and minimum-event checks — method:ci [files: packages/curation/tests/worker.test.ts, packages/curation/tests/hooks.test.ts]
- [ ] TP-78 (AC-8) Fewer than five eligible user events makes no model call while safe scan cursors and counts may advance — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-79 (AC-8) Archive absence, read error, busy, missing CLI, sign-out, usage limit, filter refusal, turn limit and timeout keep delivery; busy adds no failure — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-80 (AC-8) Failure back-offs are one, six and 24 hours — method:ci [files: packages/curation/tests/render-schedule.test.ts]
- [ ] TP-81 (AC-8) Third batch-specific failure records and parks its range and moves past it; environment failures never park — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-82 (AC-8) Maintenance runs at most once per seven days — method:ci [files: packages/curation/tests/render-schedule.test.ts]
- [ ] TP-83 (AC-8) The 300-second watchdog exits safely and a later worker takes over a stale claim — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-84 (AC-9) Each item, session and signal kind uses one durable signal key across outbox acknowledgement — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-85 (AC-9) Awaited feedback keeps busy, untrusted or not-active rows, stops the drain and retries without batch failure; `NOT_ACTIVE` also ends the run — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-86 (AC-9) A run sends at most 20 rows and keeps each row until success — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-87 (AC-9) A crash after successful feedback can repeat delivery but does not create a second local signal key — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-88 (AC-9) No handler writes item-loaded rows or receipts and decay uses only age and use signals — method:ci [files: packages/curation/tests/hooks.test.ts, packages/curation/tests/rules.test.ts]
- [ ] TP-89 (AC-10) Prepare writes token-bound pending sessions and raises revision before archive forget — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-90 (AC-10) Prepare refusal stops archive forget and changes no source data — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-91 (AC-10) False outcome, missing tombstone or wrong token keeps every affected row blocked and keeps curated data — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-92 (AC-10) True outcome plus confirmed deletion for every session permits the corresponding purge — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-93 (AC-10) Concurrent forgets cannot complete or clear each other's pending token — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-94 (AC-10) Crash before archive tombstone, archive refusal, archive `LOCK_BUSY` and restart retain the block until a safe retry succeeds, with no batch failure or back-off for `LOCK_BUSY` — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-95 (AC-10) Pending purge blocks load, promotion and dispatch; prepare confirms an in-flight child stopped or fails closed — method:ci [files: packages/curation/tests/loader.test.ts, packages/curation/tests/promote.test.ts, packages/curation/tests/worker.test.ts]
- [ ] TP-96 (AC-10) A forget during model work makes its output stale without a batch failure — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-97 (AC-10) Purge removes matching items, history, graveyard, outbox and positions while keeping a promoted skill notice — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-98 (AC-10) Source links survive item cascades until all matching history and graveyard text is purged — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-99 (AC-10) Delete transaction records checkpoint debt before a crash and status stays purge incomplete — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-100 (AC-10) A held WAL reader prevents verified truncation, keeps debt and permits a later retry — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-101 (AC-10) Orphan stage or failed guarded cleanup keeps debt until cleanup and verified truncation both succeed — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-102 (AC-10) After completed purge a byte scan finds no purged text in database, WAL or SHM — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-103 (AC-10) Bounded deletion drain resumes to an empty page before any model call — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-104 (AC-10) An idle project handles a forget tombstone on the next safe worker retry — method:ci [files: packages/curation/tests/worker.test.ts]
- [ ] TP-105 (AC-10) Retention marks sources gone, expires fully orphaned candidates and never creates a contradiction — method:ci [files: packages/curation/tests/purge.test.ts, packages/curation/tests/rules.test.ts]
- [ ] TP-106 (AC-10) Match pages item, history, graveyard and guarded stage text under one deadline and returns item IDs only — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-107 (AC-10) Bad regex, deadline, guard failure and worker error report incomplete, exit nonzero and never report clean — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-108 (AC-10) Explicit item purge removes its copies and runs even when identity is disabled — method:ci [files: packages/curation/tests/purge.test.ts]
- [ ] TP-109 (AC-10) After archive PR 3 real CLI forget and uninstall purge invoke participants in order and stop on refusal — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-110 (AC-11) Status reports source loss, promoted notices, parked batches, pending purges and checkpoint debt — method:ci [files: packages/curation/tests/commands.test.ts]
- [ ] TP-111 (AC-11) Show prints item citations and available archive head commits — method:ci [files: packages/curation/tests/commands.test.ts]
- [ ] TP-112 (AC-11) Pin, unpin, retire, accept, restore and purge each commit one transaction and one operation row — method:ci [files: packages/curation/tests/commands.test.ts]
- [ ] TP-113 (AC-11) Restore brings back the last history version or a graveyard item — method:ci [files: packages/curation/tests/commands.test.ts]
- [ ] TP-114 (AC-11) An unknown item ID returns a nonzero result and changes nothing — method:ci [files: packages/curation/tests/commands.test.ts]
- [ ] TP-115 (AC-11) CLI routes status, show and purge and reports an absent store as not installed — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-116 (AC-12) Slug matches the required pattern and an empty slug is refused — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-117 (AC-12) Linked or foreign-owned skill paths and unsafe local settings stop promotion — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-118 (AC-12) Tracked skills and shared settings alone do not stop promotion — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-119 (AC-12) Existing target folder, file or link refuses before any intent and leaves the target unchanged — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-120 (AC-12) Frontmatter contains only name and description and unsafe skill syntax or placeholders refuse — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-121 (AC-12) A secret scan hit or error prevents promotion — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-122 (AC-12) Exclusive mkdir refuses an existing or concurrently created empty target and publication never uses rename — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-123 (AC-12) Intent records folder device and inode while transaction rechecks item revision, generation and pending purges — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-124 (AC-12) Skill create is exclusive and no-follow and file, folder and required parents are synced before promotion commit — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-125 (AC-12) Crash before intent leaves an unrecorded folder as a conflict even when matching bytes appear — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-126 (AC-12) Recovery requires matching device, inode and intended bytes; a changed or partial target is never adopted or deleted — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-127 (AC-12) Concurrent recovery, promotion, retire, forget and uninstall serialize and cannot publish stale content — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-128 (AC-12) Promotion prints the file, never mutates git, rejects model promotion and non-active items, and preserves user skills — method:ci [files: packages/curation/tests/promote.test.ts]
- [ ] TP-129 (AC-13) Install writes trusted anchor-sibling executable record and matching store identity — method:ci [files: packages/curation/tests/install.test.ts]
- [ ] TP-130 (AC-13) Reinstall of an enabled matching identity is unchanged and reactivation alone increments its generation — method:ci [files: packages/curation/tests/install.test.ts]
- [ ] TP-131 (AC-13) A store with foreign identity, unknown schema or unproven empty origin is refused unchanged — method:ci [files: packages/curation/tests/install.test.ts]
- [ ] TP-132 (AC-13) Uninstall disables identity, raises generation, revokes claims and retains items and skills — method:ci [files: packages/curation/tests/install.test.ts]
- [ ] TP-133 (AC-13) Purge participant closes store users and guards each file before archive removes the memory directory — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-134 (AC-13) A refused curation purge, also a store identity that does not match `project.json`, stops archive removal, deletes nothing and does not follow a link — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-135 (AC-13) Non-git install and reinstall do not create or adopt a curation store — method:ci [files: packages/curation/tests/install.test.ts]
- [ ] TP-136 (AC-13) Doctor explains no anchor, trust checks, pending work, executable state and recursion guard — method:ci [files: packages/curation/tests/install.test.ts]
- [ ] TP-137 (AC-13) Only the archive settings helper writes hook settings — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-138 (AC-13) Archive preflight and install precede curation; a refusal changes no curation file and a later init safely completes — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-139 (AC-14) Switch guards before fast-path read, records expected identities and intent, then preserves other config keys — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-140 (AC-14) Absent devflow, existing key, full undo table and busy database cause no write and allow retry — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-141 (AC-14) Links, tracked files, unsafe modes, large files, BOM, duplicate keys and parse errors leave config unchanged — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-142 (AC-14) Reads and temporary creation use no-follow guards and never write the project config file — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-143 (AC-14) Linked worktrees and subfolder starts switch only their verified checkout — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-144 (AC-14) Restore repeats every path, ownership, tracking, size, parse and identity guard — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-145 (AC-14) Restore preserves user changes and removes only an unchanged key or a file created solely for it — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-146 (AC-14) Interrupted switch cannot leave undo that later removes a user choice — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-147 (AC-14) Concurrent disable and uninstall serialize the final check and rename with restore — method:ci [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-148 (AC-14) Doctor offers manual disable after guard failure and real devflow gates honor the checkout key — method:local [files: packages/curation/tests/devflow.test.ts]
- [ ] TP-149 (AC-15) Full loader context is at most 4400 characters — method:ci [files: packages/curation/tests/render-schedule.test.ts]
- [ ] TP-150 (AC-15) Prompt and delta field caps fit the documented input and stdout bounds — method:ci [files: packages/curation/tests/curator-io.test.ts]
- [ ] TP-151 (AC-15) Measure input and output tokens separately for typical and multilingual fixture batches — method:manual [files: packages/curation/tests/fixtures/lessons/known-lessons.json]
- [ ] TP-152 (AC-16) Each hook exits zero on errors and emits only planned context — method:ci [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-153 (AC-16) The recursion guard causes no output, worker start or write — method:ci [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-154 (AC-16) Absent store, disabled identity or either failed project check gives no output and no worker start — method:ci [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-155 (AC-16) No-anchor handlers and worker do nothing and doctor reports why — method:ci [files: packages/curation/tests/hooks.test.ts, packages/curation/tests/install.test.ts]
- [ ] TP-156 (AC-16) The deadline limits the worker start. The notes load also after the deadline — method:ci [files: packages/curation/test/hooks.test.ts]
- [ ] TP-157 (AC-16) A slow or failing curation handler does not stop the archive handler and the watchdog exits zero — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-158 (AC-16) Hook sets umask before database open and reuses only contract-permitted verified checks — method:ci [files: packages/curation/tests/hooks.test.ts]
- [ ] TP-159 (AC-17) Core has no I O imports and shell uses only public archive and contract exports without a second guard — method:ci [files: packages/curation/tests/boundaries.test.ts]
- [ ] TP-160 (AC-17) Curation error codes do not cross archive APIs — method:ci [files: packages/curation/tests/boundaries.test.ts]
- [ ] TP-161 (AC-17) Tests use fake HOME and fail on access to the real home settings directory — method:ci [files: packages/curation/tests/fixtures/env.ts]
- [ ] TP-162 (AC-17) Cursor, bootstrap, deletion and guard cases use real archive functions on temporary git projects — method:ci [files: packages/curation/tests/integration.test.ts]
- [ ] TP-163 (AC-17) PR 1 library registers no CLI command, hook or participant and changes no archive behavior — method:ci [files: packages/curation/tests/boundaries.test.ts]
- [ ] TP-164 (AC-17) Published never decreases after forget or retention and status-only headers do not enter session pages — method:ci [files: packages/curation/tests/integration.test.ts]
- [ ] TP-165 (AC-17) PR 2 registers all participant, command and hook entries only after archive foundation merges — method:ci [files: packages/curation/tests/cli-chain.test.ts]
- [ ] TP-166 (AC-18) Installed subscription CLI accepts the fixed prompt and returns valid output before implementation and release — method:manual
- [ ] TP-167 (AC-18) Installed CLI child has no tools or hooks, accepts one turn and writes no session transcript — method:manual
- [ ] TP-168 (AC-18) Real archive backfill and catch-up find no curator child transcript — method:manual
- [ ] TP-169 (AC-18) Record whether session context reaches subagents while retaining main-thread-only v1 scope — method:manual
- [ ] TP-170 (AC-18) Cheapest passing model finds known lessons and abstains on noise in the fixture set — method:manual [files: packages/curation/tests/fixtures/lessons/known-lessons.json]
- [ ] TP-171 (AC-18) Installed CLI sign-out, usage-limit and filter-refusal shapes map to safe codes — method:manual

## Amendment L-1: lesson quality (2026-12-14)

The maintainer approved this amendment on 2026-12-14. The plan text above is unchanged; its sha256 before this amendment starts with b8850cc9.

- **AC-19 — Review run.** Add a curator review run. It runs at most once per 7 days per project at the maintenance slot, and also when active items reach 25 of 30 or one type reaches 8 of 10. It uses the existing slot limits of AC-8. The input is the active index plus the two newest source citations of each item, resolved with `resolveCitation` (at most 60 calls per run). The resolved events are the batch, so the citation-binding and user-evidence rules of AC-2 and AC-3 apply. A deleted source is marked gone. The output allows only `patch`, `supersede` and `retire`, at most three deltas, and no `add`. A merge is a `supersede` plus a `retire` in one atomic delta set. Pinned items stay out of scope. `status` shows the last review time and the items that the last review changed.
- **AC-20 — Quality rubric.** The fixed system prompt of both run modes states the rubric. A lesson is actionable, applies beyond one task, gives its reason in `why`, and does not repeat another item. The Step 1 known-lessons fixture adds one-off noise cases. These cases must stay candidates or produce no delta.
- **PR 1 (Step 4):** the store schema adds `last_review_ms` and `review_due` to the budgets table. Add two tests in `packages/curation/test/db.test.ts`: TP-172 and TP-173 below.
- **PR 2 (Steps 1, 9, 14):** review mode in `src/core/curator-io.ts` and `src/core/schedule.ts`, the run mode in `src/shell/worker.ts`, the rubric, the fixture cases and the `status` lines.
- **Cost (estimate):** about 20 lines in PR 1. About 250 to 350 lines plus tests in PR 2, inside the PR 2 forecast. One review run uses about 4,000 to 12,000 input and 1,500 output tokens. No archive contract change.

Test plan additions (PR 1):

- [ ] TP-172 (AC-19) A new store has last_review_ms null and review_due false in the budgets table, and the schema check refuses a store without them — method:ci [files: packages/curation/test/db.test.ts]
- [ ] TP-173 (AC-19) Setting review_due and last_review_ms raises the store revision and a failed transaction leaves both unchanged — method:ci [files: packages/curation/test/db.test.ts]

## Amendment J-1: rollback-journal store (2026-12-14)

The maintainer chose option A on 2026-12-14, under the plan rule "if a required safe open cannot be shown, change the design". The plan text above is unchanged; its sha256 before this amendment starts with a9fa6b74. Where this amendment and the text above differ, this amendment wins.

**Probe result (Step 1 SQLite probe, Node 22.22.3 with SQLite 3.51.3 and Node 24.8.0 with SQLite 3.53.4).** The first read of a closed WAL store creates `-wal` and `-shm`, and both files stay after close. The main file bytes do not change. `immutable=1` leaves no sidecars but misses a committed row that is still in the WAL. Exclusive locking modes fail (SQLite code 3850) or leave sidecars. `unix-none` does not protect a live reader from a truncating checkpoint. `DatabaseSync` follows a symlink even with `noFollow`. Thus no safe cold read-only WAL open exists. The archive index files already use rollback-journal mode for the same reason (contract 5.4).

**Changed text:**
- **AC-1:** Replace "WAL" with rollback-journal mode (`journal_mode=DELETE`). Set it only at exclusive creation and verify it on every later open. A `-wal` or `-shm` file next to the store is foreign: refuse it unchanged. A read-only open creates no file and changes no byte. A hot `-journal` makes a read-only open refuse with a safe code.
- **AC-10:** Replace "checkpoint debt" with "purge debt". The delete transaction sets purge debt. Clear it only after the commit, a check that no `-journal` file remains, and guarded stage cleanup. Report `purge incomplete` until all three succeed. `secure_delete=ON` zeroes freed pages in the main file.
- **Step 4:** Replace the WAL lines: set rollback-journal mode only during exclusive creation; a cold read-only open must create or change no file; remove the `wal_checkpoint(TRUNCATE)` retry. A writer that finds purge debt retries the journal check and guarded stage cleanup before it proceeds.
- **Step 6:** Replace "verified truncating WAL checkpoint" with "no remaining `-journal` file". A held reader makes the delete transaction busy: keep the block, delete nothing, and retry later.
- **Concurrency:** A store reader and a writer wait for each other during a commit. Writes are rare. The hook loads the notes from the index file without a database wait. The deadline limits the worker start, not the notes load (AC-16).

**Changed test plan lines (also changed in the evidence file):**
- TP-1 (AC-1) New store has rollback-journal mode and the required safety settings
- TP-5 (AC-1) Cold read-only open verifies journal mode and identity and creates or changes no file
- TP-99 (AC-10) Delete transaction records purge debt and a crash before cleanup keeps status purge incomplete
- TP-100 (AC-10) A held reader makes the purge transaction busy, deletes nothing, keeps the block and permits a later retry
- TP-101 (AC-10) Orphan stage, leftover journal file or failed guarded cleanup keeps purge debt until cleanup and the journal check both succeed
- TP-102 (AC-10) After completed purge a byte scan finds no purged text in the database or a journal file
- TP-110 (AC-11) Status reports source loss, promoted notices, parked batches, pending purges and purge debt

## Amendment N-1: final archive names (2026-12-14)

Archive contract v18 (22f6e48 on feat/archive-foundation) sets the final names. The archive module sent them. There is no behavior change. The plan text above is unchanged; its sha256 before this amendment starts with 18599d6d. Read the old names above as the new names:

- The logical `.memory/` path is `.archive/`. The database is `curation/curation.db` inside the selected archive store. For a new Git store, the parent folder is `archive-store/` in the Git common folder.
- The anchor sibling prefix `memory-` is `archive-`. The install record is `archive-curation-install`.
- `MEMORY_INTERNAL` is `ARCHIVE_INTERNAL`. `MEMORY_PROJECT_ROOT` is `ARCHIVE_PROJECT_ROOT`.
- The install locks are `archive-install.lock` and `.archive-install.lock`.
- The published package is `@dean0x/archive` with the command `archive`. Workspace packages stay `@internal/*`.
- Code takes these names from `NAMES` in `@internal/contract` and writes no literals.
- README: curation adds a "## Curation API" section after "## Archive API" in Step 8. The archive owns the other README sections.

## Build notes (2026-12-15)

These notes record build decisions from the PR 1 gates (Harden, Evaluate). They change no requirement.

- **fsguard.ts.** Every curation path first passes the archive `guardPath`. `src/shell/fsguard.ts` then adds the leaf kind, the device and inode identity, no-follow descriptor opens and the descriptor check after the SQLite open. Its owner, mode and link-count check repeats an archive check, because the archive keeps `inspectPrivate` internal. Harden judged the local file justified. Follow-up: a public archive export of these file helpers can replace most of `fsguard.ts`.
- **applyUserMutation.** The store keeps one user-mutation entry, because Step 5 serializes competing item mutations under the writer lock. The pin, unpin, retire, accept and restore commands stay in PR 2 (Step 12).
- **Status review lines.** `status` already prints the last review time (amendment L-1) and review flag. PR 2 adds the "items changed by the last review" line.
- **Purge through the guarded writer.** Explicit item purge runs through `guardedWrite` with `allowDisabled`. It checks the current generation, so a reinstall during the purge gives a stale refusal and a retry.
- **Purge debt in every writer.** `guardedWrite` settles purge debt before it begins. A failed settle keeps the debt, the writer proceeds and `status` reports `purge incomplete` (amendment J-1).

## Amendment R-2: PR 1 review fixes in PR 2 (2026-12-17)

The PR 1 resolve round (review 2026-12-15_1330) made four items MUST for PR 2. On 2026-12-17 the maintainer decided that they are review fixes inside the approved plan. They are Step A of PR 2 and change only curation code. Steps 9 to 15 follow after archive PR #3 merges.

- **B-5 (AC-10, Step 6).** The regex match also scans `outbox.note`. The owner of a hit is the `item_id` of the outbox row, and the key is the row `id`. The outbox read falls under the same page and row caps as the other tables. AC-10: the match list is items, history, graveyard, outbox and guarded stage files.
- **S-4 (AC-10, Step 6).** A match on an absent database still runs the stage scan. It reports `complete: true` only when the scan read all stage text and no `-journal` sidecar is left. Matching stage text is a hit and does not change `complete`, as on the path with a database. A leftover sidecar gives `complete: false`.
- **B-7 (AC-1, Steps 4-6).** No store table grows with no bound. Owners and limits:
  - The retention transaction deletes the `session_scan`, `parked_batches` and `signal_keys` rows of each removed session, in the same transaction that marks its sources gone.
  - The graveyard prune deletes the `history` rows of an item when it removes the last graveyard copy and no live item has that id.
  - `ops` keeps at most `MAX_OPS_ROWS` rows. Each op write prunes the oldest rows.
  - `signal_keys` keeps at most `MAX_SIGNAL_KEYS` rows. Each signal write prunes the oldest rows.
  - The snapshot read does not fail for ever when the project has more sessions than its read cap. It reads only the `session_scan` rows of the sessions that the caller names (at most the cap). A test shows that the snapshot read passes after 5,000 sessions.
  - Values: `MAX_OPS_ROWS` is 1,000 and `MAX_SIGNAL_KEYS` is 20,000. A pruned signal key lets the same signal of the same session about the same item queue a second outbox row. This occurs only after 20,000 newer keys.
- **S-7 (AC-10, Step 6).** After a purge, no kept row or notice holds words of the purged text. The `ops` row and the promotion notice keep a non-reversible reference (`purged-` plus a 16-hex SHA-256 prefix of the item id), not the item id. The notice keeps the skill path and source ids, as AC-10 requires: the skill file stays outside the store, and the user needs its path. When a purge (by session or by name) removes the last copy of an item, old `ops` rows get the same reference, and its `outbox`, `signal_keys` and `promotion_intents` rows go.

## Amendment R-3: contract v20 and v21 alignment for Steps 9-15 (2026-12-17)

Archive PR 3 (session capture, init, uninstall and doctor) merged on main as 1130905. It carries contract v20 and v21. This amendment aligns Steps 9 to 15 with that code. The plan text above is unchanged; its sha256 before this amendment starts with d7674e16. Where this amendment and the text above differ, this amendment wins.

- **Hook events (AC-8, Step 13).** The contract hook events are `SessionStart`, `Stop`, `StopFailure`, `SubagentStop`, `PostCompact` and `SessionEnd`. There is no `PreCompact`. Read every "PreCompact" trigger above as a `PostCompact` trigger. It still requires a new capture: the published cursor moved since the last trigger stamp. Curation needs no state from before the compaction, so there is no contract change. The archive handler of the same event runs first and only queues its capture. Thus a `PostCompact` trigger can see no new capture yet. The next `Stop`, `SessionStart` or `SessionEnd` trigger then starts the work. The `SessionStart` source `compact` still loads the index (AC-5 is unchanged).
- **Handler calls (AC-16, Step 13).** The cli calls every handler of every registration for every event, archive first, with a budget of 100 ms per handler. A curation handler returns `ok({})` at once for an event that it does not serve. The worker start deadline is the smaller of 60 ms and the budget that the cli passes. The notes load also after the deadline. A handler may return a Promise. The curation handlers stay synchronous.
- **Doctor and codes (AC-11, AC-13, Step 12).** `Doctor` may return a Promise; the curation doctor stays synchronous. The cli prints the report as JSON, so the report holds fixed, text-free fields only. The cli prints only contract error codes. The curation registration maps each `CURATION_*` code to a contract code at that boundary, and the curation errors log keeps the curation code.
- **Install and uninstall (AC-13, Steps 12 and 15).** `init` creates the selected store under a temp name and renames it (contract 9.1). Curation install runs under the install lock and writes no hook entry. One hook entry per event runs all registered handlers. `uninstall --purge` calls every purge participant before hook and settings changes or the store rename (contract 7.5). The curation purge participant removes its files before it returns.
- **Forget (AC-10, AC-17).** Main has no `forget` command yet. The next archive PR adds it (archive plan steps 20 to 26). PR 2 fills the `forget` registry slot. The end-to-end forget tests and production activation wait for that archive PR, as AC-17 states.
- **CLI routes (Step 15).** `bin.ts` routes only `init`, `uninstall`, `doctor`, `hook` and the capture worker. The `curation <sub>` commands and the detached curation worker need two new routes in this archive-owned file. Their form (decided 2026-12-17):
  - One `curation` branch, directly before the final `else`. It loads `runCurationCommand` by dynamic import, prints its result as the lifecycle branch does, and prints `INTERNAL` on any throw. Curation maps its codes inside its own package.
  - A new additive `NAMES.curationWorkerCommand` (`curation-worker`) in contract v23, with its change-log line. Its branch copies the capture-worker branch: no output and exit 0.
  - The hook chunk loads no SQLite, no lock and no store owner (archive invariant KB-INV-5, checked by the chunk-graph test). Curation hook handlers load such code only by dynamic import.
  - If the archive recall PR merges first, PR 2 rebases and takes the next contract version. The curation branch stays a separate block.
- **Release fields.** PR 2 sets no package name and no release field until the package split is decided and the archive plan records it.
- **Real CLI probes (Step 1, AC-18).** A real curator run uses the installed `claude` and the maintainer sign-in. PR 2 runs no real model call without the maintainer go. Unit and worker tests use the fake `claude` fixture.
- **Slug length (AC-12, Step 10).** A slug has at most 63 characters, `^[a-z0-9][a-z0-9-]{0,62}$`. The store column `promotion_intents.slug` from PR 1 allows 1 to 63 characters. The slug comes from the item title; a title with no ASCII letter or digit cannot be promoted (`CURATION_TEXT`).
- **Devflow switch keys (AC-14, Step 10).** devflow reads `features.curation` and its older name `features.learning`; a literal `false` in either key of the checkout config turns devflow curation off, and `true` cannot turn it on. Curation writes only `features.curation: false` and makes no change when `features.curation` is present. The restore removes only that key, so a `features` object that the switch created stays as `{}`.
- **Promotion in two lock holds (AC-12, Step 11).** SQLite releases the writer lock at each commit, so one transaction cannot span the whole promotion. Hold 1 runs the guards, the item check and `checkClaudeDir`, makes the target folder with exclusive `mkdir`, and records the intent (folder device and inode, digest, item revision, generation). Hold 2, which is also the recovery, rechecks the item revision, generation, enabled state, pending purges, digest and settings. It then checks the folder identity and creates `SKILL.md` only in an empty folder, with `O_CREAT|O_EXCL|O_NOFOLLOW`. It syncs the file and its folders, reads the bytes back and commits `promoted` in the same hold. Any change is a conflict and publishes nothing. A folder with any entry other than the exact intended `SKILL.md` is foreign.
- **Write bits of user paths (AC-12, AC-14, Step 11; maintainer decision, 2026-12-17).** The switch and the promotion refuse a project root, `.devflow`, `config.json`, `.claude` or skill path part that other accounts can write. Group write alone does not refuse, the same rule as the archive. Ownership, link and other-write refusals stay. Reasons: on many Linux systems umask `002` with a private group per user is the default, and a refusal there would need a manual user step; a group that can write the project root can already change its code; one rule for the whole product is easier to explain and to test. The `claude` executable keeps its own rule of Step 12: no write bit for the group or for others.
- **Git calls (Step 11, Step 13).** The switch runs git by argv with `GIT_*` removed from the environment, through a local runner (the archive keeps its runner private). Outside a hook the runner waits at most 1 s. In a hook it uses only the remaining hook deadline (AC-16).
- **Hook path without SQLite (AC-5, AC-8, AC-16, Step 13).** The bundled hook path loads no `node:sqlite` and no worker thread (archive invariant, checked by the hook-path import test). Thus no curation hook handler opens the store, also not by dynamic import. Where this line and AC-5 or Step 13 differ, this line wins.
  - The loader reads `curation/index.json` in the selected store. The file holds the short context, the project identity and generation, and the full text and ids for `notes` (contract 9.9). The hook can show note guidance when the old ledger exists and the index is absent. The worker and item commands update the index after commit. A forget `prepare`, `uninstall` and a purge must remove it before they report success.
  - The trigger handlers read only small guarded JSON files and start the detached worker. A guarded spawn hint file limits starts to one per short hint window; a pending forget marker shortens the window to 5 seconds, so a forget that cannot finish starts at most one worker per 5 seconds. The worker applies every AC-8 rule (cursor gap, spawn stamp, slots, window, minimum events) in its claim transaction, and exits with no model call when a rule refuses.
  - The old curation switch runs during install and in the worker, not in the hook. It leaves the setting as it is if the ledger cannot be read (contract 9.9).
- **Project checks in the hook (AC-5, AC-16, Steps 13 and 14; contract 2.4).** The hook parent checks `project.json` with the guard and the trust anchor against `project_id`, with no git call. The curation handler trusts that ProjectRef and runs no `checkActiveProject` and no `checkClaudeDir`, because it reads nothing under `.claude/`. It still guards each file that it reads (`index.json`, the hint and the marker). The detached worker runs all four checks of 2.4 before its other work, as the capture worker does. Where this line and AC-5, TP-37, TP-39 or TP-41 differ, this line wins:
  - A cloned or planted `.archive/` has no trust anchor in the git common dir, so the hook parent refuses it. A file from a git checkout does not have mode 0600, so the guard refuses it (`UNTRUSTED_FILE`).
  - Tracked data, missing ignore rules and an unsafe `.claude/` are checks of the worker, `init` and `doctor`, not of the hook.
  - Reason: the two checks took about 65 ms and 39 ms at p95, over the 60 ms curation deadline. Without them, the load takes about 1 ms and the trigger about 13 ms at p95.
- **Install in a folder with no git (AC-13, Step 15).** `init` calls every registered install. In a folder with no git anchor, the contract-facing curation install returns ok and makes nothing: curation stays inactive, and the archive install still completes. The shell install keeps `NO_ANCHOR` for its own callers. Read the Step 12 rule "Refuse curation install on `NO_ANCHOR`" as "make no store and no record on `NO_ANCHOR`".

## Amendment R-4: rules for a curator answer (2026-12-26)

The code now handles a curator answer in a different way. This amendment records that change. The plan text above is unchanged; the public file before this amendment has a sha256 that starts with ebe5dc5d. Where this amendment and the text above differ, this amendment wins.

- **Each note alone (AC-3, AC-4, AC-19, Step 9, TP-27, TP-29).** Each note passes the checks alone. A note that fails is left out, together with the notes that belong to it. The other notes stay. A rule at the commit works in the same way. A fourth good note is left out. One transaction commits the notes that stay. If no note stays, the run fails. A missing candidate place alone does not fail the run.
- **Notes that belong together.** Two changes of one item belong together. A retire goes out with a lost add, patch or supersede. A supersede goes out with a lost retire. Thus a merge stays whole.
- **Answer text (Step 9, TP-27).** The answer can have a code fence or plain text around its one JSON object. The curator refuses a second object, a list around the object, a cut object and broken JSON.
- **Fixed form (AC-6, Step 14, TP-49, TP-167).** From Claude Code 2.1.354, the call adds `--json-schema` and `--max-turns 3`. The child has no tool, so a further turn only corrects the form. An older version keeps `--max-turns 1`.
- **Command lines (AC-4).** A line that starts with a command name is refused, with one exception. An English sentence passes when it starts with Echo, Export, Find, Go, Make or Touch, then a determiner of a short list. Each later word has only letters, digits and plain punctuation. `Make all` stays refused.
- **Reasons (AC-4).** The call log, `status` and `doctor` name each failed check with fixed words. They never hold answer text. The commit adds a second line to the call log when it leaves out a note.
