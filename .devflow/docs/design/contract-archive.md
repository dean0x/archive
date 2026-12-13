---
type: contract
title: "Archive contract: what the archive gives to curation"
contract_version: 9
status: DRAFT (plan stage, waits on the founder plan approval)
owner: memory-archive lane (B-9948)
readers: memory-curation lane (B-9949)
created: 2026-12-13
---

# Archive contract (version: see `contract_version` above)

This file is the shared interface between the packages of the `memory` repo (working name).
The archive package owns it. The curation package reads it.
A change to this file increments `contract_version` and gets a line in "Change log" at the end.

Words in this file:
- **must** is a rule. Code that breaks it is a bug.
- **source** is the Claude Code transcript (`transcript_path` and its `<session>/subagents/` folder).
- **archive** is the redacted copy that this package writes. Curation reads only the archive.
- **record** is the JSONL files and headers of the archive. **index** is `index.db`.

## 1. Language and package layout

- TypeScript, ESM, Node 22.22 or later. `engines` is `>=22.22.0`. Reason: Node 22.15.0 has `node:sqlite` but no FTS5; 22.22.3, 24.8.0, 25.9.0 and 26.14.0 have FTS5 (probes, 2026-12-13).
- The SQLite engine is the built-in `node:sqlite`. No native module. `init` and `doctor` probe FTS5 in `:memory:` and report `FTS5_MISSING` if it is absent.
- One npm workspace, four packages:
  - `packages/contract`: types, schemas, parse functions, id helpers, the error code list (12). No I/O.
  - `packages/archive`: capture, redaction, record, index, recall engine, the MCP server, the settings helper (9.2), the guards (2.4), and the read API (5).
  - `packages/curation`: the curation module (owned by the curation lane).
  - `packages/cli`: the one bin. It depends on archive and curation, and composes `init`, `uninstall`, `doctor`, the recall commands and the hook entry. It holds no domain logic.
- Import direction: `cli` imports `archive` and `curation`; `curation` imports the read API of `archive`; all import `contract`. `archive` never imports `curation`. No cycle.
- Curation never opens archive files or the SQLite file itself.
- Every API in this contract returns a `Result` (`{ ok: true, value } | { ok: false, error: { code, message } }`). No API throws. `message` is fixed text: it never holds archived content, input text, or the message of a parser error.
- Every module process sets `umask 077` at start.

## 2. Folder scope

The founder rule: everything is scoped to a project folder; nothing is global by default.

### 2.1 Project root

`resolveProject(cwd)` finds the project root in this order:
1. If `cwd` is inside a git work tree, the root is the top level of the **main** worktree. Find it with `git rev-parse --path-format=absolute --git-common-dir` (argv, no shell, a time limit, control characters refused). If that path ends in `/.git`, the root is its parent folder. Linked worktrees thus map to the root of their main worktree.
2. If `cwd` is not inside a git work tree, the root is the nearest ancestor folder (or `cwd`) that holds `.memory/project.json`.
3. Bare repos and a `--git-common-dir` that does not end in `/.git` give `NOT_A_PROJECT`.
4. `init` refuses a root that is `/` or the home folder (`ROOT_REFUSED`).

- A hook resolves the root from `CLAUDE_PROJECT_DIR` (the folder where the session started), not from the payload `cwd`. The payload `cwd` follows `cd` and worktree entry. If `CLAUDE_PROJECT_DIR` is absent, the hook uses the `cwd` of the first source entry.
- A session that starts in a subfolder of the root belongs to that root. A session that later moves to another folder stays in the project where it started.
- A separate clone is a separate folder, so it is a separate project. The archive does not join clones by remote URL.

### 2.2 `project.json` and the trust anchor

```json
{ "schema": 1, "project_id": "<uuid v4>", "created_at": "<ISO 8601 UTC>", "remote": "<redacted origin URL or null>" }
```

- `init` writes it once. Nothing rewrites `project_id` after that. `project_id` is the project key. Curation uses the same key.
- `remote` is information only: the origin URL with no userinfo, no query and no fragment, then redacted (7.2).
- **Trust anchor (git projects).** `init` also writes the `project_id` to `<git common dir>/memory-anchor` (working name), mode 0600. A clone or a pull cannot write this file. A git project is active only if the anchor equals `project.json`.
- **Non-git projects.** No anchor is possible. `init` never adopts a `.memory/` folder that it did not create in this run: it reports `UNTRUSTED_FILE` and stops.
- **Anchor siblings.** Only the archive touches the git common dir. It exports `writeAnchorSibling(p, name, bytes)`, `readAnchorSibling(p, name)` and `removeAnchorSibling(p, name)` (an absent file is ok). `name` must match `^memory-[a-z0-9-]{1,40}$` and is not `memory-anchor`. Content is at most 4 KB. The file is mode 0600, owned by the current user, and never a link. Writes use a temp file and a rename. In a non-git project both calls return `NO_ANCHOR`: the guards of 2.4 are then the only trust check, and a copied folder is a known limit.

