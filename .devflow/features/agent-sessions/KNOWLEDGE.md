---
type: Feature Knowledge
title: "Sessions of other agents (form, ingest, side file, readers)"
description: "Use when changing a reader (Codex, Pi, Kimi Code, Qwen Code, Gemini CLI), the scan, ingest, side file, tool rule or held sessions. Keywords: agent, reader, ingest, scan, archive add, side file, event key."
tags: [architecture]
feature: "agent-sessions"
directories: ["packages/archive/src/agents", "packages/archive/src/store", "packages/archive/src/redact", "packages/archive/src/mcp", "packages/archive/src/install", "packages/archive/test", "tests/helpers"]
created: 2026-12-29
updated: 2026-12-31
---

# Sessions of other agents

## Rules
- **KB-AP-1** A new reader with a tool or text that brings later output must bind it to its command (`createRunningSessions`), or always drop it (`UNBOUND_OUTPUT_TOOLS`, or in the reader); else output of a secret command can be stored.
- **KB-AP-2** A reader must give the same rows in a read from the start as before (`callId`, `nativeId`, `part`, `imported`, order); else event keys change and rerun finds nothing.
- **KB-AP-3** Give only complete rows: a half-written row gets a key, and its finished form becomes a second event.
- **KB-AP-4** Never read a second copy of a call (Codex event and item rows); calls and results come from one row family only.
- **KB-AP-5** Never give a row you do not understand as text: emit `unknown` with its type name and size, and never throw for it.
- **KB-AP-6** Do not store a reader version before the last batch of a read from the start: a stop would hide the new rows before the old offsets.
- **KB-AP-7** The ingest does not test the project folder; the caller must test `session.folder` before it reads a session.
- **KB-AP-8** A `.zst` costs a whole decompression when opened or read; test for a change first. Over the limit it gives `INPUT_TOO_LARGE`.
- **KB-AP-9** A lost or damaged side file means "agent unknown"; a link, mode or read error is an error. Never treat the two alike.
- **KB-AP-10** Changing a tool table without raising its `version` leaves stored rows unjudged by `redact --rerun`.
- **KB-AP-11** A `last` batch with no new event can change marks without moving `capture_seq`; a cursor on it misses the change.
- **KB-AP-12** Do not treat ingest outcome `held` as done: a later `let_in` line must lead to a new read.
- **KB-AP-13** Do not store a session of a missing folder because its parent is in the project: the folder can have been its own repository. Only a missing listed work folder, or a session that is stored already, proves the project.
- **KB-AP-14** Do not end a scan for a fault of one session, and do not end it before the cache is written; else each worker repeats the same work and the sessions behind it are never read.
- **KB-AP-15** Do not give the scan the redaction runners of the Claude Code captures: slow texts would use them up.
- **KB-AP-16** Do not trust the end of the input as the end of an agent: Codex stops its servers with SIGTERM and does not close their input. The server with `--agent` treats a stop signal as the end of the input.
- **KB-AP-17** Do not import the lock or SQLite statically from `mcp/server.ts`: the entry of Claude Code must stay without them. `mcp/agent.ts` loads them.
- **KB-AP-18** Do not add a new code to the error log of a store: an older version in the same project (0.2.3 to 0.2.5) then writes no error at all. Use a file of its own, as `hook-misses.json` does.
- **KB-AP-19** Do not load the lock, SQLite, the index, redaction or a reader in a hook parent. The reads of `agents.json` and `machine.json` are in `agents/decision-read.ts` and `install/machine-read.ts` for this reason. `tests/import-direction.test.ts` tests it.
- **KB-AP-20** A session place can hold `*`: use `splitPlace` before any file system call or path test on a place, else the folder is not found.
- **KB-AP-21** A file that an agent puts into a prompt has no tool call: the reader must pass the text to `withoutListedFiles`, else the text of a secret file is stored.
- **KB-AP-22** Gemini CLI changes and takes back earlier messages: do not read its file from a stored offset.
- **KB-INV-1** Every text is redacted before the first write of its batch; dropped text never enters an event key.
- **KB-INV-2** A result with no judged call is dropped; a call that was a hit stays a hit for every later copy of its output.
- **KB-INV-3** Event key, session id, side file, `held.jsonl`, `agents.json` and `machine.json` are frozen forms: change them only with a new version.
- **KB-INV-4** The writer appends every event of a side batch or refuses the whole batch (`knownSeq`).
- **KB-INV-5** A security or fail-closed rule here is not weakened to make a reader simpler.

## Overview
The archive stores sessions of agents other than Claude Code. A **reader** (or `archive add`) turns an agent's session into an internal **form**; `ingestSession` writes it to the store. Claude Code has its own parser, and the ingest refuses `claude-code`.

