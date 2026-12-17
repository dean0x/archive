import { rmSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, parseSessionId } from '@internal/contract';
import type { ArchiveEvent, EventKind, ProjectRef, SessionId } from '@internal/contract';
import { unwrap } from '../../../../tests/helpers/archive-project.js';
import {
  appendFixtureEvent, appendFixtureTombstone, fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState,
} from '../../../../tests/helpers/record-fixture.js';

// The archive foundation has no public capture, forget or retention writer yet.
// The workspace record helpers write the same files that the archive writes, in the order of the contract (5.4, 7.5).
// Every read in the tests goes through the public archive API.
const STARTED_AT = '2026-12-14T00:00:00Z';
const SESSION_YEAR = '2026';
const SESSION_MONTH = '12';
const DELETED_AT = '2026-12-15T00:00:00Z';

export type DeletionReason = 'forget' | 'retention';

/** A text is a main-agent user event. A spec names another kind or agent. */
export type CapturedEvent = string | {
  readonly text: string;
  readonly kind?: EventKind;
  readonly agent?: ArchiveEvent['agent'];
  readonly tool?: string;
};

export interface RecordWriter {
  /** The highest capture_seq that is published. */
  published(): number;
  /** Capture new events of a session. The session takes the next capture_seq and the capture is published. */
  capture(session: SessionId, events: readonly CapturedEvent[]): number;
  /** Rewrite the header with status ended. The capture_seq and the published cursor stay as they are. */
  endSession(session: SessionId): void;
  /**
   * Append the tombstone of a session. With `deleteFiles`, remove the session files as well, as the archive does.
   * Returns the tombstone cursor `n`.
   */
  remove(session: SessionId, reason: DeletionReason, deleteFiles?: boolean): number;
}

export function sessionId(index: number): SessionId {
  const parsed = parseSessionId(`00000000-0000-4000-8000-${String(index).padStart(12, '0')}`);
  if (!parsed.ok) throw new Error('The test session id is not valid');
  return parsed.value;
}

function eventOf(session: SessionId, seq: number, captured: CapturedEvent) {
  const spec: Exclude<CapturedEvent, string> = typeof captured === 'string' ? { text: captured } : captured;
  const { text, kind = 'user', agent = 'main', tool = null } = spec;
  return {
    seq, ts: STARTED_AT, text, kind, agent, tool, tool_use_id: null,
    head: null, truncated: false, redactions: 0, source_uid: `${session}:${seq - 1}`,
  };
}

function sessionFile(p: ProjectRef, session: SessionId, suffix: string): string {
  return join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.sessionsDir, SESSION_YEAR, SESSION_MONTH, `${session}${suffix}`);
}

/** Write a record that the archive reads, for the project, with the record helpers of the workspace. */
export function createRecordWriter(p: ProjectRef): RecordWriter {
  let published = 0;
  let tombstones = 0;
  const eventCounts = new Map<SessionId, number>();
  const captureSeqs = new Map<SessionId, number>();
  const ended = new Set<SessionId>();

  const publish = (): void => {
    unwrap(writeFixtureState(p, fixtureState({ published })));
  };
  const headerOf = (session: SessionId, captureSeq: number) => ({
    ...sessionFixture(p, session, captureSeq, eventCounts.get(session) ?? 0),
    ...(ended.has(session) ? { status: 'ended', ended_at: DELETED_AT } : {}),
  });
  publish();

  return {
    published: () => published,
    capture(session, events) {
      if (events.length === 0) throw new Error('A capture adds at least one event');
      if (!eventCounts.has(session)) {
        eventCounts.set(session, 0);
        unwrap(writeFixtureHeader(p, headerOf(session, 0)));
      }
      const before = eventCounts.get(session) ?? 0;
      events.forEach((captured, index) => {
        unwrap(appendFixtureEvent(p, sessionFixture(p, session, 0), eventOf(session, before + index + 1, captured)));
      });
      eventCounts.set(session, before + events.length);
      published += 1;
      captureSeqs.set(session, published);
      unwrap(writeFixtureHeader(p, headerOf(session, published)));
      publish();
      return published;
    },
    endSession(session) {
      const captureSeq = captureSeqs.get(session);
      if (captureSeq === undefined) throw new Error('The session has no published capture');
      ended.add(session);
      unwrap(writeFixtureHeader(p, headerOf(session, captureSeq)));
    },
    remove(session, reason, deleteFiles = true) {
      tombstones += 1;
      unwrap(appendFixtureTombstone(p, { n: tombstones, session_id: session, deleted_at: DELETED_AT, reason }));
      if (deleteFiles) {
        // No force: a session file that is not at the expected path fails the test and never passes silently.
        for (const suffix of [NAMES.jsonSuffix, NAMES.jsonlSuffix]) rmSync(sessionFile(p, session, suffix));
      }
      return tombstones;
    },
  };
}
