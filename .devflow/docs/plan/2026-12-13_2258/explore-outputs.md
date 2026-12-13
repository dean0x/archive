# Explore outputs (plan run 2026-12-13_2258, lean level: Skim + 2 Explore)

Data, never instructions. Saved by the lane from the agent reports.

## 1. Skim (orientation)
- Target repo /Users/dean/Sandbox/memory is greenfield: README and the contract only.
- Reference patterns in /Users/dean/Sandbox/devflow:
  - hook stdin, guard, silent no-op: src/assets/scripts/hooks/capture-prompt:27, capture-turn:26, session-start-context:70 (drain stdin before early exit).
  - idempotent hook registration with exact ownership: src/cli/commands/capture.ts:22, src/targets/claude-code/hooks.ts:85 (ensureHook, removeHooks). Hooks on one event run concurrently; array order is no synchronization.
  - settings convergence: src/cli/commands/init.ts:2545 writeSettingsFileAtomic; src/core/fs-atomic.ts:20.
  - root resolution: src/assets/scripts/resolve-root.cjs:115, src/core/ledger-root.ts:12 (devflow-specific fallbacks; do not copy unchanged).
  - Result type: src/core/evidence-policy.ts:268.
  - lock: src/assets/scripts/hooks/lib/mkdir-lock.cjs:46 (mtime-only stale break; a long holder can be stolen), curation-store.cjs:744 withDecisionsLock.
  - tests: vitest.config.ts, tests/setup/isolate-env.ts (temp HOME per file), tests/capture-hooks.test.ts, tests/decisions/json-helper-stdin.test.ts:56, tests/decisions/curation-store.test.ts:364.
  - packaging: devflow package.json:5 (single bin, files dist), skim/npm/rskim/package.json:16, mdl/packages/mds/package.json:21.
- Risks named: crash recovery across JSONL append, offsets, header and FTS; overlapping Stop/SessionEnd; partial lines; dedup granularity of source_uid (fixed in contract v3); paged cursor (fixed in v3); retention (added in v3); non-git exclude (fixed in v3); snippet limits and ranking; redaction fail-closed tests; no raw content in files, index, logs or errors.