`archive add` and the scan of the capture worker call the ingest. Active in `AGENT_TABLE`: Claude Code, Codex, Pi, Kimi Code, Qwen Code and Gemini CLI. The other rows are `active: false`. `redact --rerun` accepts a `formSources` locator that nothing passes yet, so it judges a session of another agent from its stored text only. With no other agent on the machine (`otherAgentHere` in `install/join-agents.ts`), `init`, the worker and `doctor` write and say nothing about other agents; only `agents.json` in the project records the yes.

## System Context: from a row to the store
Paths are under `packages/archive/src`.

1. **Form** (`agents/form.ts`). `FormSource {session, reader, open(offsets)}`; `open` gives `{fromStart, next()}`; each `next()` gives `{rows, files, oversize, done}`. No file holds the form, so it may change.
2. **Start** (`ingestSession`). Session id, then the HMAC key from `state.json` (never created here; run `repairAtStart` first). A tombstoned session stops. No lock is taken by the ingest.
3. **Load** header, offsets, stored event keys and side file. Offsets are read before keys.
4. **Hold test**, only for a session with no stored event and a non-empty forgotten list: the source is read once more, and nothing is written.
5. **Tool rule** (`draftOf`): runs on every row, stored ones too, so open calls stay right. `judgeAgentUse` judges the call; a hit keeps only paths and commands (class `unknown` keeps a marker); its result becomes a marker.
6. **Event key** (`agents/identity.ts`): keyed hash over session id, native id, part (and piece), row type and the **source value** (before strip, split or redaction), plus `:occurrence`. A stored key adds no event and costs no redaction. A dropped tool text uses call id, line feed, marker as input.
7. **Redaction** (`prepare`): encoded runs become markers, then the runner redacts, then the size cap. A long prompt that is not `typed` is split into pieces (`splitPrompt`); all pieces stay in one batch.
8. **Batch** (`flush`, `writeBatch`). Only this part runs **under the main lock**: tombstone test, `knownSeq` and offsets-digest tests, consent (and for a first write the hold test again), then side file, events, offsets, header, publish, index. The order is `WRITE_STEPS` in `store/writer.ts`: the side file comes before the events that it describes. In a scan, a new session of one batch can share `writeGroup` (`ingestToShare`).

`CONCURRENT_CHANGE` makes the ingest load and read again a bounded number of times, then gives `next-wake`. Outcomes: `done`, `next-wake`, `over-limit`, `tombstoned`, `refused` (consent), `held`. Errors include `BAD_INPUT`, `NOT_FOUND` (no `state.json`), `LOCK_BUSY`, `IO_ERROR`, `INPUT_TOO_LARGE`; a damaged `held.jsonl` errors every session with no stored event.

## Component Architecture

### Frozen forms and what pins them
| Form | Made by | Pinned by |
|---|---|---|
| Session id (UUID v8 from way, agent key, native id; Claude Code keeps its own) | `sessionIdFor` | literal ids in `packages/archive/test/agent-identity.test.ts` |
| Event key `h:<32 hex>:<occurrence>` | `eventHash`, `eventKey` | literal keys and the written-out recipe in the same test |
| Side file `<session id>.agent.json` | `store/agent-file.ts` | `parseSideFile` cases in `packages/contract/test/parse.test.ts` |
| `held.jsonl` line `{v:1,session_id,digests}` or `{v:1,let_in}` | `store/held.ts` | `parseHeldLine` cases, same file |
| `agents.json`, `machine.json` | no writer yet | `parseDecisionFile`, `parseMachineFile` cases, same file |

`promptDigest` (used in `held.jsonl`) has a literal digest in `agent-identity.test.ts`. A recipe change makes stored digests stop matching.

Contract tests read `packages/contract/dist`: build the contract package after a change there.

### Side file
Holds agent, way, stored native id, versions (`reader`, `tools`), `copy_of`, `parent` (the session that started a subagent, or null), ranges `imported`/`estimated`/`undone` (`[first,last]`, inclusive), `replaced` (`[old, present]`), `prompts` (`[seq of first piece, pieces, mark]`), `unknown`, `dropped`, `notes`.

- Read with `readSideFile`: `unknown` and `later` both mean agent not known (a later version is never overwritten). Then cut with `sideFileUpTo(side, event_count)`: a stop can leave entries above the event count.
- `fullSideLists` on the **uncut** file names lists at their limit (`SIDE_LIST_MAX`); such a list can lack entries.
- The writer keeps fields that this version does not know.
- `native_id` and unknown type names go through `storedNativeId` / `storedRowType` (plain only with the strict form and no secret, else keyed hash). The batch passes them raw.
- Batch `read`: `resume` adds counts; `last` replaces counts and states `replaced`/`undone`; `part` changes neither counts nor offsets.

