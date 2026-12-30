import { parseJson } from '@internal/contract';
import type { FormFile, FormRow, FormTime } from './form.js';
import { fieldsOf } from './tools.js';
import type { Fields } from './tools.js';

/** What the readers of session files share: how a line becomes fields, and the rows that have one form for all agents. */

/** The most pictures of one row that are counted. */
const MAX_MEDIA = 256;

/** The facts of one line that each of its rows has. */
export interface RowLine {
  readonly time: FormTime | null;
  readonly imported: boolean;
  /** The offset of the first byte of the line in its source, and its bytes. */
  readonly start: number;
  readonly bytes: number;
}

export const textOf = (value: unknown): string | undefined => (typeof value === 'string' && value !== '' ? value : undefined);

/** The fields of a line, or undefined for a line that is no JSON object. */
export function parsedLine(bytes: Buffer): Fields | undefined {
  const value = parseJson(bytes.toString('utf8'));
  return value.ok ? fieldsOf(value.value) : undefined;
}

export const baseRow = (line: RowLine, nativeId: string, part = 0) =>
  ({ nativeId, part, time: line.time, sub: null, replaces: null }) as const;

/** A row that the reader can not take: only its name and its size are kept. */
export const unknownRow = (line: RowLine, name: string): readonly FormRow[] =>
  [{ ...baseRow(line, ''), type: 'unknown', name, position: line.start, bytes: line.bytes }];

/** A marker row for each picture and each other block of encoded data, after the text of its row. */
export function mediaRows(line: RowLine, nativeId: string, pictures: number, encoded: number): readonly FormRow[] {
  const kinds = [
    ...Array<'picture'>(Math.min(pictures, MAX_MEDIA)).fill('picture'),
    ...Array<'encoded'>(Math.min(encoded, MAX_MEDIA)).fill('encoded'),
  ];
  return kinds.map((what, at) => ({ ...baseRow(line, nativeId, at + 1), type: 'dropped', what, imported: line.imported }));
}

/** The text parts of one message or result, joined with nothing, and the count of its other blocks. */
export function contentOf(content: readonly unknown[]): { text: string | undefined; pictures: number; encoded: number } {
  const texts: string[] = [];
  let pictures = 0;
  let encoded = 0;
  for (const value of content) {
    const part = fieldsOf(value);
    const type = textOf(part?.['type'])?.toLowerCase();
    if (type === 'text' || type === 'input_text' || type === 'output_text') {
      if (typeof part?.['text'] === 'string') texts.push(part['text']);
    } else if (type === 'image' || type === 'local_image' || type === 'input_image') pictures += 1;
    else if (type === 'audio' || type === 'local_audio' || type === 'input_audio') encoded += 1;
  }
  return { text: texts.length === 0 ? undefined : texts.join(''), pictures, encoded };
}

/** The stored place of a file from the offsets of a read. */
export const placeOf = ({ offset, size, mtime_ms, head_fingerprint, tail_fingerprint }: FormFile): FormFile =>
  ({ offset, size, mtime_ms, head_fingerprint, tail_fingerprint });
