import { err, ok } from '@internal/contract';
import type { ProjectRef, Result, SessionHeader } from '@internal/contract';
import { recheckProject } from '../project.js';
import { scanHeaders } from './headers.js';
import { readPublished } from './state.js';
import { readTombstones } from './tombstones.js';

/**
 * The published sessions that are not deleted, read with no lock. The tombstones are read after the headers, so a
 * forget during the read takes its session out.
 */

export type SessionSnapshot = { sessions: SessionHeader[]; published: number };

const MAX_STABLE_SCANS = 5;

function readSnapshot(p: ProjectRef, afterScan: () => void): Result<SessionSnapshot> {
  const p1 = readPublished(p);
  if (!p1.ok) return p1;
  const headers = scanHeaders(p);
  if (!headers.ok) return headers;
  afterScan();
  const p2 = readPublished(p);
  if (!p2.ok) return p2;
  if (p1.value !== p2.value) return err('CONCURRENT_CHANGE');

  const tombstones = readTombstones(p);
  if (!tombstones.ok) return tombstones;
  const deleted = new Set(tombstones.value.map(tombstone => tombstone.session_id));
  const sessions = headers.value.filter(header => header.capture_seq <= p1.value && !deleted.has(header.session_id));
  return ok({ sessions, published: p1.value });
}

/** A record that keeps moving gives `LOCK_BUSY`. `afterScan` is a seam for tests. */
export function stableSessions(p: ProjectRef, afterScan: () => void = () => undefined): Result<SessionSnapshot> {
  for (let scan = 0; scan < MAX_STABLE_SCANS; scan += 1) {
    const project = recheckProject(p);
    if (!project.ok) return project;
    const snapshot = readSnapshot(p, afterScan);
    if (snapshot.ok || snapshot.error.code !== 'CONCURRENT_CHANGE') return snapshot;
  }
  return err('LOCK_BUSY');
}