### Held and copied sessions (`agents/copies.ts`, `store/held.ts`)
`forget` writes the digests of the first messages before the tombstones; a new session that matches is `held`. A copy (`copy_of`) does not store its `imported` rows when the original is stored, or was forgotten and the session is not let in; a copy that stored them before the original was stored keeps them (else equal rows lose their count). A session from `add` stores all rows. A damaged `held.jsonl` line lets no new session in (fail closed).

### Subagent sessions (`agents/subagents.ts`)
A reader gives `FormSession.parent`, the native id of the direct parent (Codex: first row, `parent_thread_id`, else `source.subagent.thread_spawn`; Gemini CLI: the folder of the file). The side file holds its session id. Kimi Code subagents are not sessions of their own: their rows are in the session, with `sub`. The readers of Pi and Qwen Code give no parent. In the scan, a `SessionHead` with `unnamedParent` (Pi, Kimi Code: a named parent that gives no other id) has an unknown origin: after an update it waits for `init`.

- `forget` goes down only: all sessions below each deleted one, at most `MAX_FORGET_DEPTH` levels and `MAX_FORGET_SESSIONS` in all. A copy link from a subagent to its own parent joins no family, so no parent or sibling is taken.
- `plan.sessions` is the order of the delete, deepest first. Keep it: `removeSessionFiles` works one session at a time in that order, so a stop leaves the way down to each session that is left.
- The ingest adds nothing below a parent with a `forget` tombstone (unless `let_in`), and asks again under the write lock. A session with no stored event gets its own tombstone (`refuseSession`), so its subagents are refused too.

## Component Interactions: writing a reader

A reader gives a `FormSource`. `agents/codex.ts` is the first model; `AGENT_READERS` (`agents/readers.ts`) lists, reads the head and makes the source for each agent. `agents/rows.ts` owns the row builders.

- **Rows**: `prompt` (with `mark`), `answer`, `summary`, `note`, `tool_call` (`callId`, `tool`, `use: toolUseOf(agent, tool, args)`, `input: args` as stored), `tool_result`, `dropped` (`picture`, `encoded`, `reasoning`), `undone`, `unknown`. Content rows carry `imported`.
- **Ids**: `nativeId` or null (equal rows are then counted). `callId` only joins a call and its result, and two calls can have one id, so each reader chooses the row id. Two rows of one type from one source row need their own `part`.
- **Time**: `{at, exact}` or null. A row with no time or `exact: false` is listed `estimated`; a null time takes the row before.
- **`imported: true`** on every row copied from an original (prompts, answers, summaries, notes, calls, results, dropped), and set `session.copyOf`. A fork format that copies history must do this for all copied rows.
- **Marks**: only `typed` becomes event kind `user`. Sub-agent rows and text with a line of `OWN_FRAMES` become `no`. From `add`, `typed` becomes `claimed`, and each tool is `unknown`.
- **Chunks**: at most `MAX_BATCH_BYTES` of source; the first chunk names at least one file (`main`, `agent-<id>.jsonl`). A database reader gives offset and size 0 and sets `fromStart` every time; with `whole`, stored events with no row get `undone`. A read from the start of a JSONL reader splits a batch into parts of 4 MB (`fileChunks`, `FormChunk.batchGoesOn`), and the ingest does not write at the end of such a part. A visitor that gives false ends such a read for good.
- **Memory**: the ingest keeps little for each event, so that a session of 1 GB stays below 300 MB. Keys are in a `KeyTable` (`store/key-table.ts`), and rows seen, calls and pieces in `agents/read-state.ts`. Do not keep an object or a text for each event.
- **Changes**: a normal read goes on from the offsets. An `undone` row or a non-null `replaces` makes the ingest reopen from the start; a reader that sees a rewritten file or a branch must do one of these or set `fromStart`. In a read from the start give all files in start-time order and only the present undo markers.
- **One result row per call**: a second result of a clean call becomes a no-call marker. For `pi`, `kimi-code`, `qwen-code`, `goose` and `opencode` (`REPEATS_CALL_IDS`) a result ends its call after a hit too.
- **Session facts**: `folder` is used for the project test and the secret-file rule and is never stored. A `tool_call` row can have its own `folder` for the rule (Codex: the `cwd` of its turn, also in a read that starts in the middle of a file).

For plain or `.zst` JSONL, use `openLineFile` (`agents/lines.ts`): complete lines only, fingerprints, rewrite detection. For a session of many files, use `openFiles` and `fileChunks` (`agents/files.ts`: Codex, Kimi Code). For a file that holds a tree of entries, use `openTree` and `firstLine` (`agents/tree.ts`: Pi, Qwen Code). `openTree` and Gemini CLI call `fileChunks` with the one file `main`. For a database, take only finished records.

`withoutListedFiles(text, folder, header, end)` finds the files that a program put into a prompt. For a file of the secret list, it cuts the text from that file to the last end mark.