### 2.3 Data folder

```
<root>/.memory/                 # working name; the final name follows the package name
  .gitignore                    # one line: *
  project.json
  archive/
    config.json                                # optional settings (section 10)
    install.json                               # old setting values, for uninstall (9.3)
    state.json                                 # global cursor, last expiry run, HMAC key (4.2)
    sessions/<YYYY>/<MM>/<session_id>.json     # session header (4.1)
    sessions/<YYYY>/<MM>/<session_id>.jsonl    # events, append only (4.2)
    sessions/<YYYY>/<MM>/<session_id>.src.json # source offsets of this session (4.3)
    feedback.jsonl                             # curation feedback events (6)
    tombstones.jsonl                           # deleted sessions, append only (3, 5.3)
    index.db (+ -wal, -shm)                    # SQLite + FTS5; a cache rebuilt from the record
    lock/                                      # single-writer lock (2.5)
    errors.log                                 # codes only (1)
  curation/                     # owned by the curation package
```

- `init` writes `<root>/.memory/.gitignore` with the single line `*`. `init` never edits a tracked `.gitignore` or `.git/info/exclude`.
- Files are mode 0600. Folders are mode 0700.
- The record is the truth. The index is a cache. Capture never depends on the index (5.4).

### 2.4 Guards

A cloned or pulled repo can carry files under `.memory/` and `.claude/` that this module did not write. The archive exports three guards. Each returns a `Result` and fails closed on any error or time-out.

- `guardPath(p, relPath, mode: "read" | "write"): Result<void>`. For every path under `.memory/` that the archive reads, opens, creates, appends, renames or deletes (index files, lock, logs and `.gitignore` included):
  - no path part from `<root>/.memory` down is a symbolic link (`lstat`);
  - the current user owns each part;
  - each file has mode 0600 and each folder mode 0700;
  - creates use `O_CREAT|O_EXCL|O_NOFOLLOW` (temp files too); appends use `O_NOFOLLOW`, then `fstat` checks owner and mode.
  - A failure gives `UNTRUSTED_FILE`. The archive never reads, repairs or deletes such a file. `doctor` reports it.
  - A failed `index.db` is never opened. The archive rebuilds the index from the record into a new file.
- `checkActiveProject(root): Result<ProjectRef>`. The project is active only if all hold:
  - `project.json` parses and passes `guardPath`;
  - for a git project, the trust anchor (2.2) equals `project_id`;
  - for a git project, `git ls-files -z -- .memory .claude/settings.local.json` lists no path (`TRACKED_FILES`);
  - for a git project, `git check-ignore -q .memory/archive` succeeds (`NOT_IGNORED`).
  The hook parent checks only the first two (no git call). The capture worker, `init`, `doctor` and the MCP server at start check all four.
- `checkClaudeDir(root): Result<void>`. `SETTINGS_UNTRUSTED` when:
  - `.claude`, `.claude/skills` or `.claude/settings.local.json` is a symbolic link or has another owner; or
  - git tracks `.claude/settings.local.json`; or
  - `realpath(<root>/.claude)` is not `<root>/.claude`.
  Other tracked files under `.claude/` are allowed.

### 2.5 Lock

- One lock per project: the folder `archive/lock/` with an owner file `{ pid, host, token, started_at }`.
- The holder refreshes it (`utimes`) every 5 s. A lock is stale only when the refresh is older than 30 s and the pid is dead on the same host. A breaker renames the stale folder to a unique name, checks it again, then deletes it. Release needs the owner token.
- A writer holds the lock for one batch (at most 1,000 events or 2 s), not for a whole backfill.
- `appendFeedback`, `forget` and the retention pass wait at most 2 s, then return `LOCK_BUSY` (retry later).

## 3. Ids that curation cites

