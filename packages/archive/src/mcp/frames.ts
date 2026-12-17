/** The longest line that the server reads, in bytes without the newline: 64 KB (contract 11.2). */
export const MAX_LINE_BYTES = 65_536;

const NEWLINE = 0x0a;

export type Frame =
  | { readonly kind: 'line'; readonly bytes: Buffer }
  | { readonly kind: 'too-long' };

export interface FrameReader {
  /** Take the next chunk of the stream. Give back every line that the chunk completes, in order. */
  push(chunk: Uint8Array): readonly Frame[];
}

/**
 * Cut a byte stream into lines. A chunk may hold part of a line or many lines, so the reader keeps the part of the
 * line that is not complete. A line over `maxBytes` gives one `too-long` frame at the chunk that crosses the limit,
 * before its newline arrives. The reader drops the held bytes then and every later byte up to the newline, so it never
 * holds more than `maxBytes` of a line.
 */
export function createFrameReader(maxBytes: number = MAX_LINE_BYTES): FrameReader {
  let parts: Buffer[] = [];
  let size = 0;
  let skipping = false;
  return {
    push(chunk: Uint8Array): readonly Frame[] {
      const bytes = Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength);
      const frames: Frame[] = [];
      let offset = 0;
      while (offset < bytes.length) {
        const newline = bytes.indexOf(NEWLINE, offset);
        const piece = bytes.subarray(offset, newline === -1 ? bytes.length : newline);
        if (!skipping) {
          if (size + piece.length > maxBytes) {
            frames.push({ kind: 'too-long' });
            skipping = true;
            parts = [];
            size = 0;
          } else {
            parts.push(piece);
            size += piece.length;
          }
        }
        if (newline === -1) break;
        if (skipping) {
          skipping = false;
        } else {
          frames.push({ kind: 'line', bytes: Buffer.concat(parts, size) });
          parts = [];
          size = 0;
        }
        offset = newline + 1;
      }
      return frames;
    },
  };
}