### Tool tables (`agents/tools.ts`)
A table lists only tools seen in session files or documented; anything else, or unreadable arguments, is class `unknown`, and every text in the input is tested. Each new agent adds its rows and versions its table. Tools with a namespace are stored as `<namespace>.<name>`, so another tool's table never reads them.

### Later output of a running command (`redact/late-output.ts`)
The verdict on a command must also cover output that arrives later. Running commands are `task:<id>` entries of `open_tool_pairs` in the offsets, apart from open calls, hits kept first. For Codex: the header of an `exec_command` result names the session, `write_stdin` takes that id; an unknown or unreadable id drops the output. `createRunningSessions` keeps such sessions for `codex` only. `UNBOUND_OUTPUT_TOOLS` names, for each agent, the tools whose result is always dropped: the wait and agent tools of Codex, `read_background_output` of Gemini CLI, `TaskOutput` of Kimi Code, `delegate` of Goose, and the subagent and other-session tools of OpenCode. `SCRIPTS` drops a Codex `exec` script with `load(` or `write_stdin`, and an OpenCode `execute` script that names a subagent, `opencode` or an unclear tool. `SAVED_OUTPUT` names, for Pi, Kimi Code, Qwen Code, Gemini CLI, Goose and OpenCode, the files of saved output and of sessions: a call that names one in any text of its input has its result dropped. Readers also drop later output that stands in a text, with `withoutBlock` (`agents/rows.ts`, cut to the last end mark): Qwen Code `<result>` and `<output-tail>` in a task notification that no person wrote, Gemini CLI `<background_output>`, Kimi Code `<output-preview>` in a message of origin `task`, and all after `foreground_output:` (no end mark) in the notice of origin variant `shell_command_backgrounded`. **Each new reader must name its tools that bring later output and its files of saved output, or have their results dropped.**

### The reader version and the second write
The side file is written before events and offsets. When offsets exist and the reader version differs, batches keep the **old** version and, after the `last` batch, `writeReader` stores the new one in a second write with no events (`readerIsLate`). A stop before it repeats the read from the start. A different version, a lost side file or a sub-agent file stored under a hashed name forces a read from the start (`needsAllRows`). Such a read re-states marks of stored rows, but a stored event never changes kind.

### Rerun
`redact --rerun` (`redact/rerun.ts`, `agentPass`) judges stored events again. With a source from `formSources`, `replayForm` reads from the start and matches by event key, so the source verdict counts; no match keeps the stored text. A session is due when the rule set is newer or `side.tools` is not the present version. Open calls that are newly dropped are closed in the same lock hold that publishes.

## Integration Patterns

### The Codex reader
One thread is one session: the first file plus one per revert. `history_mode` picks the prompt and answer rows: `user_message`/`agent_message` events (legacy) or `item_completed` items (paginated). Calls, results and reasoning come from `response_item` rows, which both modes write; `CommandExecution`, `patch_apply_end` and `FileChange` are second copies. `response_item` messages are skipped (they include text that Codex adds itself). `compacted` gives only its summary. **No Codex prompt is `typed`**: headless is `no`, others `first` or `later`. A copied row is one with an `external-import-turn-` turn id or, with `forked_from_id`, a turn id older than the thread id. A prompt can start with the context of the editor (`# Context from my IDE setup:`): the selected text of a listed or unnamed active file is dropped, up to the last `## My request for Codex:`.

Use it as: `readCodexThread(path, key)` (first row only), test `cwd`, then `codexSource({files, key})` with every file of the thread. Threads live in `sessions/` and `archived_sessions/`. Raise `CODEX_READER` when the rows change. Row id of a call and its result: `call_id`.

### The readers of Pi, Kimi Code, Qwen Code and Gemini CLI
No prompt of these four is `typed`: a prompt of a person is `later`, others are `no`. **Run** is what a probe of the real program showed; **Source** comes only from its public source.

**Pi** (`agents/pi.ts`)
- Place: `~/.pi/agent/sessions/<project>/<time>_<id>.jsonl`. `PI_CODING_AGENT_SESSION_DIR` names the session folder; else `PI_CODING_AGENT_DIR` moves the agent folder. A moved `sessionDir` in settings or `--session-dir` is not followed.
- Native id: `id` of the header line. A fork names its parent by file name (`copyOf`); older entries are `imported`.
- Undone: the present branch is the last entry and its parents. A read from the start marks the rows off it `undone`. A new branch in a normal read asks for such a read. Nothing is `replaced`.
- `later`: each user message, except a skill block.
- Row id: the entry `id`; for a call `<id>:<block>`.
- A session folder of the form `--<cwd>--` must fit the header `cwd`, else `BAD_INPUT`.
- Secret files: the text of a listed attached file is cut. The shell command of the person is a `bash` call and result.
- **Run**: header format 3, fork, branch and summary, compaction, skill, attached file, note of an extension. **Source**: format 2 (format 1 is refused), the session folder variable.

