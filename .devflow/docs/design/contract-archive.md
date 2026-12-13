---
type: contract
title: "Archive contract: what the archive gives to curation"
contract_version: 1
status: DRAFT (plan stage, waits on the founder plan approval)
owner: memory-archive lane (B-9948)
readers: memory-curation lane (B-9949)
created: 2026-12-13
---

# Archive contract v1

This file is the shared interface between the two packages of the `memory` repo (working name).
The archive package owns it. The curation package reads it.
A change to this file increments `contract_version` and gets a line in "Change log" at the end.

Words in this file:
- **must** is a rule. Code that breaks it is a bug.
- **source** is the Claude Code transcript (`transcript_path` and its `<session>/subagents/` folder).
- **archive** is the redacted copy that this package writes. Curation reads only the archive.

## 1. Language and package layout

- TypeScript, ESM, Node 22.13 or later (the first Node 22 without a flag for `node:sqlite`).
- One npm workspace, three packages:
  - `packages/contract`: types, JSON schemas, the parse functions and the id helpers. No I/O.
  - `packages/archive`: capture hooks, redaction, store, index, recall (MCP server and CLI), and the read API below.
  - `packages/curation`: the curation module (owned by the curation lane).
- Curation imports the read API from `packages/archive`. Curation never opens archive files or the SQLite file itself.
- The SQLite engine is the built-in `node:sqlite` (FTS5 is present: probe on Node 22.22.3 and 24.8.0, 2026-12-13). No native module.
- Every API in this contract returns a `Result` (`{ ok: true, value } | { ok: false, error: { code, message } }`). No API throws.

## 2. Folder scope

The founder rule: everything is scoped to a project folder; nothing is global by default.

### 2.1 Project root

`resolveProject(cwd)` finds the project root in this order:
1. If `cwd` is inside a git work tree, the root is the top level of the **main** worktree. Find it with `git rev-parse --path-format=absolute --git-common-dir`. If that path ends in `/.git`, the root is its parent folder. Linked worktrees thus map to the root of their main worktree.
2. If `cwd` is not inside a git work tree, the root is the nearest ancestor folder (or `cwd`) that holds `.memory/project.json`.
3. Bare repos and a `--git-common-dir` that does not end in `/.git` give `NOT_A_PROJECT`.

A project is **active** only if `<root>/.memory/project.json` exists and parses. The capture hooks do nothing (exit 0, no output) for a folder that is not active.

- A separate clone is a separate folder, so it is a separate project. The archive does not join clones by remote URL. The `remote` field (2.2) lets curation do that later, if the founder wants it.
- A session whose `cwd` is a subfolder of the root belongs to that root.
- A session that changes folders mid-session belongs to the root of its first `cwd`.

### 2.2 `project.json`

```json
{ "schema": 1, "project_id": "<uuid v4>", "created_at": "<ISO 8601 UTC>", "remote": "<origin URL without userinfo, or null>" }
```

- `init` writes it once. Nothing rewrites `project_id` after that.
- `project_id` is the project key. Curation uses the same key for its store.
- `remote` is information only. It is not a key.

### 2.3 Data folder

```
<root>/.memory/                 # working name; the final name follows the package name
  project.json
  archive/
    sessions/<YYYY>/<MM>/<session_id>.json    # session header (4.1)
    sessions/<YYYY>/<MM>/<session_id>.jsonl   # events, append only (4.2)
    feedback.jsonl                             # curation feedback events (section 6)
    index.db                                   # SQLite + FTS5; rebuilt from the JSONL files
    state.json                                 # capture cursor and per-source byte offsets
    lock                                       # single-writer lock
  curation/                     # owned by the curation package
```

- `init` adds `.memory/` to `.git/info/exclude`. It never edits a tracked `.gitignore`.
- Files are mode 0600. Folders are mode 0700.
- `index.db` is a cache. `reindex` rebuilds it from the JSONL files. The JSONL files are the record.

## 3. Ids that curation cites

| Id | Form | Rule |
|---|---|---|
| Session id | the Claude Code session UUID, lower case | Taken from the source. Must match `^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$`. A source without a valid UUID is not archived. |
| Event seq | integer from 1 | Position of the event in its session file. Append only. A seq never changes and is never reused. |
| Citation | `<session_id>#<seq>` | Example: `0b7c2f1e-1d2a-4c3b-9e8f-5a6b7c8d9e0f#42`. Resolves with `readEvents` or `recall show`. |
| Feedback id | `fb-<n>` | Position in `feedback.jsonl`, from 1. Append only. |
| Commit | 40-hex git SHA | `head_start` and `head_end` in the session header (4.1). An event has no own commit. Cite the header SHA. |