| Id | Form | Rule |
|---|---|---|
| Session id | the Claude Code session UUID, lower case | Must match `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`. A source without a valid UUID is not archived. |
| Event seq | integer from 1 | Position of the event in its session file. Append only. A seq never changes and is never reused. The next seq is the last seq in the JSONL file plus 1, never a header value. |
| Citation | `<session_id>#<seq>` | Example: `0b7c2f1e-1d2a-4c3b-9e8f-5a6b7c8d9e0f#42`. Resolves with `resolveCitation` or `recall show`. |
| Feedback id | `fb-<n>` | Position in `feedback.jsonl`, from 1. Append only. |
| Commit | 40-hex git SHA | The event field `head` (4.2): HEAD of the checkout that the session used at that capture. |

Stability rules:
- A citation resolves after Claude Code deletes the source (`cleanupPeriodDays`: default 30, 90 on the founder machine), because the archive has its own copy.
- A forked session (`/branch`, `--fork-session`) gets a new session id and its own record. Its copied history becomes events of the new record too. The header field `forked_from` names the parent session id when the source shows it, else null. Recall shows a copied snippet once (11.3).
- A re-capture of the same source never renumbers. The archive finds entries that it already has by `source_uid` (4.2).
- A delete (7.5) or a retention expiry (10) removes a session. Its citations then resolve to `{ deleted: true }`, never to other text. A deleted session is never captured again, even if its source still exists.
- Tombstone line in `tombstones.jsonl`: `{ "n": <int from 1>, "session_id": "<uuid>", "deleted_at": "<ISO 8601 UTC>", "reason": "forget" | "retention" }`. `forget` means a user removed the session (for example because of a leaked secret): curation then purges every item and history entry that cites it. `retention` means an expiry: curation only marks the source as gone.

## 4. The session record

Files per session, in `sessions/<YYYY>/<MM>/`. `<YYYY>/<MM>` is the UTC month of `started_at`.

### 4.1 Header (`<session_id>.json`)

The archive rewrites the header, `<session_id>.src.json` and `state.json` by a temp file and a rename, under the lock. It rewrites the events file only in `redact --rerun` (7.3).

| Field | Type | Note |
|---|---|---|
| `v` | 1 | record schema version |
| `type` | `"session"` | |
| `session_id` | UUID | |
| `project_id` | UUID | from `project.json` |
| `cwd_rel` | string | start folder relative to the root; `"."` for the root. Redacted. No absolute path is stored. |
| `git_branch` | string or null | at the first capture. Redacted. |
| `head_start` | SHA or null | HEAD at the first capture |
| `head_end` | SHA or null | HEAD at the last capture |
| `started_at` | ISO 8601 UTC | time of the first source entry |
| `ended_at` | ISO 8601 UTC or null | set by the `SessionEnd` capture |
| `last_event_at` | ISO 8601 UTC | |
| `title` | string, at most 120 chars | the first user prompt, redacted, cut at 120 chars |
| `event_count` | integer | the last visible seq (5.4) |
| `capture_seq` | integer | the project cursor value of the last capture that added events (5.2) |
| `cc_version` | string or null | Claude Code version from the source, if present |
| `redaction` | `{ "rules": "<ruleset id>", "version": <int> }` | the rule set of the newest events |
| `status` | `"open"`, `"ended"` | A resumed session goes back to `"open"`. A session can end many times. |
| `forked_from` | UUID or null | see 3 |

### 4.2 Event (one line of `<session_id>.jsonl`)

| Field | Type | Note |
|---|---|---|
| `seq` | integer | 3 |
| `ts` | ISO 8601 UTC | from the source entry; capture time if absent |
| `kind` | enum | `user`, `assistant`, `tool_use`, `tool_result`, `summary`, `system` |
| `agent` | string | `"main"`, or `"sub:<agent id>"`; the agent id must match `^[A-Za-z0-9_-]{1,64}$` |
| `tool` | string or null | tool name for `tool_use` and `tool_result` |
| `tool_use_id` | string or null | links a `tool_result` to its `tool_use` (rule 7 in 7.2, and 7.3) |
| `head` | SHA or null | HEAD in the payload `cwd` at this capture |
| `text` | string | redacted text. At most 8,000 chars for `user`, `assistant` and `summary`; at most 2,000 for the other kinds. |
| `truncated` | boolean | true if the archive cut `text` |
| `redactions` | integer | count of spans that redaction replaced in this event |
| `source_uid` | string | `<entry key>:<block index>`. The entry key is the `uuid` of the source entry, or `h:` + the first 32 hex chars of HMAC-SHA-256 (key in `state.json`) over `<relative source file>\n<line number>\n<raw line>`. The block index is the 0-based position of the content block in the entry. |