**Kimi Code** (`agents/kimi.ts`)
- Place: `~/.kimi-code/sessions/<project>/<session>/`, with `state.json` and `agents/<agent>/wire.jsonl`. `session_index.jsonl` is beside `sessions/`. `KIMI_CODE_HOME` moves all. A session counts only at that depth.
- Row id: digest of the record bytes, and the index in the record as `part` (the program rewrites its file). A subagent `callId` is `<agent>/<id>`; each shell command has its own.
- Native id: the name of the session folder, equal to `id` in `state.json`. State and index must name one project folder, else `BAD_INPUT`. `forkedFrom` gives `copyOf`.
- Undone: `context.undo` marks from the message it goes back to; `context.clear` marks the file. No undo passes a compaction. An undo marks its own wire file only, not the subagent rows of that turn.
- `later`: origin `user`. A message with no origin is an import (`imported`, `no`).
- Secret files: the tool rule, and a listed `<resource uri>` block of an editor is cut; the shell command of the person is a `Bash` call and result.
- **Run**: undo, subagent, compaction, fork, resume, headless. **Source**: `context.clear`, the shell command (`!`), imports, `turn.steer`.

**Qwen Code** (`agents/qwen.ts`)
- Place: `~/.qwen/projects/<name>/chats/<uuid>.jsonl`, also `chats/archive/`. `QWEN_RUNTIME_DIR`, else `QWEN_HOME`, moves them. The folder name must fit the `cwd` of the first record.
- Native id: `sessionId` of the first record. A session in both folders is taken one time (the live one). A branch has `forkedFrom` (`copyOf`, `imported`). The reader makes no subagent session.
- Undone: as Pi, by `uuid`/`parentUuid`; records in `BESIDE` never move the leaf, and a normal read looks back over at most 100 such lines (`MAX_LINES_BACK`). A compaction gives only its summary.
- Row id: `uuid`; for a call and its result `<uuid>:<part>`.
- `later`: provenance `real_user`, or subtype `mid_turn_user_message`. A headless run writes the same record as a person.
- Secret files: listed attached files, `File: <address>` parts of an editor and MCP resources are cut; a task notification that no person wrote keeps no output.
- Text and data beside a result go to the response before them, else to the first one.
- **Run**: rewind, compaction, branch, archive (only its daemon, `qwen serve`, archives), attached file, notification, `QWEN_HOME`. **Source**: `mid_turn_user_message`, `QWEN_RUNTIME_DIR`.

**Gemini CLI** (`agents/gemini.ts`)
- Place: `~/.gemini/tmp/<slug>/chats/*.jsonl`; a subagent is in `chats/<parent id>/`. `GEMINI_CLI_HOME` stands for HOME: data is in `<value>/.gemini`.
- Native id: `sessionId` of the header (a file name holds only its start). `projects.json` gives the project folder of the slug; it must fit `projectHash`.
- Each read is from the start (`planOf`, then `createReplay`). A content is given one time, at the line where it last became present. Each different content of one id is an event, and the older one is `replaced`. `$rewindTo` marks rows `undone`. A compaction writes kept messages again with new ids and then removes the old ones: they add nothing.
- Row id: the call id (Gemini CLI keys by it), else the message id.
- `later`: a user message of a main session that is no program text and does not start with `/` or `?`.
- Secret files: listed attached files are cut, and so is the selected text of a listed file in the editor context (mark `no`); a `<background_output>` block and each `read_background_output` result are dropped; `include_pattern` of a search is judged.
- **Run**: subagent, cancel, compaction, resume, headless, `GEMINI_CLI_HOME`. **Source**: `$rewindTo`, `$set` with `messages`, the order change in a `$patch`, the shell command of the person, background output.

### Observed session formats (invented text)
**Codex 0.180.0, OBSERVED**: `sessions/YYYY/MM/DD/rollout-<local time>-<thread id>.jsonl`, rows `{timestamp, ordinal, type, payload}` (legacy has no `ordinal`). `function_call.arguments` is a string; `apply_patch` is `custom_tool_call` with `input`. Big outputs are already cut by Codex. A sub-agent has its own file. Resume and compact only append; a revert (paginated only) writes a new file `..._<uuid>.jsonl` with `history_base`. `migrate-rollout` rewrites in place.

**OpenCode 1.19.6, OBSERVED**: `$XDG_DATA_HOME/opencode/opencode.db`, tables `session`, `message`, `part`; a sub-agent session has `parent_id`. Call and result are one `tool` part with `state.input` and `state.output`. Mid-stream a part is `pending` with empty content, or a text part has no `time.end`.

