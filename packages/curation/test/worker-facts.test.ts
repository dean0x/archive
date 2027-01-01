import { err, ok, parseSessionId } from '@internal/contract';
import type { ArchiveEvent, ErrorCode, SessionId } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { itemId } from './fixtures/curation-store.js';
import { fixtureProjectRef } from './fixtures/archive-stub.js';
import type { RunMode } from '../src/core/curator-io.js';
import type { CuratorDelta } from '../src/core/schema.js';
import type { OriginFacts } from '../src/core/session-entries.js';
import { MAX_SOURCE_READS, readReplyFacts } from '../src/shell/worker-facts.js';
import type { FactsArchive } from '../src/shell/worker-facts.js';
import type { StoredLink } from '../src/shell/store.js';

function session(version: 4 | 8, index: number): SessionId {
  const parsed = parseSessionId(`00000000-0000-${version}000-8000-${String(index).padStart(12, '0')}`);
  if (!parsed.ok) throw new Error(parsed.error.code);
  return parsed.value;
}

const NO_LISTS = { imported: [], undone: [], estimated: [], replaced: [] };
const CLAUDE: OriginFacts = { agent: 'claude-code', class: 1, notes: 'yes', prompts: null, ...NO_LISTS };
const CODEX: OriginFacts = { agent: 'codex', class: 2, notes: 'yes', prompts: [[2, 1, 'later']], ...NO_LISTS };
const AT = '2026-12-20T09:00:00Z';
const ITEM = itemId('kept');

const event = (seq: number): ArchiveEvent => ({
  seq, ts: AT, kind: 'user', agent: 'main', tool: null, tool_use_id: null, head: null, text: 'A rule.', truncated: false,
  redactions: 0, source_uid: `h:${'0'.repeat(32)}`,
});

/** An archive that has every row, with a note of the reads. The reads after the first `good` ones give `fault`. */
function archiveOf(origins: ReadonlyMap<SessionId, OriginFacts>, fault?: ErrorCode, good = 0) {
  const reads: Array<{ readonly sessionId: string; readonly seq: number }> = [];
  const archive: FactsArchive = {
    sessionOrigins: () => ok(new Map(origins) as never),
    copyGroups: async (_, ids) => ok(new Map((ids as readonly SessionId[]).map(id => [id, id]))),
    readEvents: (_, sessionId, { afterSeq }) => {
      const seq = (afterSeq ?? 0) + 1;
      reads.push({ sessionId, seq });
      return fault === undefined || reads.length <= good ? ok({ events: [event(seq)], lastSeq: seq }) : err(fault);
    },
  };
  return { archive, reads };
}

/** The links of one session, the newest first, as the store gives them. */
const linksTo = (sessionId: SessionId, rows: number): readonly StoredLink[] =>
  Array.from({ length: rows }, (_, at) => ({ sessionId, seq: rows - at, rank: at + 1 }));

type NamedKind = Exclude<CuratorDelta['kind'], 'add'>;
const change = (kind: NamedKind, id = ITEM): CuratorDelta => ({ kind, itemId: id, citations: [] }) as never;

const read = (
  archive: FactsArchive, links: readonly StoredLink[], deltas = [change('retire')], mode: RunMode = 'extract',
) => readReplyFacts(fixtureProjectRef(), archive, new Map([[ITEM, links]]), [], { mode, deltas });