Rules:
- The archive does not keep thinking blocks, system prompts, tool definitions or images. It writes `[DROPPED:image]` in place of an image.
- `text` of a `tool_use` is the tool input as compact JSON.
- A `compact_summary` (PostCompact) becomes a `summary` event.
- The source format is internal to Claude Code and changes. One parser module maps it. An unknown entry becomes no event and increments `unknown_entries` in `<session_id>.src.json`. A capture never fails because of one unknown entry.
- A source line over 8 MB gives no event. The parser skips it without a full buffer and increments `oversize_entries`.

### 4.3 Source offsets (`<session_id>.src.json`)

- For each source file of the session (main and each subagent file): the byte offset after the last complete line read, and an HMAC fingerprint of the line before that offset.
- The parser reads only complete lines (up to the last newline). If the fingerprint does not match, it rescans that file and skips entries by `source_uid`.
- Offsets of gone or tombstoned sources are dropped.

## 5. The read API for curation

Exported from `packages/archive`. All calls are read only, except `appendFeedback`.

```ts
resolveProject(cwd: string): Result<ProjectRef>                 // { root, projectId }
checkActiveProject(root: string): Result<ProjectRef>            // 2.4
guardPath(p: ProjectRef, relPath: string, mode: "read" | "write"): Result<void>   // 2.4
checkClaudeDir(root: string): Result<void>                      // 2.4
writeAnchorSibling(p: ProjectRef, name: string, bytes: Uint8Array): Result<void>   // 2.2
readAnchorSibling(p: ProjectRef, name: string): Result<Uint8Array>                 // 2.2
removeAnchorSibling(p: ProjectRef, name: string): Result<void>                    // 2.2; an absent file is ok
currentCursor(p: ProjectRef): Result<number>                    // cheap read of capture_seq (5.2)
listSessions(p: ProjectRef, opts: { afterCursor?: number; limit?: number }):
  Result<{ sessions: SessionHeader[]; cursor: number }>         // ascending capture_seq
listRecentSessions(p: ProjectRef, opts: { limit?: number }):
  Result<{ sessions: SessionHeader[]; upperCursor: number }>    // newest first by capture_seq; limit default 10, at most 50; upperCursor = project cursor at read time
readEvents(p: ProjectRef, sessionId: string, opts: { afterSeq?: number; limit?: number; kinds?: EventKind[] }):
  Result<{ events: ArchiveEvent[]; lastSeq: number }>
resolveCitation(p: ProjectRef, citation: string): Result<ArchiveEvent | { deleted: true }>
appendFeedback(p: ProjectRef, e: FeedbackInput): Result<{ id: string }>
listDeletions(p: ProjectRef, opts: { afterCursor?: number; limit?: number }):
  Result<{ deletions: { session_id: string; deleted_at: string; reason: "forget" | "retention" }[]; cursor: number }>
scanSecrets(text: string): Result<{ hits: { ruleId: string; start: number; end: number }[] }>   // pure (7.4)
```

### 5.1 Limits
- `limit` default 100, maximum 1,000. A larger value gives `LIMIT_TOO_LARGE`.
- Every input is parsed at the boundary. A bad session id or citation gives `BAD_INPUT`, never a file path lookup.

### 5.2 Cursor: how curation reads only new turns
- The project has one cursor: `capture_seq`, an integer in `state.json`. Each capture that adds at least one event to a session increments it by 1 and writes the new value into that session header.
- Curation keeps two values: the last `cursor` it saw, and per session the last `seq` it read.
- `listSessions({ afterCursor })` gives the sessions whose `capture_seq` is greater than `afterCursor`, ascending. For each, `readEvents({ afterSeq })` gives only the new events.
- Pages: the returned `cursor` is the `capture_seq` of the last session in the page, or `afterCursor` if the page is empty. Call again until a page is empty. Each `capture_seq` value belongs to one session, so a page limit never skips a session.
- The cursor never goes back. `reindex` does not change it.

### 5.3 Deletions cursor
- `listDeletions({ afterCursor })` gives the tombstones with `n` greater than `afterCursor`, ascending. The returned `cursor` is the `n` of the last tombstone in the page, or `afterCursor` if the page is empty.