**Cline 3.0.77, OBSERVED**: `~/.cline/data/sessions/<id>/<id>.json` and `<id>.messages.json`. Prompt text is wrapped in `<user_input mode="..">`; an attached file is a `file` block (give it as a `file` call and its result); `tool_result` sits in a message of role `user`. A message is written only when complete.

## Constraints

| Limit | Effect |
|---|---|
| `.zst` file over 256 MiB, compressed or plain (`MAX_PLAIN_BYTES`) | `INPUT_TOO_LARGE`; decompressed whole, not streamed |
| Open calls per session: 1,000 (`MAX_OPEN_SECRET_PAIRS`) | the oldest goes; its result is dropped |
| Running commands: 500 (`MAX_TASKS`) | hits kept first; unknown id drops output |
| Stored keys: 1,000,000 (`MAX_KNOWN_UIDS`, `maxKeys`) | `over-limit`, no new row |
| Tree entries (`MAX_ENTRIES`), Gemini CLI lines (`MAX_LINES`), Kimi index bytes (`MAX_INDEX_BYTES`) | `INPUT_TOO_LARGE` |
| Folder depth of a listing (`LIST_LIMITS.depth`; Kimi Code is the deepest) | deeper files are not listed (`limited`) |

### Probes
They install one pinned program version from the package registry into a scratch folder and use a local fake model server. They are not in the normal suite.

```
# run `npm run build` first for the server probes
ARCHIVE_PROOF=1 npx vitest run --config vitest.probe.config.ts packages/archive/test/probe/<name>.probe.ts
ARCHIVE_PROOF=1 npx vitest run --config vitest.probe.config.ts packages/cli/test/probe/<name>-server.probe.ts
# <name>: codex, pi-kimi, qwen-gemini
```

**Which rows are active**: `packages/archive/test/probe/results.json` has one entry for each agent with five checks (`form`, `typed`, `change`, `wake`, `wayOut`). Only a probe run with `ARCHIVE_PROOF_WRITE=1` writes it (`tests/helpers/probe-results.ts`). Never edit it by hand. A row is active only with five passes at the version in its `proof`, and `agent-decision.test.ts` compares both. A new entry names its reader code (`code`); run `npm run probes:check` before a release. To write it, run all six files on one day, one after the other, with no `-t`: a test that did not run is a `fail`.

`ARCHIVE_PROOF_DIR=<folder>` keeps the run, with its session files and installed programs. A folder can be used again after a new build. `forms.probe.ts` holds the OpenCode and Cline facts. A server probe runs a copy of the built bin with one agent active (`tests/helpers/active-bin.ts`); `shop` in `tests/helpers/probe-shop.ts` sets up its projects for any agent. `tests/helpers/acp.ts`, `kimi-server.ts` and `pi-rpc.ts` drive the programs. One Codex probe test (injected messages) failed once in two runs because a sub-agent report came late.

**Not observed for 0.180.0**: `.zst` files, a terminal session (`source: "cli"`), import marks, `forked_from_id` and turn ids of a fork, `wait` and agent result tools, an undo row (`thread_rolled_back` would give `unknown`).

## Scan, decision and `archive add`
- **Decision** (`agents/decision.ts`, `agents.json`): names from which moment the sessions of each agent join. A managed project has none. The scan reads it and the install record (`isInstalled`) again before each session and each write. With no record, no worker scans or writes `agents.json`, and a running scan ends the worker. A write asks under the main lock, and a plain `uninstall` takes that lock once at its end. A change ends only the sessions of that agent; a project that turned managed ends the worker.
- **Scan** (`agents/scan.ts`): checks each new session first, then reads. Marks are in `agents-cache.json` (`agents/cache.ts`), which can be deleted: it holds keyed digests, and names only sessions of this project.
- **Ends of a round**: `NOT_ACTIVE` ends the worker with no cache write. Three sessions with a fault of their own end the round with `UNTRUSTED_FILE` after the cache write; the next worker goes past them. A spent runner pool ends the round.
- **Marks**: a tracked file is `bad` until it changes. A missing or half-written `state.json` or `projects.json` (`besideFiles`) is `open` with a limit of tries. No answer of Git is `open` with the same limit. `beside` of an `open` entry is the digest of its own files and the files beside it (size, times); a change starts the count again. An entry with no digest keeps its count. A gone folder is checked again one time a day, or when the list of work folders grew; `doctor` gives the count.
- **Tracked files**: Git is asked in the folder of the file, so a repository inside the project answers for its own files.
- **Worker** (`capture/agent-rounds.ts`): Claude Code goes first, also during the wait of up to 60 seconds. `agents/wake.ts` holds the flag for an early look.
- **`archive add`** (`agents/public-form.ts`, `agents/add.ts`): refusals are data, not errors. Its consent reads the mode and the `off` list before each batch. It refuses a missing folder by the same rule as the scan.
- **Inserts** (`install/text-insert.ts`): only add bytes. A change of identity, mode or bytes before the rename gives `changed`. `exists` says only if the value is equal, never its text.

