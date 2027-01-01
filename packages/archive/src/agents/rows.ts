import { parseJson } from '@internal/contract';
import { LISTED_FILE_DROP, NO_CALL_DROP, dropsResult, judgeAgentUse } from '../redact/secret-files.js';
import type { FormFile, FormRow, FormTime } from './form.js';
import { fieldsOf, toolUseOf } from './tools.js';
import type { Fields } from './tools.js';

/** What the readers of session files share: how a line becomes fields, and the rows that have one form for all agents. */

/** The most pictures of one row that are counted. */
const MAX_MEDIA = 256;
/** The most attached files of one message that are judged. A message with more counts as one with a listed file. */
const MAX_ATTACHED = 1_000;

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

/** A summary that the agent wrote of earlier rows. */
export function summaryRows(line: RowLine, nativeId: string, summary: unknown): readonly FormRow[] {
  const said = textOf(summary);
  return said === undefined
    ? unknownRow(line, 'damaged') : [{ ...baseRow(line, nativeId), type: 'summary', text: said, imported: line.imported }];
}

/**
 * A call of a tool. A call with no id, no tool or no input can not be judged, so its result has no call. `callId` only
 * joins a call and its result. `nativeId` is the id of the row, and each reader chooses it.
 */
export function callRows(
  agent: string, line: RowLine, callId: string | undefined, tool: string | undefined, input: unknown,
  nativeId: string | undefined,
): readonly FormRow[] {
  if (callId === undefined || nativeId === undefined || tool === undefined || input === undefined) {
    return unknownRow(line, 'damaged');
  }
  const use = toolUseOf(agent, tool, input);
  return [{ ...baseRow(line, nativeId), type: 'tool_call', callId, tool, use, input, imported: line.imported }];
}

export function resultRows(
  line: RowLine, callId: string | undefined, content: unknown, nativeId: string | undefined,
): readonly FormRow[] {
  const parts = partsOf(content);
  if (callId === undefined || nativeId === undefined || parts === undefined) return unknownRow(line, 'damaged');
  return [
    { ...baseRow(line, nativeId), type: 'tool_result', callId, text: parts.text ?? '', imported: line.imported },
    ...mediaRows(line, nativeId, parts.pictures, parts.encoded),
  ];
}

/**
 * The text with `marker` from `from` to the last of the `ends`, or to its own end if none stands after `from`. The cut
 * goes to the last mark, because the text that is cut can hold the mark.
 */
function cutToLast(text: string, from: number, marker: string, ends: readonly string[]): string {
  const to = Math.max(...ends.map(end => text.lastIndexOf(end)));
  return `${text.slice(0, from)}${marker}${to < from ? '' : text.slice(to)}`;
}

/**
 * A block of output of a program that an agent adds to a message: no call says what that program read. The cut starts
 * after the first match of `start`, which is not a global pattern.
 */
export function withoutBlock(text: string, start: RegExp, ...ends: readonly string[]): string {
  const found = start.exec(text);
  return found === null ? text : cutToLast(text, found.index + found[0].length, NO_CALL_DROP, ends);
}

/**
 * True for the path or the address of a listed file, or of a session file of another program, whose text goes like a
 * result that names it. A `file:` address is judged with its `%` codes decoded, and one that can not be decoded counts
 * as listed.
 */
export function isListedAddress(address: string, folder: string): boolean {
  let path = address;
  if (/file:/iu.test(address)) {
    try {
      path = decodeURIComponent(address);
    } catch {
      return true;
    }
  }
  return dropsResult(judgeAgentUse({ class: 'read', paths: [path], commands: [] }, { path }, folder));
}

/**
 * An agent puts a file that the person attaches into the message, after a `header` that names its path or address. For
 * a listed file the text is cut from there to the last `end` mark, or to the end of the text where the form has no mark.
 * `header` is a global pattern with the path as its first group. A header that gives no path counts as a listed file.
 */
export function withoutListedFiles(text: string, folder: string, header: RegExp, end?: string): string {
  let judged = 0;
  for (const found of text.matchAll(header)) {
    judged += 1;
    const path = found[1];
    if (judged <= MAX_ATTACHED && path !== undefined && !isListedAddress(path, folder)) continue;
    return cutToLast(text, found.index + found[0].length, LISTED_FILE_DROP, end === undefined ? [] : [end]);
  }
  return text;
}

/**
 * A search of OpenCode or Crush names each file in a heading line, with the found lines below it. The lines of a listed
 * file are cut, up to the next heading of a file that is not listed. `heading` takes a whole line, with the path as its
 * first group. Only `\n` ends a line, so that a `\r` inside a found line makes no heading. More headings than the limit
 * count as listed.
 */