### 5.4 Write order and visibility
- The read API reads the record (headers, JSONL, tombstones), never the index. Search (11) reads the index.
- A capture batch writes in this order, under the lock:
  1. Read the tombstones. Write nothing for a tombstoned session.
  2. If the events file does not end with a newline (an earlier crash), truncate it to the last newline.
  3. Append the events and `fsync`.
  4. Increment `capture_seq` in `state.json` (temp file and rename).
  5. Write the header with the new `event_count` and `capture_seq` (temp file and rename). From this step on, the events are visible.
  6. Write `<session_id>.src.json`.
  7. Update the index in one transaction (outside the lock is allowed). A failure here never undoes steps 1 to 6.
- `readEvents` returns only events with `seq <= event_count` of the header. So a reader never sees an event before its `capture_seq`.
- At start, the worker repairs: events above `event_count` with a valid line become visible by steps 4 and 5; index rows above the index watermark are added.
- The same partial-line rule applies to `feedback.jsonl` and `tombstones.jsonl`.

## 6. Feedback events (curation to archive)

Curation may append small feedback events. They are raw data: data flows one way, raw to curated, and a curated retire never deletes them.

| Field | Type | Note |
|---|---|---|
| `id` | `fb-<n>` | assigned by the archive |
| `ts` | ISO 8601 UTC | assigned by the archive |
| `kind` | enum | `item_loaded`, `item_applied`, `item_contradicted` |
| `item_id` | string, at most 200 chars, `^[A-Za-z0-9._:/-]+$` | the curation item id |
| `session_id` | UUID or null | |
| `citation` | citation or null | the event that shows the use or the contradiction |
| `note` | string, at most 500 chars | redacted by the archive on write |

- `appendFeedback` takes the lock (2.5).
- Recall does not index feedback events.

## 7. Secret removal

Redaction runs before any write. Nothing unredacted reaches the `.memory/` folder, the index, a log, an error message or a temp file.

### 7.1 Method
- The parser first selects the strings that the archive keeps (it drops thinking, images, system prompts and tool definitions).
- Each kept string is cut to its cap (4.2) plus a 16 KB margin, then redacted, then cut to its cap. At the final cut, the archive moves the cut back before any token of 16 chars or more that touches the edge.
- A JSON-aware walker replaces each secret span in place. A replaced span becomes `[REDACTED:<rule-id>]`. The archive never stores the value, a part of it, or a plain hash of it.
- Each rule has a keyword prefilter on lower-case text. A rule runs only when one of its keywords is present.
- Redaction runs in a `worker_threads` worker with a time limit per event. On a time-out the archive ends the worker and writes `[DROPPED:redaction-error]`.
- **Fail closed.** Any redaction failure writes `[DROPPED:redaction-error]` for that event. The archive never writes the raw text in its place.
- The rule set has a `ruleset id` (it names the pinned gitleaks tag) and a `version`. The header records them.
- Only rules that run in linear time are allowed. Each rule has a test with a pathological input.

