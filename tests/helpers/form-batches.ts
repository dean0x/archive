import type { FormFile, FormRead, FormRow } from '../../packages/archive/src/agents/form.js';
import { unwrap } from './archive-project.js';

const MOST_CHUNKS = 10_000;

/** What the chunks of one batch give: their rows, the last place of each file and the lines that are too long. */
export interface FormBatch {
  readonly rows: readonly FormRow[];
  readonly files: Readonly<Record<string, FormFile>>;
  readonly oversize: number;
}

/** A read to its end, batch by batch, with the count of its chunks. */
export function batchesOf(read: FormRead): { readonly chunks: number; readonly batches: readonly FormBatch[] } {
  const batches: FormBatch[] = [];
  let open: FormBatch = { rows: [], files: {}, oversize: 0 };
  for (let chunks = 1; chunks <= MOST_CHUNKS; chunks += 1) {
    const chunk = unwrap(read.next());
    open = {
      rows: [...open.rows, ...chunk.rows], files: { ...open.files, ...chunk.files }, oversize: open.oversize + chunk.oversize,
    };
    if (chunk.batchGoesOn !== true) {
      batches.push(open);
      open = { rows: [], files: {}, oversize: 0 };
    }
    if (chunk.done) return { chunks, batches };
  }
  throw new Error('The read did not end');
}