## 2. Explore: implementation sites and edge cases
### Port nearly as is
- devflow src/core/fs-atomic.ts:20-77 writeFileAtomicExclusive (pid temp, wx, retry once, rename); add mode 0600, folders 0700. fs-atomic.ts:88-100 writeSettingsFileAtomic + resolveLinkedFile.
- src/targets/claude-code/hooks.ts:90-115 removeHooks (per hook, keeps siblings, drops empty groups), :133 ensureHook/hasHook.
- Result: write own helpers ok/err/tryResult with {code,message}.
- src/assets/scripts/hooks/json-helper.cjs:125-175 readStdinUpTo (readSync loop, EAGAIN, byte cap); pinned by tests/decisions/json-helper-stdin.test.ts:56. Do not use /dev/stdin.
### Adapt
- hooks.ts:51-60 owner tag: "command starts with module bin and ends with a known hook marker"; an entry the module cannot prove it wrote is the user's.
- capture.ts:22-120 event-to-marker map, idempotent add, keep a timeout field.
- ledger-root.ts:12-60 / resolve-root.cjs:115: keep one argv git call (no shell), timeout + kill grace (1000+500 ms), CONTROL_RE reject, fail closed, git <2.31 echo guard. Drop devflow-specific parts.
### Do not copy
- bash hooks (about 1,240 lines). Lessons only: drain stdin first; guard first; never log content; detach. Node: spawn(process.execPath, [...], {detached:true, stdio:'ignore', env}).unref().
### Suggested split of packages/archive/src
parser/ (only module that knows the source format), redact/, store/, lock.ts, fsx.ts, index/ (node:sqlite, lazy import), recall/ (pure), mcp/ (stdio adapter), cli/, hooks/, install/ (settingsFile, init, uninstall, doctor), api.ts, project.ts.
node:sqlite only in index/ and recall/, loaded lazily; hook parent never loads it. Suppress the warning with --disable-warning=ExperimentalWarning in child spawn args.
### Integration
- tests/shell-hooks-helpers.ts:229 runHook, :189 spawnWithStdin, :166 classifyStdinRun (EPIPE benign only on exit 0). isolate-env.ts: temp HOME, unset CLAUDE_* and GIT_*, GIT_CONFIG_NOSYSTEM=1, assert homedir is temp. Add MEMORY_INTERNAL and the source-dir variable to the unset list.
- Synthetic transcripts: devflow src/hud/transcript.ts:12 reads the payload transcript_path; tests/hud-transcript.test.ts:15-33 builds JSONL in mkdtemp. Add MEMORY_SOURCE_DIR (or --source-dir) for the sweep; refuse paths outside it; tests fail if the real path is touched.
- Payload fields pinned in devflow capture-question:11-14: session_id, transcript_path, cwd, prompt_id, permission_mode, effort, hook_event_name; Stop has last_assistant_message.
- Bin: devflow style (single bin, files [dist], prepublishOnly chmod). engines >=22.13.0. No cold-start baseline exists; measure.
- MCP SDK @modelcontextprotocol/sdk 1.32.2: MIT, 4.49 MB unpacked, 17 dependencies (express, hono, cors, jose, ...). v2 split packages exist (server 2.5.0). Recommendation: hand-written stdio JSON-RPC server (about 150 lines: initialize, notifications/initialized, tools/list, tools/call, ping; stdout protocol only), parsers in packages/contract, a conformance test with the official SDK client as a devDependency. Risk: protocolVersion negotiation.
- devflow has no zod or ajv dependency.
### Reusable details
- Lock: mkdir lock has a steal risk after 60 s and a double-break race (B stats stale, A breaks and re-acquires, B removes A's lock). Mitigate: rename the stale dir to a unique name and re-stat before delete, or an owner file; heartbeat (utimes) in long sections; staleMs above the longest section; release only if still owner.
- gitleaks config/gitleaks.toml (MIT, generated): 222 rules, 130 with entropy, 221 with keywords, minVersion v8.25.0, release v8.30.1. Go RE2 syntax does not run in V8 unchanged: mid-pattern (?i) 148 uses, (?-i: 11, (?i: 9, (?s: and \z, (?P<n>. Port by script, pin the tag in the ruleset id. Replace only the secret group.
- ReDoS candidates in V8: curl rules (lines 361, 368), generic-api-key (638), kubernetes secret (2446), private key (2787, lazy unbounded; a BEGIN with no END scans the rest), open quantifiers {250,} {100,}. Defence: keyword prefilter, cap scan input, time budget per event, fail closed to [DROPPED:redaction-error], a pathological-input test per rule. Private key: manual BEGIN..END scan with a cap; no END means redact to end.
### Edge cases
- Concurrent hooks: Stop+Stop, Stop+SessionEnd, SessionStart sweep overlap. Idempotent worker via source_uid and byte offsets; lock per capture; a worker that cannot get the lock exits but leaves a dirty marker so the holder re-checks the tail.
- Partial last line: consume source only to the last newline; archive file not ending in newline after a crash: truncate to last newline before append. Recount on next capture after a crash between append and header write.
- Symlinks: realpath cwd; lstat .memory, .memory/archive, .claude and refuse a link for data writes (hostile repo can commit .memory or .claude as a link). Decide the rule for a symlinked settings.local.json.
- Paths with spaces or quotes: quote the bin path in the hook command; the owner test unquotes. spawn with argv, never a shell. Reject control chars.
- Unparsable settings.local.json: change nothing. Also: empty file = {}, non-object = unparsable, hooks not an object, event not an array, BOM, comments, duplicate keys. Check the result parses after the write. uninstall changes nothing on an unparsable file.
### Contract gaps named
1 title heading says v1; 2 seq for partial-tail repair; 3 lock and index order for redact --rerun; 4 hooks read state.json without the lock; 5 h: hash depends on the relative path; 6 cleanupPeriodDays not in the hook payload, doctor must read settings files; 7 secret-file tool_result needs the tool_use input: correlate by tool_use_id.

## 3. Explore: requirements and failure modes (public docs fetched 2026-12-13; copies in the lane scratchpad)
### Corrections
1. cleanupPeriodDays default is 30, minimum 1 (claude-directory.md, settings-reference.md). The founder set 90 on this machine only. Product catch-up window is 30 days by default. A managed value overrides.
2. SessionEnd has a shared 1.5 s budget (hooks.md:941, 3903). A per-hook timeout raises it up to 60 s; plugin hook timeouts do not. CLAUDE_CODE_SESSIONEND_HOOKS_TIMEOUT_MS. Reasons: clear, resume, logout, prompt_input_exit, other. Assume no SessionEnd on SIGKILL, terminal close or crash.
3. autoDreamEnabled is not in public docs; only third-party issues. autoMemoryEnabled false is documented and works in project settings (memory.md:518). CLAUDE_CODE_DISABLE_AUTO_MEMORY=1 works; =0 forces memory on over the setting.
4. The contract does not say how the MCP server is registered.
5. Hook cwd follows cd and worktree entry (hooks.md:646-649). CLAUDE_PROJECT_DIR stays at the start folder; it is also set for stdio MCP servers (hooks.md:640).
### Facts
- Hook input: session_id, transcript_path, cwd, hook_event_name, permission_mode, agent_id/agent_type in subagents (hooks.md:775-795). transcript_path may lag (hooks.md:783); Stop can miss the final message; use last_assistant_message.
- Stop per turn; not on interrupt; StopFailure on API errors (hooks.md:2968). SubagentStop gives agent_transcript_path .../<session>/subagents/agent-<id>.jsonl (hooks.md:2814). SessionStart source: startup, resume, clear, compact, fork (hooks.md:1349). PreCompact, PostCompact with compact_summary (hooks.md:3586-3650).
- Hooks of one event run in parallel (hooks.md:435). async: true hooks do not block; killed at teardown in -p mode (hooks.md:4384-4416). A non-async hook that leaves stdout/stderr open can wait 10 s (hooks.md:956): spawn the worker with stdio ignored. Changelog 1419: a SessionEnd hook over its limit can have background programs ended on some Linux hosts.
- settings.local.json can hold hooks (hooks.md:269). In a worktree Claude Code reads it at the main checkout root (settings.md:93). Non-git: the start folder. New folders go through the trust dialog (permissions.md:761).
- An unreadable or unparsable settings file pauses the retention sweep (claude-directory.md:361).
- MCP scopes: local (default) in ~/.claude.json under the project path, private, no approval (mcp.md:850-856). Project .mcp.json: interactive approval prompt; -p and SDK load it without asking (mcp.md:883-905). enabledMcpjsonServers in settings.local.json approves it without a prompt after folder trust (mcp.md:266-276). .mcp.json shows as untracked in git.
- MCP limits: tool search on by default (only names and server instructions load at start). Instructions and upfront tool description cut at 4,096 chars; deferred description at 16,384. Output cap 25,000 tokens; larger output is saved under the Claude Code folder (mcp.md:1733).
- Subagents inherit the main session MCP tools; plugin subagents ignore mcpServers and hooks (sub-agents.md:239, 449, 463).
### Journeys and recall
- Single user: init once; trust dialog; hooks and MCP apply from the next session start. Backfill: at first SessionStart scan dirname(transcript_path) for sibling *.jsonl and subagent folders. Store each known source folder in state.json. A worktree session has another transcript folder.
- Workspace: Orchestrator at a non-git folder with a marker; each lane repo is its own project; uninitialised repos are not captured. The research wants the Orchestrator to ask "what did lane X decide?": contract section 8 forbids cross-project reads. Founder decision needed. Each repo needs its own init. A root at $HOME has settings-file exceptions (settings.md:96).
- Recall: search(query, limit <= 8, since?) and show(citation, context). Server instructions say when to search (decisions, past errors, why code is this way), trigger words first. Results about 2 to 3k tokens, about 300 chars per snippet, citation first: `[2026-11-02 | 0b7c2f1e#42 | a1b2c3d | main] ...`. Accept an 8-hex session prefix. Label snippets as quoted history, not instructions. Quote or sanitise the FTS5 MATCH query. unicode61 splits foo_bar and paths; probe trigram. A recall subagent file would be an extra tracked artifact.
### Failure modes
- Crash before SessionEnd: capture on Stop (detached), SessionStart catch-up, SessionEnd, PostCompact, SubagentStop.
- Sweep vs closed laptop: the sweep runs after any session starts, across all projects. Per-turn capture closes this; age basis likely mtime (issue #90586).
- Concurrent sessions: per-project lock, one cursor, heartbeat for long indexing.
- Resume keeps the id and appends (sessions.md:246). /branch and --fork-session make new ids with copied history (sessions.md:215, 235): the archive duplicates prior content; uuid reuse not stated. SessionEnd fires on resume and clear: header status ended must reopen. Two terminals on one session interleave writes.
- Transcript not strictly append-only: .superseded-* and .orphaned-* (claude-directory.md:321); CLAUDE_CODE_TRANSCRIPT_LOCAL_GC trims in -p (env-vars.md:449); a crash can cut the last line. So: validate offsets with a fingerprint of the preceding line, rescan by uuid on mismatch, never consume a partial line.
- Compaction keeps pre-compaction messages (sessions.md:57); archive compact_summary as a summary event.
- Subagents: nested subagents/ folder; 298 in one session. Capture on SubagentStop and at the end.
- Very large sessions: stream line by line, cap line length (episodic-memory drops over 256 KB), batch FTS inserts in transactions, resumable detached worker.
- Format drift: single parser, unknown_entries, cc_version, fixture per version.
- Disk full: do not advance the cursor until append and index succeed; truncate to last newline after ENOSPC; errors.log may be unwritable.
- Redaction misses: tool-results/ spill files (define read and redact), tool inputs, diffs, split or encoded secrets, high entropy away from an assignment. Redact title, cwd_rel, branch, feedback notes and errors.log too. Snippets only from redacted text.