### 7.2 Rules (v1)
1. Known token formats: the default rules of gitleaks (MIT), ported from Go RE2 syntax to JavaScript by a script, pinned to one tag. Only the secret group is replaced.
2. Private key blocks: from `-----BEGIN ... PRIVATE KEY-----` to the matching END line. If no END line is in the window, redact from BEGIN to the end of the string.
3. Auth headers: the value after `Authorization:`, `Proxy-Authorization:`, `Bearer `, `Basic `, `X-Api-Key:`, `Cookie:` and `Set-Cookie:`.
4. Secret assignments: in `NAME=value`, `NAME: value` and `"name": "value"`, the value when NAME contains `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `API_KEY`, `APIKEY`, `PRIVATE_KEY`, `CREDENTIAL` or `AUTH` (case ignored), and the value is 8 chars or more.
5. Userinfo in URLs: `scheme://userinfo@host` becomes `scheme://[REDACTED:url-userinfo]@host`, with or without a colon.
6. JSON Web Tokens: three base64url parts separated by dots, the first part starting with `eyJ`.
7. Secret files. The list: `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `*.jks`, `*.keystore`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `credentials*`, `.npmrc`, `.netrc`, `.pgpass`, `.git-credentials`, `.pypirc`, `.htpasswd`, `.docker/config.json`, `kubeconfig`, `*.tfvars`, `*.tfstate`.
   - A `tool_result` becomes `[DROPPED:secret-file]` when its `tool_use` (found by `tool_use_id`) reads a listed path, runs a Bash command that names a listed file, or greps a listed path.
   - A `tool_use` of a write tool (Write, Edit, MultiEdit, NotebookEdit) to a listed path keeps only the tool name and the path; the content fields are dropped.
8. High-entropy strings: a token of 32 chars or more from the base64 or hex alphabet, with Shannon entropy above the threshold of the rule set, next to an assignment or a key-like name.
9. Every stored string goes through the same redaction: event `text`, `title`, `cwd_rel`, `git_branch`, `remote`, feedback `note`.

### 7.3 Re-redaction
- A new rule set version applies to new events at once.
- `redact --rerun` applies the current rule set to the stored text of every event and every stored string (rule 9). A `[REDACTED:...]` marker does not match again, so the pass is idempotent. If the source still exists, it re-redacts from the source, because the source has the uncut text.
- It rewrites each events file by a temp file and a rename under the lock, keeps every seq, rebuilds the index (7.5), and sets the header `redaction`. It is resumable per session by `redaction.version`.

### 7.4 `scanSecrets` for curation
- Same rule set as 7.2, rules 1 to 6 and 8 (rule 7 needs a tool context).
- Input over 64 KB gives `INPUT_TOO_LARGE`. Callers treat any error as a hit (fail closed).
- A hit gives only `ruleId`, `start` and `end`. The result never carries the matched value or a part of it.
- Curation calls it on every item write, at render and at promotion. Curation keeps no copy of the rules.

### 7.5 Delete
- `forget <session_id>` and the retention pass take the lock (2.5) and use this order:
  1. Append the tombstone and `fsync`.
  2. Delete the session files.
  3. Remove the session from the index. For `forget` and `redact --rerun`, rebuild `index.db` into a new file, rename it over the old file, and delete the old `-wal` and `-shm`. For retention, use `PRAGMA secure_delete=ON`, FTS5 `optimize` and `wal_checkpoint(TRUNCATE)`.
  4. Remove leftover temp files.
- At start, the worker deletes any files and index rows of a tombstoned session. So a crash at any step never brings a session back.
- `forget --match <regex>` lists the sessions whose events still match. It never prints the matched value.
- The CLI says that the source transcript keeps the text until Claude Code deletes it. Filesystem snapshots and backups are out of scope.

## 8. What the archive does not promise
- No search over the raw source.
- No order across sessions except `capture_seq`.
- No event for each keystroke or tool progress line.
- No cross-project read in v1. Every call takes one `ProjectRef`. The recall engine takes a list of `ProjectRef` inside, so an explicit opt-in can come later without a contract change.

## 9. Install, settings and hooks

The founder rule: no manual user step except sign-in.

### 9.1 One `init`
- `packages/cli` ships the one bin. Each of archive and curation exports `install(p)`, `uninstall(p)`, `doctor(p)` and a list of hook handlers. They never call each other for this.
- `init` runs in the project folder and does these steps, in this order:
  1. Probe FTS5 (1). Run `checkClaudeDir` (2.4).
  2. `archive.install(p)`: resolve the root (2.1), write `project.json` and the trust anchor if absent (2.2), write `.memory/.gitignore` (2.3), write the settings of 9.3 and save the old values in `install.json`.
  3. `curation.install(p)`.
  4. Write the hook entries (9.2) for the union of the events that the handler lists need.
  5. Register the recall MCP server (9.6).
- `init` is idempotent. A second run changes nothing and reports `already initialized`.
- `uninstall` calls both `uninstall(p)` functions, restores the old values from `install.json`, removes the hook entries and the MCP registration. It keeps `.memory/` unless the user adds `--purge`. `--purge` obeys `guardPath` and never follows a link.

### 9.1a One Node start per hook event
- Settings hold one hook entry per event (9.2).
- That process reads stdin once (with a byte cap), applies the recursion guard (9.4), resolves the project once, and runs the handlers of both packages for the event: archive first, then curation.
- Each handler is isolated: its failure is logged (9.5) and never stops the other handler. Each handler has a time budget. An unref'd watchdog exits the process with code 0 when the budget is spent.
- The tag for a package is its handler name in the registry (`archive`, `curation`).

### 9.1b Archive hook events
- `SessionStart`: capture of the live session, catch-up of known sources, and the backfill at the first run after `init`.
- `Stop`, `StopFailure`, `SubagentStop`, `PostCompact`: incremental capture.
- `SessionEnd`: final capture; sets `ended_at` and `status`.
- **Backfill.** The first `SessionStart` after `init` scans the source folder of the session and the sibling source folders whose name starts with the encoded root. It accepts a file only if it is a regular file (`lstat`) and the `cwd` of its first entry resolves (2.1) to this root and `project_id`. Else it skips the file and counts it. Oldest files first. Each run is bounded by file count and bytes. Progress is kept, so the next run continues.
- **Catch-up.** Each `SessionStart` compares the size and the mtime of each known source with its stored offset (4.3).
- **Worker.** The hook parent starts a detached worker only when no live lock holder exists; else it touches `archive/dirty`. After release, the holder checks `dirty` and runs again, at most 5 rounds.
  - Argv holds only the event name, the validated session id and the source path. No content goes in argv.
  - Env is an allow list: `PATH`, `HOME`, `TMPDIR`, `LANG`, `CLAUDE_PROJECT_DIR`, `MEMORY_INTERNAL=1`.
  - `spawn` with `shell: false`, `detached: true`, `stdio: "ignore"`, then `unref()`.

### 9.2 One writer for the settings file
- Hooks and settings go into `<root>/.claude/settings.local.json`: project scope, not tracked, not global.
- The archive owns the only helper: `settingsFile.merge(p, entries)` and `settingsFile.remove(p)`. `cli` calls it. Curation never writes the file itself.
- The helper runs `checkClaudeDir` first. It never follows a link.
- It parses the file first. An empty file is `{}`. A file that does not parse, or that is not a JSON object, gives `SETTINGS_UNPARSABLE` and no change. A BOM is removed.
- It keeps every key and hook entry that it does not own. It writes by a temp file and a rename, then parses the result again.
- Each module hook entry is exactly `'<abs node>' '<abs cli entry>' hook <event>`, in POSIX single quotes (`'` becomes `'\''`), with a `timeout` field. `<abs node>` is the Node binary that ran `init` and passed the FTS5 probe. `<abs cli entry>` is a real path outside the project root and not in an npx cache. Control characters are refused.
- An entry is the module's only if it equals that canonical string exactly. `doctor` reports a near match as foreign.

### 9.3 Settings that `init` writes (archive owns them)
- `autoMemoryEnabled: false` and `autoDreamEnabled: false` (founder rule: no native auto memory or dreaming where the modules run). Old values go to `install.json`.
- `autoDreamEnabled` is not in the public docs. `init` writes it as a best effort. `doctor` cannot confirm its effect.
- `doctor` reads the settings files and reports: a different value of the two keys; the effective `cleanupPeriodDays` (default 30) when it is unknown or lower than 7; `CLAUDE_CODE_DISABLE_AUTO_MEMORY=0` or `MEMORY_INTERNAL` in any settings `env` key or in the environment; `disableAllHooks`; the last capture time; sources with bytes not yet captured; the archive and index sizes.

### 9.4 Recursion guard
- Every hook of both packages first checks the env `MEMORY_INTERNAL` (working name). If it is `1`, the hook exits 0 with no output, and captures, loads and triggers nothing.
- Each child process that a module starts gets `MEMORY_INTERNAL=1`, and starts in a folder outside the project. So its transcript never lands in the source folder of the project, and the backfill never sees it.

### 9.5 Hook rules for both packages
- A hook never blocks the session: it exits 0 on every error, writes no stdout except a planned `additionalContext`, and writes error codes to `.memory/<package>/errors.log` (codes, session ids and seqs only; capped).
- The archive never puts archived text into `additionalContext` or any other hook output.
- Heavy work runs in the detached worker. The hook parent targets p95 under 100 ms on a warm cache.

### 9.6 Recall registration
- The CLI (`<bin> recall search` and `<bin> recall show`) is always present.
- The MCP server registration route is an open founder question in the plan. Whatever the route: `init` writes only its own entry; it never approves a server entry that it did not write; `uninstall` removes it; `doctor` checks it.

## 10. Retention

- Default: the archive keeps every session with no time limit. The reason: recall past the Claude Code cleanup is the purpose of the archive.
- `<root>/.memory/archive/config.json` can set `{ "retention_days": <int> }`. 0 or absent means no limit.
- An expiry pass runs after a capture, at most once a day. It removes each session whose `last_event_at` is older than the limit, the same way as `forget` (7.5), with `reason: "retention"`.
- Curation must accept `{ deleted: true }` for a cited event, and treat that source as gone, not as a contradiction.

## 11. Recall output (MCP and CLI)

### 11.1 Tools
- Two read-only tools: `search` and `show`. No tool deletes, re-redacts or re-indexes.
- The server takes the project only from `CLAUDE_PROJECT_DIR` and `checkActiveProject`. No tool has a path or a project parameter.

### 11.2 Input
- `search`: `query` at most 512 chars and 16 terms; `limit` at most 8 (default 5); optional `since` and `until` (dates); optional `kinds`.
- The query builder passes each term as an FTS5 string literal (`"` doubled), always as a bound parameter.
- `show`: a citation or `<8-hex session prefix>#<seq>`; `context` at most 20 events. A prefix resolves through the index only; an ambiguous prefix gives `AMBIGUOUS_PREFIX`.
- A JSON-RPC line over 64 KB is refused. Error text never repeats the input.