export function withoutListedSearch(text: string, folder: string, heading: RegExp): string {
  const kept: string[] = [];
  let judged = 0;
  let listed = false;
  for (const line of text.split('\n')) {
    const whole = line.endsWith('\r') ? line.slice(0, -1) : line;
    const path = heading.exec(whole)?.[1];
    if (path !== undefined) {
      judged += 1;
      const hit = judged > MAX_ATTACHED || isListedAddress(path, folder);
      if (hit && !listed) kept.push(`${whole}${LISTED_FILE_DROP}`);
      listed = hit;
    }
    if (!listed) kept.push(line);
  }
  return kept.join('\n');
}

/** The start of the text of a file in an answer: a fence, an edit block, or a header of a patch or of a diff. */
const FENCE = /^[ \t>]*(?:`{3,}|~{3,})|<(?:source|code|pre|codeblock|sourcecode)\b|^<{5,9} SEARCH\b|^\*\*\* (?:Begin Patch|(?:Update|Add|Delete) File:)|^(?:---|\+\+\+) \S/u;
const FENCE_END = /^[ \t>]*(?:`{3,}|~{3,})[ \t]*$|<\/(?:source|code|pre|codeblock|sourcecode)>|^>{5,9} REPLACE\b|^\*\*\* End Patch\b/u;
/** The lines before a fence, and the first ones in it, that can name its file. */
const FENCE_NEAR = 3;
const HEADER_PREFIX = /^\s*(?:--- a\/|\+\+\+ b\/|\*\*\* (?:Update|Add|Delete) File:)/u;
const HEADER_MARKS = /[#*`:"'\u2018\u2019\u201c\u201d]/gu;
/** A longer line is judged by its end, where the name of a file stands. */
const MAX_HEADER_CHARS = 2_048;

function namesListedHeader(line: string, folder: string): boolean {
  const name = line.slice(-MAX_HEADER_CHARS).replace(HEADER_PREFIX, '').replaceAll(HEADER_MARKS, ' ').trim();
  return name !== '' && isListedAddress(name, folder);
}

/**
 * A model quotes a file between fences, or writes an edit of it, with its name next to it. For a listed file the text is
 * cut from the fence to the last end mark of the text, or to its end where none is there: `open` says that. The cut goes
 * to the last mark, because the text of the file can hold the mark. More fences than the limit count as listed.
 */
export function withoutListedFences(text: string, folder: string): { readonly text: string; readonly open: boolean } {
  const lines = text.split('\n');
  let judged = 0;
  for (const [at, line] of lines.entries()) {
    if (!FENCE.test(line)) continue;
    judged += 1;
    const near = lines.slice(Math.max(0, at - FENCE_NEAR), at + FENCE_NEAR + 1);
    if (judged <= MAX_ATTACHED && !near.some(one => namesListedHeader(one, folder))) continue;
    let end = lines.length - 1;
    while (end > at && !FENCE_END.test(lines[end] as string)) end -= 1;
    const rest = end > at ? lines.slice(end) : [];
    return { text: [...lines.slice(0, at), LISTED_FILE_DROP, ...rest].join('\n'), open: rest.length === 0 };
  }
  return { text, open: false };
}

/** The mark that the rows from the position `from` up to here are not part of the present conversation. */
export const undoneRow = (from: number, sub: string | null = null): FormRow =>
  ({ nativeId: null, part: 0, time: null, sub, replaces: null, type: 'undone', from: { row: from } });

/** The text and the other blocks of a content that is a text or a list of blocks, else undefined. */
export function partsOf(content: unknown): ReturnType<typeof contentOf> | undefined {
  if (typeof content === 'string') return { text: content, pictures: 0, encoded: 0 };
  return Array.isArray(content) ? contentOf(content) : undefined;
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
    } else if (type === 'image' || type === 'local_image' || type === 'input_image' || type === 'image_url') pictures += 1;
    else if (type === 'audio' || type === 'local_audio' || type === 'input_audio' || type === 'audio_url' ||
      type === 'video_url') encoded += 1;
  }
  return { text: texts.length === 0 ? undefined : texts.join(''), pictures, encoded };
}

/** The stored place of a file from the offsets of a read. */
export const placeOf = ({ offset, size, mtime_ms, head_fingerprint, tail_fingerprint }: FormFile): FormFile =>
  ({ offset, size, mtime_ms, head_fingerprint, tail_fingerprint });
