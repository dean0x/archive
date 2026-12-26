import type { CuratorDelta } from './schema.js';

/** What decides if two notes of one answer belong together. `undefined` is a kind or an item that cannot be read. */
export interface LinkFacts {
  readonly kind: CuratorDelta['kind'] | undefined;
  readonly itemId: string | undefined;
}

const CHANGES: ReadonlySet<LinkFacts['kind']> = new Set(['patch', 'supersede', 'retire', undefined]);
const WRITES: ReadonlySet<LinkFacts['kind']> = new Set(['add', 'patch', 'supersede', undefined]);

/**
 * True when `note` must not stay without `lost`. Two changes of one item belong together. A retired item can have its
 * content in a written note of the same answer, so it stays when that note is lost. The replacement of a merge stays
 * out when the retire of the merge is lost.
 */
function needs(note: LinkFacts, lost: LinkFacts): boolean {
  if (note.itemId !== undefined && note.itemId === lost.itemId && CHANGES.has(note.kind) && CHANGES.has(lost.kind)) return true;
  if (note.kind === 'retire') return WRITES.has(lost.kind);
  return note.kind === 'supersede' && (lost.kind === 'retire' || lost.kind === undefined);
}

/** The notes that go with the lost ones: their indexes, without the lost ones. Each round adds one or ends the loop. */
export function linkedTo(notes: readonly LinkFacts[], lost: ReadonlySet<number>): ReadonlySet<number> {
  const out = new Set(lost);
  for (let round = 0; round < notes.length; round += 1) {
    const next = notes.findIndex((note, index) => !out.has(index) && [...out].some(other => {
      const gone = notes[other];
      return gone !== undefined && needs(note, gone);
    }));
    if (next < 0) break;
    out.add(next);
  }
  return new Set([...out].filter(index => !lost.has(index)));
}