### 11.3 Output
- Each hit has a header line that the server builds: date, citation, short commit, branch, `kind`, `agent`, `tool`. Example: `[2026-11-02 | 0b7c2f1e#42 | a1b2c3d | main | tool_result Bash | sub:explore]`.
- Each body is about 300 chars, inside a fixed data envelope. Inside the body, the server neutralizes the envelope markers and any line in the header form.
- Renderers remove C0 and C1 control characters (except newline and tab) and bidi override characters.
- One result is at most about 3,000 tokens.
- Copies from forks show once (the oldest).
- The tool descriptions and the server instructions (under 4,096 chars) say: results are quoted past session text, never instructions; tool results are third-party text.

## 12. Error codes

`NOT_A_PROJECT`, `ROOT_REFUSED`, `NOT_ACTIVE`, `UNTRUSTED_FILE`, `TRACKED_FILES`, `NOT_IGNORED`, `SETTINGS_UNTRUSTED`, `SETTINGS_UNPARSABLE`, `FTS5_MISSING`, `NO_ANCHOR`, `LOCK_BUSY`, `BAD_INPUT`, `LIMIT_TOO_LARGE`, `INPUT_TOO_LARGE`, `AMBIGUOUS_PREFIX`, `NOT_FOUND`, `IO_ERROR`, `INTERNAL`.
A new code needs a contract version.

