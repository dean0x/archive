# Performance

The numbers come from local runs on development machines. Pull request 3 ran on macOS with Apple silicon (darwin arm64) and Node.js 22.22.3. Pull request 7 ran on Node.js 22.22.3. Your times can differ. CI does not assert these times.

| What | Result | Measured | Test file |
|---|---|---|---|
| Search of one million events | Median of about 540 to 580 ms | [Pull request 7](https://github.com/dean0x/archive/pull/7), code of 0.1.0 | `packages/archive/test/perf/query-scale.test.ts` |
| Hook at the end of a turn (`Stop`) | Median 69.7 ms, p95 71.1 ms | [Pull request 21](https://github.com/dean0x/archive/pull/21), code of 0.2.0 | `packages/cli/test/perf/hook-latency.test.ts` |
| Redaction of a 2 KB event | p95 0.32 ms | [Pull request 3](https://github.com/dean0x/archive/pull/3), code of 0.1.0 | `packages/archive/test/perf/redact-bench.test.ts` |
| Capture of a 100 MB session, in the background | 11.2 to 11.3 s | [Pull request 3](https://github.com/dean0x/archive/pull/3), before the search index was part of capture | `packages/archive/test/perf/large-session.test.ts` |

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

## Curator use

Each project can make ten calls in a rolling 24 hours. The worker checks an estimate of the next call against 150,000 tokens per UTC day. A full pack currently gives an estimate of 60,146 tokens with a fixed JSON form. A smaller pack can fit when a full pack cannot. See [Curator costs](curation.md#what-the-calls-cost).

## Run the tests

Run `npm ci` and `npm run build` first. Then name one file:

```sh
ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/archive/test/perf/query-scale.test.ts
```

[Contributing](../CONTRIBUTING.md#local-checks) tells you what each test needs.
