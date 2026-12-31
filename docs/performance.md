# Performance

The numbers come from local runs on development machines. Pull request 3 ran on macOS with Apple silicon (darwin arm64) and Node.js 22.22.3. Pull request 7 ran on Node.js 22.22.3. The runs for version 0.3.0 used macOS with Apple silicon (darwin arm64) and Node.js 22.22.3. Your times can differ. CI does not assert these times.

| What | Result | Measured | Test file |
|---|---|---|---|
| Search of one million events | Median of about 540 to 580 ms | [Pull request 7](https://github.com/dean0x/archive/pull/7), code of 0.1.0 | `packages/archive/test/perf/query-scale.test.ts` |
| Hook at the end of a turn (`Stop`) | Median 69.7 ms, p95 71.1 ms | [Pull request 21](https://github.com/dean0x/archive/pull/21), code of 0.2.0 | `packages/cli/test/perf/hook-latency.test.ts` |
| Redaction of a 2 KB event | p95 0.32 ms | [Pull request 3](https://github.com/dean0x/archive/pull/3), code of 0.1.0 | `packages/archive/test/perf/redact-bench.test.ts` |
| Capture of a 100 MB session, in the background | 11.2 to 11.3 s | [Pull request 3](https://github.com/dean0x/archive/pull/3), before the search index was part of capture | `packages/archive/test/perf/large-session.test.ts` |
| First import of 1,000 Codex sessions, 300 MB | STRICT_RESULT | 2026-12-31, version 0.3.0 | `packages/archive/test/perf/agent-import.test.ts` |
| First read of a Codex session of 1 GB | STRICT_RESULT | 2026-12-31, version 0.3.0 | `packages/archive/test/perf/agent-import.test.ts` |
| The same session with no change | STRICT_RESULT | 2026-12-31, version 0.3.0 | `packages/archive/test/perf/agent-import.test.ts` |
| The same session with one new prompt | STRICT_RESULT | 2026-12-31, version 0.3.0 | `packages/archive/test/perf/agent-import.test.ts` |
| Codex sessions in the `.zst` form | STRICT_RESULT | 2026-12-31, version 0.3.0 | `packages/archive/test/perf/agent-import.test.ts` |
| Ten MCP servers that start at once | STRICT_RESULT | 2026-12-31, version 0.3.0 | `packages/cli/test/perf/mcp-start.test.ts` |
| Start hook of another agent | STRICT_RESULT | 2026-12-31, version 0.3.0 | `packages/cli/test/perf/hook-latency.test.ts` |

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

**First import.** The sessions are made up. The time is from the start of the first background worker to the end of the last one. The result gives the megabytes for each second, the most memory of one worker and the longest hold of the lock.

**Codex session of 1 GB.** The session holds more than 500,000 events. Its prompts have no id of their own. For the first read, the result gives the time and the most memory of the worker. For a run with no change, it gives the time and the bytes that the worker read. For one new prompt, it gives the time until the worker ends. That time includes the check of the stored events.

**`.zst` form.** The result gives the time, the most memory, and how many times the worker read the file. The run uses the 1 GB session and a session of 250 MB. The reader refuses a `.zst` file with more than 256 MB of text.

**Ten servers.** Ten MCP servers for one project start at once. The result gives the time from the start of a server until it lists its tools, and the memory of one server. It also gives the number of full scans for new sessions at the start.

**Start hook of another agent.** The value is from 50 warm runs. Each run gives the notes of the project and starts a background worker.

The memory of a process is the peak resident set size of the whole process. It includes Node.js itself.

## Curator use

Each project can make ten calls in a rolling 24 hours. The worker checks an estimate of the next call against 150,000 tokens per UTC day. A full pack currently gives an estimate of 60,146 tokens with a fixed JSON form. A smaller pack can fit when a full pack cannot. See [Curator costs](curation.md#what-the-calls-cost).

## Run the tests

Run `npm ci` and `npm run build` first. Then name one file:

```sh
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/archive/test/perf/query-scale.test.ts
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/archive/test/perf/agent-import.test.ts
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/cli/test/perf/mcp-start.test.ts
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/cli/test/perf/hook-latency.test.ts
```

Without `ARCHIVE_PERF_STRICT=1`, the runs use small sizes and do not assert the times or the memory. The strict run of the Codex sessions needs 20 GB of free disk space.

[Contributing](../CONTRIBUTING.md#local-checks) tells you what each test needs.
