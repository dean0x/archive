import { rmSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import type { ProjectRef } from '@internal/contract';
import { initializedRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { openCurrentIndex } from '../../src/index/db.js';
import { checkActiveProject } from '../../src/project.js';
import { search } from '../../src/recall/engine.js';
import { newState, writeState } from '../../src/store/state.js';

const ROWS = 1_000_000;
const SESSIONS = 1_000;
const ROWS_PER_SESSION = ROWS / SESSIONS;
/** Setup commits this many rows at a time. The index writer of a capture holds at most 1,000 rows, but this is a fixture. */
const SETUP_TX_ROWS = 20_000;
const SAMPLES = 15;
const SEARCH_LIMIT = 8;

// Two limits, chosen by one explicit switch, as in the hook latency test. CI does not set it, so CI asserts only a wide
// hang bound and prints the numbers into the job log. The AC-5 target is asserted only in a local run:
// `ARCHIVE_PERF_STRICT=1 npm run test:perf -- packages/archive/test/perf/query-scale.test.ts`.
// A shared CI runner is too noisy for a target that is this close to the cost of the query.
const STRICT = process.env.ARCHIVE_PERF_STRICT === '1';
const HANG_BOUND_MS = 10_000;
const TARGET_MS = 1_000;
const LIMIT_MS = STRICT ? TARGET_MS : HANG_BOUND_MS;

/** The term that most rows hold: a common word, so the query has about as many matches as the index has rows. */
const COMMON_TERM = 'report';
const VOCABULARY = Array.from({ length: 256 }, (_, i) => `w${i.toString(36)}x${(i * 7919).toString(36)}`);
const WORDS_PER_ROW = 10;

let p: ProjectRef;

/** A fixed pseudo-random sequence, so two runs build the same index. */
function sequence(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    return state;
  };
}

const sessionId = (n: number): string => `${n.toString(16).padStart(8, '0')}-1234-4234-8234-123456789abc`;

function rowText(next: () => number): string {
  const words = Array.from({ length: WORDS_PER_ROW }, () => VOCABULARY[next() % VOCABULARY.length]);
  // Most rows hold the common term. A row that holds it twice costs the ranking more, as a long log line does.
  return `${COMMON_TERM} ${words.join(' ')}${next() % 4 === 0 ? ` ${COMMON_TERM}` : ''}`;
}

function fillIndex(project: ProjectRef): void {
  // The index opens for the generation that state.json names, so a new project gets its state first.
  unwrap(writeState(project, unwrap(newState())));
  const opened = unwrap(openCurrentIndex(project, { create: true }));
  const { db } = opened;
  try {
    const session = unwrap(db.prepare('INSERT INTO sessions (session_id, indexed_seq, started_at, git_branch) VALUES (?, ?, ?, ?)'));
    const event = unwrap(db.prepare(
      'INSERT INTO events (session_id, seq, ts, kind, agent, tool, head, source_uid, text) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ));
    const next = sequence(20_261_214);
    for (let first = 0; first < SESSIONS; first += SETUP_TX_ROWS / ROWS_PER_SESSION) {
      unwrap(db.transaction('write', () => {
        for (let n = first; n < Math.min(SESSIONS, first + SETUP_TX_ROWS / ROWS_PER_SESSION); n += 1) {
          const id = sessionId(n);
          unwrap(session.run(id, ROWS_PER_SESSION, '2026-12-14T00:00:00Z', 'main'));
          for (let seq = 1; seq <= ROWS_PER_SESSION; seq += 1) {
            const kind = seq % 2 === 1 ? 'user' : 'assistant';
            unwrap(event.run(id, seq, '2026-12-14T00:00:00Z', kind, 'main', null, null, `${id}:${seq}`, rowText(next)));
          }
        }
        return { ok: true, value: undefined };
      }));
    }
    unwrap(db.exec("INSERT INTO events_fts (events_fts) VALUES ('rebuild')"));
    const count = unwrap(unwrap(db.prepare('SELECT count(*) AS n FROM events')).get());
    expect(count?.['n']).toBe(ROWS);
  } finally {
    db.close();
  }
}

beforeAll(() => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  fillIndex(p);
}, 600_000);

afterAll(() => { rmSync(p.root, { recursive: true }); });

it(`finds the first ${SEARCH_LIMIT} hits of a common term in ${ROWS} rows within ${LIMIT_MS} ms`, () => {
  const times: number[] = [];
  for (let i = 0; i <= SAMPLES; i += 1) {
    const start = performance.now();
    const result = unwrap(search(p, { query: COMMON_TERM, limit: SEARCH_LIMIT }));
    times.push(performance.now() - start);
    expect(result.match(/^\[2026-12-14 \| /gmu)).toHaveLength(SEARCH_LIMIT);
  }
  const [cold = Number.POSITIVE_INFINITY, ...warm] = times;
  warm.sort((left, right) => left - right);
  const p50 = warm[Math.ceil(warm.length * 0.5) - 1] ?? Number.POSITIVE_INFINITY;
  const slowest = warm.at(-1) ?? Number.POSITIVE_INFINITY;
  const mode = STRICT ? 'strict' : 'hang bound';
  console.info(
    `Recall search of a common term, ${ROWS} rows, limit ${SEARCH_LIMIT}: cold=${cold.toFixed(1)} ms, ` +
    `p50=${p50.toFixed(1)} ms, max=${slowest.toFixed(1)} ms (${SAMPLES} warm runs, limit ${LIMIT_MS} ms, ${mode})`,
  );
  expect(cold).toBeLessThan(LIMIT_MS);
  expect(slowest).toBeLessThan(LIMIT_MS);
});