Stability rules:
- A citation resolves after Claude Code deletes the source (90 days), because the archive has its own copy.
- A re-capture of the same source never renumbers. New source entries get new seqs at the end.
- The archive finds entries that it already has by `source_uid` (4.2). So a re-read of the source does not make duplicates.
- A delete (section 7) removes a session. Its citations then resolve to `DELETED`, not to other text. The archive keeps a tombstone line `{session_id, deleted_at}` in `state.json`.

## 4. The session record

Two files per session, in `sessions/<YYYY>/<MM>/`. `<YYYY>/<MM>` is the UTC month of `started_at`.
- `<session_id>.json` is the header: one JSON object.
- `<session_id>.jsonl` holds the events: one JSON object per line, in UTF-8, append only.

### 4.1 Header (`<session_id>.json`)

The header is the only file that the archive rewrites. It writes it under the lock, by a temp file and a rename. The events file is never rewritten, except by `redact --rerun` (7.3).

| Field | Type | Note |
|---|---|---|
| `v` | 1 | record schema version |
| `type` | `"session"` | |
| `session_id` | UUID | |
| `project_id` | UUID | from `project.json` |
| `cwd_rel` | string | `cwd` relative to the root; `"."` for the root. No absolute path is stored. |
| `git_branch` | string or null | at the first capture |
| `head_start` | SHA or null | HEAD at the first capture |
| `head_end` | SHA or null | HEAD at the last capture |
| `started_at` | ISO 8601 UTC | time of the first source entry |
| `ended_at` | ISO 8601 UTC or null | set by the `SessionEnd` capture |
| `last_event_at` | ISO 8601 UTC | |
| `title` | string, at most 120 chars | the first user prompt, redacted, cut at 120 chars |
| `event_count` | integer | equals the last seq |
| `capture_seq` | integer | the project cursor value of the last capture that added events (5.2) |
| `cc_version` | string or null | Claude Code version from the source, if present |
| `redaction` | `{ "rules": "<ruleset id>", "version": <int> }` | the rule set of the newest events |
| `status` | `"open"`, `"ended"` | |

### 4.2 Event (one line of `<session_id>.jsonl`)

| Field | Type | Note |
|---|---|---|
| `seq` | integer | 3. |
| `ts` | ISO 8601 UTC | from the source entry; capture time if absent |
| `kind` | enum | `user`, `assistant`, `tool_use`, `tool_result`, `summary`, `system` |
| `agent` | string | `"main"`, or `"sub:<agent id>"` for a subagent transcript |
| `tool` | string or null | tool name for `tool_use` and `tool_result` |
| `text` | string | redacted text. At most 8,000 chars for `user` and `assistant`, at most 2,000 for `tool_use` and `tool_result`. |
| `truncated` | boolean | true if the archive cut `text` |
| `redactions` | integer | count of spans that redaction replaced in this event |
| `source_uid` | string | the `uuid` of the source entry, or `h:` + the first 32 hex chars of SHA-256 over `<relative source file>\n<line number>\n<raw line>` |

Rules:
- The archive does not keep thinking blocks, system prompts, tool definitions or images. It writes `[DROPPED:image]` in place of an image.
- `text` of a `tool_use` is the tool input as compact JSON, redacted, then cut.
- The source format is internal to Claude Code and changes. The archive maps it in one parser module. An entry that the parser does not know becomes no event, and the capture counts it in `state.json` (`unknown_entries`). A capture never fails because of one unknown entry.

## 5. The read API for curation

Exported from `packages/archive`. All calls are read only, except `appendFeedback`.

```ts
resolveProject(cwd: string): Result<ProjectRef>                 // { root, projectId }
listSessions(p: ProjectRef, opts: { afterCursor?: number; limit?: number }):
  Result<{ sessions: SessionHeader[]; cursor: number }>         // ordered by capture_seq, ascending
readEvents(p: ProjectRef, sessionId: string, opts: { afterSeq?: number; limit?: number; kinds?: EventKind[] }):
  Result<{ events: ArchiveEvent[]; lastSeq: number }>
resolveCitation(p: ProjectRef, citation: string): Result<ArchiveEvent | { deleted: true }>
appendFeedback(p: ProjectRef, e: FeedbackInput): Result<{ id: string }>
```

### 5.1 Limits
- `limit` default 100, maximum 1,000. A larger value gives `LIMIT_TOO_LARGE`.
- Every input is parsed at the boundary. A bad session id or citation gives `BAD_INPUT`, never a file path lookup.

