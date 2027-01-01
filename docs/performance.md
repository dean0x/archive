# Performance

The numbers come from local runs on development machines. Pull request 3 ran on macOS with Apple silicon (darwin arm64) and Node.js 22.22.3. Pull request 7 ran on Node.js 22.22.3. The runs for versions 0.3.0 and 0.3.1 used macOS with Apple silicon (darwin arm64) and Node.js 22.22.3. Your times can differ. CI does not assert these times.

| What | Result | Measured | Test file |
|---|---|---|---|
| Search of one million events | Median of about 540 to 580 ms | [Pull request 7](https://github.com/dean0x/archive/pull/7), code of 0.1.0 | `packages/archive/test/perf/query-scale.test.ts` |
| Hook at the end of a turn (`Stop`) | Median 69.7 ms, p95 71.1 ms | [Pull request 21](https://github.com/dean0x/archive/pull/21), code of 0.2.0 | `packages/cli/test/perf/hook-latency.test.ts` |
| Redaction of a 2 KB event | p95 0.32 ms | [Pull request 3](https://github.com/dean0x/archive/pull/3), code of 0.1.0 | `packages/archive/test/perf/redact-bench.test.ts` |
| Capture of a 100 MB session, in the background | 11.2 to 11.3 s | [Pull request 3](https://github.com/dean0x/archive/pull/3), before the search index was part of capture | `packages/archive/test/perf/large-session.test.ts` |
| First import of 1,000 Codex sessions, 304 MB, in the background | 51 s, at most 202 MB of memory | 2027-01-01, version 0.3.1 | `packages/archive/test/perf/agent-import.test.ts` |
| First read of a Codex session of 100 MB, in the background | 12.5 s, at most 208 MB of memory | 2027-01-01, version 0.3.1 | `packages/archive/test/perf/agent-import.test.ts` |
| First read of a Codex session of 1 GB, in the background | 150 s, at most 297 MB of memory | 2027-01-01, version 0.3.1 | `packages/archive/test/perf/agent-import.test.ts` |
| The session of 1 GB with no change | 0.17 s | 2027-01-01, version 0.3.1 | `packages/archive/test/perf/agent-import.test.ts` |
| The session of 1 GB with one new prompt | 0.69 s | 2027-01-01, version 0.3.1 | `packages/archive/test/perf/agent-import.test.ts` |
| First read of a Codex session of 250 MB in the `.zst` form | 34 s, at most 918 MB of memory | 2027-01-01, version 0.3.1 | `packages/archive/test/perf/agent-import.test.ts` |
| Ten MCP servers that start at once | Slowest start 416 ms, at most 80 MB of memory for one server | 2027-01-01, version 0.3.1 | `packages/cli/test/perf/mcp-start.test.ts` |
| Start hook of another agent | Median 69.4 ms, p95 73.7 ms | 2027-01-01, version 0.3.1 | `packages/cli/test/perf/hook-latency.test.ts` |

## What each number means

**Search.** The code that runs the query has not changed since this measurement. The index holds one million made-up events in 1,000 sessions. The search uses a word that almost every event holds, and asks for 8 hits. The median is of 15 warm runs. The time is for a search in a process that runs, as in the MCP server. A terminal command also needs the start time of Node.js.

**Hooks.** Each value is from 50 warm runs in managed mode. The time is from the start of the hook process to its end.

| Hook | Median (ms) | p95 (ms) |
|---|---|---|
| `SessionStart` | 76.7 | 79.9 |
| `Stop` | 69.7 | 71.1 |
| `StopFailure` | 65.9 | 67.8 |
| `SubagentStop` | 66.1 | 72.4 |
| `PostCompact` | 76.6 | 96.7 |
| `SessionEnd` | 74.0 | 102.7 |

**Redaction.** The value is from 400 warm samples.

**Large session.** The worker used at most 191 MB of memory. The longest hold of the lock was 47 ms.

**First import.** The sessions are made up. The time is from the start of the first background worker to the end of the last one. The rate is 6.0 MB each second. The target is 5 MB each second, so this version meets it. Version 0.3.0 needed 145 s, which is 2.1 MB each second. The longest hold of the lock was 361 ms.

**Codex session of 1 GB.** The session holds more than 500,000 events. Its prompts have no id of their own. The worker reads the file one time and stores each event. Version 0.3.0 needed 308 s for the first read. The target for the memory is 300 MB. The result of 297 MB is from one run, so the margin is very small. The memory still grows a little with the count of events. A run with no change reads no byte of the session. The time of one new prompt is until the worker ends. It includes the check of the stored events. The target is 1 s, so this version meets it. Version 0.3.0 needed 1.34 s.

**`.zst` form.** The worker decompresses the file three times and holds the text in memory. The targets are one time and 300 MB, so this version misses both. Version 0.3.0 needed 73 s and at most 719 MB, so this version is faster but needs more memory. The reader refuses a `.zst` file with more than 256 MB of text.

**Ten servers.** Ten MCP servers for one project start at once. The time is from the start of a server until it lists its tools. The median was 331 ms. In one run of version 0.3.0, the slowest start was 266 ms and the median was 246 ms. We did not look for the cause of the difference. The ten servers cause one full scan for new sessions at the start.

**Start hook of another agent.** The value is from 50 warm runs. Each run gives the notes of the project and starts a background worker.

The memory of a process is the peak resident set size of the whole process. It includes Node.js itself.

## Curator use

An extract is due at 24,000 characters of new text or when the oldest new user message reaches 12 hours. A project can make one extract, second look or review call in 30 minutes. There is no daily call or token limit per project.

Extracts send user messages, summaries and the last available answer of each turn. This cuts the text that the model reads. The token totals in `archive doctor` can include estimates when the actual counts are not available. See [curator costs](curation.md#what-the-calls-cost).

## Run the tests

Run `npm ci` and `npm run build` first. Then name one file:

```sh
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/archive/test/perf/query-scale.test.ts
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/archive/test/perf/agent-import.test.ts
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/cli/test/perf/mcp-start.test.ts
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/cli/test/perf/hook-latency.test.ts
```

Without `ARCHIVE_PERF_STRICT=1`, the runs use small sizes and do not assert the times or the memory. The strict run of the Codex sessions needs 20 GB of free disk space. It fails in version 0.3.1, because of the missed targets of the `.zst` form.

[Contributing](../CONTRIBUTING.md#local-checks) tells you what each test needs.
