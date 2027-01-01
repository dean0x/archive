import type { ProjectRef, SessionId, SourceOffsets } from '@internal/contract';
import { findHeader } from '../../packages/archive/src/store/headers.js';
import { pathsForHeader } from '../../packages/archive/src/store/paths.js';
import { readSource } from '../../packages/archive/src/store/sources.js';
import type { CaptureBatch, NewEvent } from '../../packages/archive/src/store/writer.js';

export const SESSION = 'f7347f14-76b7-40cb-91da-193301d6afe9' as SessionId;
export const OTHER_SESSION = '0b7c2f1e-1d2a-4c3b-9e8f-5a6b7c8d9e0f' as SessionId;
export const STARTED_AT = '2026-12-14T00:00:00Z';

const hex = (n: number, width: number) => n.toString(16).padStart(width, '0');

/** One source entry gives one event. The entry key is a hash form, so no real uuid is needed. */
export function fixtureEvent(index: number, text = `turn ${index}`): NewEvent {
  return {
    ts: `2026-12-14T00:00:${String(index % 60).padStart(2, '0')}Z`, kind: 'user', agent: 'main',
    tool: null, tool_use_id: null, head: null, text, truncated: false, redactions: 0,
    source_uid: `h:${hex(index, 32)}:0`,
  };
}

/** The offset counts entries here, so a rerun can ask which entries it still has to read. */
export function fixtureSource(consumed: number): SourceOffsets {
  return {
    files: {
      main: {
        offset: consumed, size: consumed, mtime_ms: 1, fingerprint: null,
        head_fingerprint: hex(1, 64), tail_fingerprint: hex(consumed, 64), last_seq: 0, open_tool_pairs: {},
      },
    },
    unknown_entries: 0, oversize_entries: 0,
  };
}

export interface BatchOverrides {
  readonly endedAt?: string | null;
  readonly redactionVersion?: number;
  readonly headEnd?: string | null;
}

/** A batch of the entries from `from` up to, not including, `to`. */
export function fixtureBatch(sessionId: SessionId, from: number, to: number, overrides: BatchOverrides = {}): CaptureBatch {
  return {
    sessionId,
    meta: {
      cwd_rel: '.', git_branch: null, head_start: null, started_at: STARTED_AT, title: 'fixture', cc_version: null,
      forked_from: null,
    },
    events: Array.from({ length: Math.max(0, to - from) }, (_, i) => fixtureEvent(from + i)),
    source: fixtureSource(to),
    redaction: { rules: 'fixture', version: overrides.redactionVersion ?? 3 },
    headEnd: overrides.headEnd ?? null,
    endedAt: overrides.endedAt ?? null,
  };
}

/** A new session of another agent with two prompts: it has a side file too. */
export function sideBatch(sessionId: SessionId): CaptureBatch {
  return {
    ...fixtureBatch(sessionId, 0, 2),
    side: {
      knownSeq: 0, agent: 'codex', way: 'reader', native_id: 'rollout-0001', product_version: '1.2.3', reader: '1', tools: '1',
      copy_of: null, parent: null, notes: 'yes', imported: [], estimated: [], unknown: [], read: 'resume',
      dropped: { pictures: 0, encoded: 0, reasoning: 0, results_without_call: 0 },
      prompts: [[0, 1, 'typed'], [1, 1, 'typed']],
    } as unknown as NonNullable<CaptureBatch['side']>,
  };
}

/** The number of entries that the stored offsets cover. A worker reads from here after a restart. */
export function consumedEntries(p: ProjectRef, sessionId: SessionId): number {
  const header = findHeader(p, sessionId);
  if (!header.ok) return 0;
  const paths = pathsForHeader(header.value);
  if (!paths.ok) return 0;
  const source = readSource(p, paths.value);
  return source.ok ? (source.value?.files['main']?.offset ?? 0) : 0;
}