## Entries in other agents and their server
- **Entries** (`install/agent-entries.ts`): `setUpEntries` adds, `leaveMachine` removes what is still exactly ours, `entryNotes` and `offNotes` give the lines of `doctor`. A worker with the right reason calls it, never a tool call. A worker lists a project only if its install record is there.
- **Who writes an entry**: Codex changes its own file (`codex mcp add`). For each other agent we insert the entry in its JSON file, under the lock of the machine file from the read of the rows to the write of the row. That lock is not reentrant: use `Run.setRow` inside it. Only Codex needs `carried` (`CODEX_HOME`), because it gives its servers few variables.
- **Limit of the start hook**: `timeout` 5000 for both agents. Gemini CLI reads milliseconds; Qwen Code reads a number from 1000 as milliseconds. The hook writes its text before it starts the worker.
- **`off` means off**: no entry from this project, no stored sessions, no lessons from sessions that are stored already, and the server gives nothing. `mayUse` in `agents/decision-read.ts` is the one owner of this rule: a damaged file and a managed project count as `off`.
- **Server** (`mcp --agent <key>`, `mcp/agent.ts`): the project comes only from the process folder. In each case that it may not serve it is quiet: handshake, no tools, no text, exit 0. Each call checks again.
- **Roots** (`mcp/roots.ts`): tool messages wait at most 5 seconds. No root of this project makes the server quiet for good, also in a late answer. No answer or an error serves.
- **Wake** (`mcp/work.ts`): at the start, at a tool call, at a change of the sources each 180 seconds, and at the end. The full scan runs at most one time in 60 seconds, so the last turn of a run can reach the store that much later.
- **Lessons**: by exactly one way, `wayOut` of the row. `null` counts as `first-search`. Codex, Pi and Kimi Code use `first-search`; Qwen Code and Gemini CLI use `start-hook`.
- **Entry files**: Pi and Kimi Code `mcp.json`, Qwen Code and Gemini CLI `settings.json` with the server and the start hook. `PI_CODING_AGENT_DIR`, `KIMI_CODE_HOME` and `QWEN_HOME` move the folder. `GEMINI_CLI_HOME` (`Way.homeVariable`) moves it to `<value>/.gemini`. A settings file with comments gets no entry (`no-way`) and is not changed.
- **Seen with Pi and Kimi Code**: neither sends the model the whole server instructions, so lessons come with a search. Pi reaches the tools through its `codemode` tool, and `pi -p` does not wait for the server: a short run is stored at a later run in the project. A worker keeps the variables of its start.
- **Seen with Gemini CLI**: print and terminal runs run the start hook, the ACP mode does not. A print run offers the model no MCP tool (Qwen Code does). It asks to trust a new folder; a print run in an untrusted folder ends with exit code 55.
- **Seen with Codex 0.180.0**: at the start the model sees about 250 characters of the first line of `instructions`; the whole text comes with the result of its tool search. So the first line asks for a search, and the lessons come with the first `search` reply. Codex starts one server for each thread in the folder of the thread, declares no roots, and gives the server only HOME, LANG, PATH and TMPDIR, so not `CODEX_HOME`.

## Hooks: one agent each
- **Present hooks** (`cli/src/hook.ts` `decode`, `hook-source.ts` `checkSessionPath`): other programs also run the hooks in the settings of Claude Code. Only a `transcript_path` of the form `<config>/projects/<folder>/<UUID>.jsonl` proves Claude Code. It is tested as text before the project is resolved; the file does not have to exist. Another path: no sign at all. No path in a payload that is valid otherwise: one count in `hook-misses.json` (`hook-misses.ts`), and `doctor` names it.
- **Git in a hook** (`hookGitCall`): 1 second for each call, but at `SessionStart` 3 seconds for all calls together, so that a slow first start of Git costs no lessons. Input, Git, handlers and write stay below the 5 seconds of the entry.
- A test payload for a present hook takes its path from `tests/helpers/claude-payload.ts`.
- **Start hook** (`hook SessionStart --agent <key>`, `agents/start-hook.ts`, `runAgentHook`): the project comes only from the process folder. It gives the lessons, raises the wake flag and starts a worker with the reason `server`. An agent with `start-hook` also needs a row in `START_FORMS`, else it gets no text.
- **May a project be served** (`agents/served.ts`): one owner for the server and the start hook. It must have its install record, and each caller asks again before its text goes out. The caller gives the project check: the server the full one, the hook the fast one.

