// A source of form rows with invented text, for the tests of the ingest. It has only type imports, so a child
// process can load it as it is. The offset of a file is the count of its rows that were given.
import type { SourceOffsets } from '@internal/contract';
import type { FormChunk, FormFile, FormRow, FormSession, FormSource } from '../../packages/archive/src/agents/form.js';

export interface FormSpec {
  readonly session: FormSession;
  readonly reader: string | null;
  /** The rows of each file, in the order of the start time of the files. */
  readonly files: Readonly<Record<string, readonly FormRow[]>>;
  /** The most rows of one batch of the source. */
  readonly chunk?: number;
  /** The most rows of one chunk of a batch. Without it, a batch comes in one chunk. */
  readonly slice?: number;
  /** True for a source that reads each time from the start, like a database. */
  readonly always?: boolean;
  /** True if the last chunk says that the read gave every row of the source. */
  readonly whole?: boolean;
}

export interface FormHooks {
  /** Called before each chunk. */
  readonly onNext?: (call: number) => void;
  /** Called at each open with the offsets that the ingest gave. */
  readonly onOpen?: (offsets: SourceOffsets | undefined) => void;
}

const fingerprint = 'a'.repeat(64);

const place = (given: number, size: number): FormFile =>
  ({ offset: given, size, mtime_ms: size, head_fingerprint: fingerprint, tail_fingerprint: fingerprint });

export function formSource(spec: FormSpec, hooks: FormHooks = {}): FormSource {
  return {
    session: spec.session,
    reader: spec.reader,
    open(offsets) {
      hooks.onOpen?.(offsets);
      const fromStart = spec.always === true || offsets === undefined;
      const size = spec.chunk ?? Number.MAX_SAFE_INTEGER;
      const chunks: Omit<FormChunk, 'done'>[] = [];
      let rows: FormRow[] = [];
      let files: Record<string, FormFile> = {};
      let batched = 0;
      for (const [name, all] of Object.entries(spec.files)) {
        const start = fromStart ? 0 : offsets.files[name]?.offset ?? 0;
        files[name] = place(start, all.length);
        for (let at = start; at < all.length; at += 1) {
          rows.push(all[at] as FormRow);
          files[name] = place(at + 1, all.length);
          batched += 1;
          if (batched === size || rows.length === spec.slice) {
            chunks.push({ rows, files, oversize: 0, ...(batched === size ? {} : { batchGoesOn: true }) });
            batched %= size;
            rows = [];
            files = {};
          }
        }
      }
      if (chunks.length === 0 || rows.length > 0 || Object.keys(files).length > 0) chunks.push({ rows, files, oversize: 0 });
      let call = 0;
      return {
        ok: true,
        value: {
          fromStart,
          next() {
            hooks.onNext?.(call);
            const chunk = chunks[call];
            call += 1;
            if (chunk === undefined) throw new Error('The ingest asked for a chunk after the last one');
            const done = call === chunks.length;
            return { ok: true, value: { ...chunk, done, ...(done && spec.whole === true ? { whole: true } : {}) } };
          },
        },
      };
    },
  };
}
