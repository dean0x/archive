import type { ProjectRef, SessionId } from '@internal/contract';
import { createIndexer } from '../../packages/archive/src/index/writer.js';
import { writeBatch } from '../../packages/archive/src/store/writer.js';
import type { CaptureBatch, NewEvent } from '../../packages/archive/src/store/writer.js';
import { unwrap } from './archive-project.js';
import { fixtureBatch, fixtureEvent } from './capture-batch.js';

export interface FixtureEvent {
  readonly text: string;
  readonly kind?: NewEvent['kind'];
  readonly agent?: 'main' | `sub:${string}`;
  readonly tool?: string | null;
  readonly head?: string | null;
  readonly ts?: string;
}

/**
 * Capture one session into the record and the index. The nth event of every session has the same `source_uid`, so two
 * sessions of the same text are copies of each other, as a fork makes them.
 */
export function captureIndexed(
  p: ProjectRef, sessionId: SessionId, inputs: readonly (string | FixtureEvent)[], meta: Partial<CaptureBatch['meta']> = {},
): void {
  const base = fixtureBatch(sessionId, 0, inputs.length);
  const events = inputs.map((input, i): NewEvent => {
    const item = typeof input === 'string' ? { text: input } : input;
    const event = fixtureEvent(i, item.text);
    return {
      ...event,
      kind: item.kind ?? event.kind, agent: (item.agent ?? event.agent) as NewEvent['agent'], tool: item.tool ?? event.tool,
      head: item.head ?? event.head, ts: item.ts ?? event.ts,
    };
  });
  unwrap(writeBatch(p, { ...base, events, meta: { ...base.meta, ...meta } }, { indexer: createIndexer() }));
}