## Origin of a session and the folders of a project
- **Origin** (`agents/origin.ts` `originReader`): one reader for each call. It gives the class, the marks and `notes` of a session, and reads `agents.json` at most one time, at the first session of another agent. An agent that `mayUse` refuses gives `notes: 'skip'`. The curator asks again just before it takes a call.
- **`projectFolders`** (`public-guards.ts`): the root and each linked worktree. It can start Git, so do not call it in a hook. The curator takes no program from these folders (`curation/src/shell/executable.ts`): it compares device and inode, not the text of a path, and with no answer of Git it starts no program. `askingFoldersOnce` keeps the answer for one process.

## Recall of other agents
- **Rows** (`recall/agent-rows.ts`, `store/side-file.ts`): the last field of a header names the agent. `undone` and `replaced` come from the side file, and a search leaves a replaced row out. A lost side file shows `unknown`. Lines of Claude Code do not change.
- **Wait** (`recall/reader-wait.ts`): a search waits at most 500 ms, and only if another agent is active and covered and a reader is asked or at work. The last line then counts the sessions that wait. The search starts no worker.

## Anti-Patterns
- **KB-AP-1, KB-AP-2**: both fail silently. Rerun matches keys, so a reader that changes ids or order keeps old stored text without an error.
- **KB-AP-4**: a second copy has no judged call of its own and would bypass the rule or double events.

## Gotchas
- **KB-AP-6**: a lost side file in a first read can leave `tools` null; that costs one extra rerun pass, by design.
- **KB-AP-9**: with no known agent, rerun treats every call strictly and still applies the later-output rule.
- **KB-AP-12**: an ingest error can also come from a damaged `held.jsonl`. `status` should count `held` and `over-limit`; `doctor` should name a damaged file and stored sessions that are likely copies (`planForget` gives `likely`).
- For `add --held`: append `{v:1, let_in}` with `appendHeld` under the main lock, then read again.
- For a scan: pass `runner` (replace a spent one), `consent`, `notes`, `indexer`; for rerun, pass `formSources` in `maintenance.ts` under `sourceGuard`; the source must yield the same session id.
- The docs do not yet tell of native ids, copy lines, the judgement of tool pairs, cut lines, or that Codex prompts are never `typed` and some outputs are always dropped.

## Key Files
- `packages/archive/src/agents/form.ts` - the reader interface
- `packages/archive/src/agents/ingest.ts` - `ingestSession`, `replayForm`
- `packages/archive/src/agents/identity.ts` - ids, keys, digests
- `packages/archive/src/agents/read-state.ts`, `store/key-table.ts` - what a read keeps in memory
- `packages/archive/src/agents/codex.ts`, `pi.ts`, `kimi.ts`, `qwen.ts`, `gemini.ts`, `goose.ts`, `opencode*.ts`, `lines.ts`, `files.ts`, `tree.ts`, `rows.ts` - the readers and their shared parts
- `packages/archive/src/agents/scan.ts`, `cache.ts`, `decision.ts`, `table.ts`, `readers.ts`, `wake.ts`, `capture/agent-rounds.ts`, `capture/source-root.ts` - the scan
- `packages/archive/src/agents/add.ts`, `agents/public-form.ts` - `archive add`
- `packages/archive/src/install/machine-file.ts`, `install/text-insert.ts` - the list of projects and the inserts
- `packages/archive/src/install/agent-entries.ts`, `mcp/agent.ts`, `mcp/roots.ts`, `mcp/work.ts`, `packages/cli/src/commands/mcp.ts` - the entries and the server for other agents
- `packages/cli/src/hook.ts`, `packages/archive/src/hook-source.ts`, `hook-misses.ts`, `agents/start-hook.ts`, `agents/served.ts` - which agent a hook serves
- `packages/archive/src/agents/origin.ts`, `agents/decision-read.ts`, `public-guards.ts` - origin, `mayUse`, `projectFolders`
- `packages/archive/src/agents/tools.ts`, `redact/secret-files.ts`, `redact/late-output.ts` - tool tables and the rule
- `packages/archive/src/store/agent-file.ts`, `store/writer.ts`, `store/held.ts` - side file, write order, held list
- `packages/contract/src/types.ts`, `parse.ts`, `names.ts` - frozen forms
- `tests/helpers/probe-results.ts`, `packages/archive/test/probe/results.json`, `tests/helpers/agent-table.ts` - the proofs of the active rows, and tables with fixed active rows for tests
- `tests/mixed-versions.test.ts` - released versions and this build on one store (`npm run test:mixed`, its own CI job)
- `tests/helpers/form-source.ts`, `tests/helpers/agent-session.ts` - form sources and row builders for tests
- `packages/archive/test/agent-ingest.test.ts`, `agent-<name>.test.ts` (one for each reader), `agent-copies.test.ts`, `rerun.test.ts`

## Related
- `.devflow/features/archive-foundation/KNOWLEDGE.md` - the store, locks, redaction and the Claude Code capture path
