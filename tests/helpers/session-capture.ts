import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { ArchiveEvent, ProjectRef, SessionId, SourceFileOffset, SourceOffsets } from '@internal/contract';
import { readEvents } from '../../packages/archive/src/api.js';
import { parseSession } from '../../packages/archive/src/parser/session.js';
import type { ParsedSession, SessionSource } from '../../packages/archive/src/parser/session.js';
import type { RedactionRunner } from '../../packages/archive/src/redact/runner.js';
import { findHeader } from '../../packages/archive/src/store/headers.js';
import { pathsForHeader } from '../../packages/archive/src/store/paths.js';
import { readSource } from '../../packages/archive/src/store/sources.js';
import { writeBatch } from '../../packages/archive/src/store/writer.js';
import type { BatchResult, CaptureOptions } from '../../packages/archive/src/store/writer.js';
import { unwrap } from './archive-project.js';
import { inProcessRunner } from './transcript.js';

export interface CaptureRequest {
  readonly sources: readonly SessionSource[];
  readonly runner?: RedactionRunner;
  readonly head?: string | null;
  readonly endedAt?: string | null;
  readonly write?: CaptureOptions;
}

export interface Captured {
  readonly parsed: ParsedSession;
  /** Undefined if the parser had no batch to write. */
  readonly written: BatchResult | undefined;
}

/** The worker path of one session: parse the new source lines, then write the batch. */
export async function captureSession(p: ProjectRef, sessionId: SessionId, request: CaptureRequest): Promise<Captured> {
  const parsed = unwrap(await parseSession({
    p, sessionId, sources: request.sources, head: request.head ?? null, endedAt: request.endedAt ?? null,
    runner: request.runner ?? inProcessRunner,
  }));
  const written = parsed.batch === undefined ? undefined : unwrap(writeBatch(p, parsed.batch, request.write));
  return { parsed, written };
}

export function storedEvents(p: ProjectRef, sessionId: SessionId): readonly ArchiveEvent[] {
  return unwrap(readEvents(p, sessionId, { limit: 1_000 })).events;
}

/** The bytes of the events file, also the lines that no header covers yet. Empty if the file is absent. */
export function eventsFileText(p: ProjectRef, sessionId: SessionId): string {
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, sessionId))));
  const file = join(p.root, paths.events);
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

export function storedFile(p: ProjectRef, sessionId: SessionId, key = 'main'): SourceFileOffset | undefined {
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, sessionId))));
  return unwrap(readSource(p, paths))?.files[key];
}

export function storedOffsets(p: ProjectRef, sessionId: SessionId): SourceOffsets | undefined {
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, sessionId))));
  return unwrap(readSource(p, paths));
}

/** The header file as written, for a check that no raw value reached it. */
export function headerFileText(p: ProjectRef, sessionId: SessionId): string {
  const header = unwrap(findHeader(p, sessionId));
  return readFileSync(join(p.root, unwrap(pathsForHeader(header)).header), 'utf8');
}