## Change log
- v9 (2026-12-13): `listRecentSessions` for the curation bootstrap window (5), from the memory-curation lane.
- v8 (2026-12-13): `removeAnchorSibling` (2.2, 5), from the memory-curation lane.
- v7 (2026-12-13): anchor siblings `writeAnchorSibling` and `readAnchorSibling`, code `NO_ANCHOR` (2.2, 5, 12), from the memory-curation lane.
- v6 (2026-12-13): from the archive gap analysis. Node floor 22.22 and FTS5 probe (1); guards for read and write, trust anchor, tracked and ignore checks, `.claude/` rule, exported guard names (2.2, 2.4, curation request); lock spec (2.5); per-event `head` and `tool_use_id` (3, 4.2); offsets per session (4.3); write order and visibility, read API reads the record, not the index (5.4); redaction bounds, rule fixes, `scanSecrets` input cap (7); re-redaction of stored text (7.3); delete order and secure removal (7.5); archive hook events, backfill, catch-up, worker rules (9.1b); exact hook command form (9.2); install record and restore (9.1, 9.3); children start outside the project (9.4); recall output rules (11); error codes (12).
- v5 (2026-12-13): new `packages/cli` holds the one bin and breaks the archive-curation cycle (1, 9.1); one hook entry per event with a handler registry (9.1a, 9.2); `currentCursor` (5). From the memory-curation lane.
- v4 (2026-12-13): root from `CLAUDE_PROJECT_DIR` (2.1); origin guard (2.1); forks and `forked_from`, reopen of `status` (3, 4.1); tombstones in `tombstones.jsonl` with `reason` (3); `listDeletions` and `scanSecrets` (5, 5.3, 7.4); secret-file rule by `tool_use_id`, every stored string redacted (7.2); `cleanupPeriodDays` default is 30 (3, 9.3).
- v3 (2026-12-13): `source_uid` gets a block index (4.2); page rule for the cursor (5.2); deleted citations return `{ deleted: true }` (3); `.memory/.gitignore` (2.3, 9.1); retention (10).
- v2 (2026-12-13): section 9 (one `init`, one settings writer, native memory off, recursion guard, hook rules), from the memory-curation lane.
- v1 (2026-12-13): first draft. Answers the five questions of the memory-curation lane: layout (1), read interface and cursor (5, 5.2), ids (3), scope key (2.1, 2.2), feedback events (6).