describe('the stored rows that a commit reads', () => {
  const ids = [1, 2, 3, 4].map(index => session(4, index));

  it('reads at most the bound, and the newest rows of each session first', async () => {
    const { archive, reads } = archiveOf(new Map(ids.map(id => [id, CLAUDE])));

    const facts = await read(archive, ids.flatMap(id => linksTo(id, 20)));

    expect(reads).toHaveLength(MAX_SOURCE_READS);
    expect(ids.map(id => Math.min(...reads.filter(one => one.sessionId === id).map(one => one.seq)))).toEqual([6, 6, 6, 6]);
    if (!facts.ok) throw new Error(facts.error.code);
    expect(facts.value.links.get(ITEM)!.filter(link => link.facts === null).map(link => link.seq))
      .toEqual(ids.flatMap(() => [5, 4, 3, 2, 1]));
  });

  it('takes no read for a row of another agent that is no prompt', async () => {
    const other = session(8, 1);
    const { archive, reads } = archiveOf(new Map([[other, CODEX]]));

    await read(archive, linksTo(other, 5));

    expect(reads).toEqual([{ sessionId: other, seq: 2 }]);
  });

  it.each<ErrorCode>(['NOT_FOUND', 'IO_ERROR', 'INPUT_TOO_LARGE'])(
    'counts a row for nothing when its read gives %s', async code => {
      const origins = new Map([[ids[0]!, CLAUDE]]);

      expect(await read(archiveOf(origins, code).archive, linksTo(ids[0]!, 1)))
        .toMatchObject({ ok: true, value: { links: new Map([[ITEM, [{ seq: 1, facts: null }]]]) } });
    },
  );

  it('counts a prompt for nothing when the read of its next pieces finds damage', async () => {
    const other = session(8, 1);
    const inPieces: OriginFacts = { ...CODEX, prompts: [[1, 2, 'later']] };
    const { archive, reads } = archiveOf(new Map([[other, inPieces]]), 'IO_ERROR', 1);

    const facts = await read(archive, linksTo(other, 1));

    expect(reads).toHaveLength(2);
    expect(facts).toMatchObject({ ok: true, value: { links: new Map([[ITEM, [{ seq: 1, facts: null }]]]) } });
  });

  it.each<ErrorCode>(['LOCK_BUSY', 'NOT_ACTIVE', 'UNTRUSTED_FILE'])('ends when the read of a row gives %s', async code => {
    const origins = new Map([[ids[0]!, CLAUDE]]);

    expect(await read(archiveOf(origins, code).archive, linksTo(ids[0]!, 1)))
      .toMatchObject({ ok: false, error: { code } });
  });

  it.each<NamedKind>(['patch', 'supersede', 'retire', 'contradicted'])(
    'reads a row of each class but 3 for %s', async kind => {
      const other = session(8, 1);
      const unsafe = session(8, 2);
      const { archive, reads } = archiveOf(new Map([[ids[0]!, CLAUDE], [other, CODEX], [unsafe, { ...CODEX, class: 3 }]]));
      const links = [...linksTo(ids[0]!, 1), { sessionId: other, seq: 2, rank: 1 }, { sessionId: unsafe, seq: 2, rank: 1 }];

      await read(archive, links, [change(kind)]);

      expect(reads.map(one => one.sessionId)).toEqual([ids[0], other]);
    },
  );

  it('reads no event for a reinforce of sources of Claude Code', async () => {
    const { archive, reads } = archiveOf(new Map(ids.map(id => [id, CLAUDE])));

    const facts = await read(archive, ids.flatMap(id => linksTo(id, 2)), [change('reinforce')]);

    expect(reads).toEqual([]);
    expect(facts).toMatchObject({ ok: true });
  });

  it('reads the stored typed evidence of a wish that waits', async () => {
    const id = session(4, 1);
    const { archive } = archiveOf(new Map([[id, CLAUDE]]));
    const facts = await readReplyFacts(fixtureProjectRef(), archive, new Map([[ITEM, linksTo(id, 1)]]), [], {
      mode: 'extract', deltas: [change('reinforce')], waitingWishes: new Set([ITEM]),
    });

    expect(facts.ok && facts.value.links.get(ITEM)?.[0]?.facts).toMatchObject({ trust: 1, mark: 'typed' });
  });

  it('reads a row of class 2 for a reinforce', async () => {
    const other = session(8, 1);
    const { archive, reads } = archiveOf(new Map([[other, CODEX]]));

    await read(archive, linksTo(other, 2), [change('reinforce')]);

    expect(reads).toEqual([{ sessionId: other, seq: 2 }]);
  });

  it('reads no event in a review, and keeps the links', async () => {
    const other = session(8, 1);
    const { archive, reads } = archiveOf(new Map([[ids[0]!, CLAUDE], [other, CODEX]]));

    const facts = await read(archive, [...linksTo(ids[0]!, 1), ...linksTo(other, 2)], [change('retire')], 'review');

    expect(reads).toEqual([]);
    if (!facts.ok) throw new Error(facts.error.code);
    expect(facts.value.links.get(ITEM)!.map(link => link.seq)).toEqual([1, 2, 1]);
  });

  it('keeps the bound for the note that needs its rows when another has many', async () => {
    const many = itemId('many');
    const { archive, reads } = archiveOf(new Map(ids.map(id => [id, CLAUDE])));
    const stored = new Map([
      [many, ids.slice(0, 3).flatMap(id => linksTo(id, 30))],
      [ITEM, linksTo(ids[3]!, 3)],
    ]);

    await readReplyFacts(fixtureProjectRef(), archive, stored, [], {
      mode: 'extract', deltas: [change('reinforce', many), change('retire')],
    });

    expect(reads).toEqual([3, 2, 1].map(seq => ({ sessionId: ids[3], seq })));
  });
});