### 5.2 Cursor: how curation reads only new turns
- The project has one cursor: `capture_seq`, an integer in `state.json`. Each capture that adds at least one event increments it by 1 and writes the new value into the session header.
- Curation keeps two values: the last `cursor` it saw, and per session the last `seq` it read.
- Read loop: `listSessions({ afterCursor })` gives the sessions that got new events. For each, `readEvents({ afterSeq })` gives only the new events.
- The cursor never goes back. `reindex` keeps it.

## 6. Feedback events (curation to archive)

Curation may append small feedback events. They are raw data: data flows one way, raw to curated, and a curated retire never deletes them.

`feedback.jsonl`, one object per line:

| Field | Type | Note |
|---|---|---|
| `id` | `fb-<n>` | assigned by the archive |
| `ts` | ISO 8601 UTC | assigned by the archive |
| `kind` | enum | `item_loaded`, `item_applied`, `item_contradicted` |
| `item_id` | string, at most 200 chars, `^[A-Za-z0-9._:/-]+$` | the curation item id |
| `session_id` | UUID or null | |
| `citation` | citation or null | the event that shows the use or the contradiction |
| `note` | string, at most 500 chars | redacted by the archive on write |

- `appendFeedback` takes the archive lock, so it is safe with a capture that runs at the same time.
- Recall does not index feedback events.

## 7. Secret removal

Redaction runs before any write. Nothing unredacted reaches the archive folder or the index.

### 7.1 Method
- A JSON-aware walker visits every string value of the source entry. It replaces each secret span in place. The output stays valid JSON.
- A replaced span becomes `[REDACTED:<rule-id>]`. The archive never stores the value, a prefix of it, or a hash of it.
- The rule set is part of `packages/archive`. It has a `ruleset id` and a `version`. The header records them (4.1).
- **Fail closed.** If redaction of an event fails, the event text becomes `[DROPPED:redaction-error]`. The archive never writes the raw text in its place.

### 7.2 Rules (v1)
1. Known token formats: the default rules of gitleaks (MIT), ported as regular expressions, for example cloud keys, GitHub, GitLab, npm, Slack, Stripe, OpenAI and Anthropic keys.
2. Private key blocks: from `-----BEGIN ... PRIVATE KEY-----` to the matching END line.
3. Auth headers: the value after `Authorization:`, `Proxy-Authorization:`, `Bearer `, `Basic `, `X-Api-Key:`, `Cookie:` and `Set-Cookie:`.
4. Secret assignments: in `NAME=value`, `NAME: value` and `"name": "value"`, the value when NAME contains `SECRET`, `TOKEN`, `PASSWORD`, `PASSWD`, `API_KEY`, `APIKEY`, `PRIVATE_KEY`, `CREDENTIAL` or `AUTH` (case ignored), and the value is 8 chars or more.
5. Userinfo in URLs: `scheme://user:pass@host` becomes `scheme://[REDACTED:url-userinfo]@host`.
6. JSON Web Tokens: three base64url parts separated by dots, the first part starting with `eyJ`.
7. Secret files: a `tool_result` for a read of a path whose base name matches `.env`, `.env.*`, `*.pem`, `*.key`, `*.p12`, `*.pfx`, `id_rsa*`, `id_ed25519*`, `id_ecdsa*`, `credentials*`, `.npmrc`, `.netrc` or `.pgpass` becomes `[DROPPED:secret-file]`.
8. High-entropy strings: a token of 32 chars or more from the base64 or hex alphabet, with Shannon entropy above the threshold of the rule set, next to an assignment or a key-like name.

### 7.3 Re-redaction
- A new rule set version applies to new events at once.
- `redact --rerun` re-redacts archived sessions from their source, while the source still exists (at most 90 days). It keeps every seq. An event whose source is gone keeps its old redaction.

### 7.4 Delete
- `forget <session_id>` removes the two session files and their index rows, and writes the tombstone (3).
- `forget --match <regex>` finds events whose text still matches, so that the user can delete the sessions. The archive never prints the matched value.

## 8. What the archive does not promise
- No search over the raw source. The source stays where Claude Code keeps it.
- No order across sessions except `capture_seq`.
- No event for each keystroke or tool progress line. Only the entries that the parser maps (4.2).
- No cross-project read. Every call takes one `ProjectRef`.

## Change log
- v1 (2026-12-13): first draft. Answers the five questions of the memory-curation lane: layout (1), read interface and cursor (5, 5.2), ids (3), scope key (2.1, 2.2), feedback events (6).
