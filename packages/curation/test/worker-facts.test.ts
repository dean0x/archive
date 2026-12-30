import { err, ok, parseSessionId } from '@internal/contract';
import type { ArchiveEvent, ErrorCode, SessionId } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { itemId } from './fixtures/curation-store.js';
import { fixtureProjectRef } from './fixtures/archive-stub.js';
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

/** An archive that has every row, with a note of the reads. */
function archiveOf(origins: ReadonlyMap<SessionId, OriginFacts>, fault?: ErrorCode) {
  const reads: Array<{ readonly sessionId: string; readonly seq: number }> = [];
  const archive: FactsArchive = {
    sessionOrigins: () => ok(new Map(origins) as never),
    copyGroups: async (_, ids) => ok(new Map((ids as readonly SessionId[]).map(id => [id, id]))),
    readEvents: (_, sessionId, { afterSeq }) => {
      const seq = (afterSeq ?? 0) + 1;
      reads.push({ sessionId, seq });
      return fault === undefined ? ok({ events: [event(seq)], lastSeq: seq }) : err(fault);
    },
  };
  return { archive, reads };
}

/** The links of one session, the newest first, as the store gives them. */
const linksTo = (sessionId: SessionId, rows: number): readonly StoredLink[] =>
  Array.from({ length: rows }, (_, at) => ({ sessionId, seq: rows - at, rank: at + 1 }));

const read = (archive: FactsArchive, links: readonly StoredLink[]) =>
  readReplyFacts(fixtureProjectRef(), archive, new Map([[ITEM, links]]), []);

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

  it('counts a row that is not found for nothing, and ends at another error', async () => {
    const links = linksTo(ids[0]!, 1);
    const origins = new Map([[ids[0]!, CLAUDE]]);

    expect(await read(archiveOf(origins, 'NOT_FOUND').archive, links))
      .toMatchObject({ ok: true, value: { links: new Map([[ITEM, [{ seq: 1, facts: null }]]]) } });
    expect(await read(archiveOf(origins, 'IO_ERROR').archive, links)).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
  });
});
