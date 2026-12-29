import { parseSessionId } from '@internal/contract';

/**
 * The one module that knows the source format of Claude Code (contract 4.2). The format is internal to Claude Code
 * and changes. An entry that this module cannot map gives no event and is counted as unknown, never an error.
 */

/** The text that stands in place of an image (contract 4.2). */
export const IMAGE_DROP = '[DROPPED:image]';

export type TextKind = 'user' | 'assistant' | 'summary' | 'system';

/** One event at its content block index, or after the last block for command args. */
export type MappedBlock =
  | { readonly type: 'text'; readonly index: number; readonly kind: TextKind; readonly text: string }
  | { readonly type: 'tool_use'; readonly index: number; readonly id: string; readonly name: string; readonly input: unknown }
  | { readonly type: 'tool_result'; readonly index: number; readonly id: string; readonly text: string; readonly taskId?: string };

/** Session facts that the first entries carry. The values are raw: the caller checks and redacts them. */
export interface EntryMeta {
  readonly cwd: string | undefined;
  readonly gitBranch: string | undefined;
  readonly version: string | undefined;
  readonly forkedFrom: string | undefined;
}

export interface MappedEntry extends Mapping {
  /** The `uuid` of the entry if it is a valid one. Else the caller uses the hash key of the line. */
  readonly uuid: string | undefined;
  /** The entry time in UTC, if the entry has a valid one. */
  readonly timestamp: string | undefined;
  readonly meta: EntryMeta;
}

type Fields = Readonly<Record<string, unknown>>;

// Entry types that carry no conversation. They are known, so they are not counted as unknown.
const METADATA_TYPES: ReadonlySet<string> = new Set(['file-history-snapshot', 'queue-operation']);
const SKIPPED_BLOCKS: ReadonlySet<string> = new Set(['thinking', 'redacted_thinking']);
const NO_META: EntryMeta = { cwd: undefined, gitBranch: undefined, version: undefined, forkedFrom: undefined };
const MAX_TIME_CHARS = 64;
// An event line must stay far below the read limit of the record, so a name or an id has a bound.
const MAX_TOOL_NAME_CHARS = 128;
const MAX_TOOL_USE_ID_CHARS = 200;
const TIME_START = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T/;
const ZONED_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})(?![\s\S])/u;
const END_OF_YEAR_9999 = Date.UTC(10_000, 0, 1);

function fieldsOf(value: unknown): Fields | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Fields : undefined;
}

function textOf(value: unknown): string | undefined {
  return typeof value === 'string' ? value : undefined;
}

function usable(value: string | undefined, max: number): value is string {
  return value !== undefined && value !== '' && value.length <= max;
}

/** A time in any ISO 8601 form becomes the UTC form of the record. Anything else gives `undefined`. */
export function normalizeTime(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > MAX_TIME_CHARS || !TIME_START.test(value)) return undefined;
  const ms = Date.parse(value);
  return Number.isFinite(ms) && ms >= 0 && ms < END_OF_YEAR_9999 ? new Date(ms).toISOString() : undefined;
}

/** Use only explicit UTC or offset times for managed capture. */
export function entryConsent(value: unknown, entry: MappedEntry, at: string): 'allow' | 'refused' | 'skip-summary' {
  const fields = fieldsOf(value);
  const timestamp = fields?.['timestamp'];
  if (timestamp === undefined) {
    if (fields?.['type'] === 'summary') return 'skip-summary';
    return entry.blocks.length === 0 ? 'allow' : 'refused';
  }
  if (typeof timestamp !== 'string' || entry.timestamp === undefined || !ZONED_TIME.test(timestamp)) return 'refused';
  // Date.parse rolls some invalid calendar dates into the next month.
  const day = `${timestamp.slice(0, 10)}T00:00:00.000Z`;
  const ms = Date.parse(day);
  if (!Number.isFinite(ms) || new Date(ms).toISOString() !== day) return 'refused';
  return entry.timestamp < at ? 'refused' : 'allow';
}

function metaOf(entry: Fields): EntryMeta {
  return {
    cwd: textOf(entry['cwd']), gitBranch: textOf(entry['gitBranch']), version: textOf(entry['version']),
    forkedFrom: textOf(fieldsOf(entry['forkedFrom'])?.['sessionId']),
  };
}

function userTextKind(entry: Fields, origin: unknown): TextKind {
  if (entry['isCompactSummary'] === true) return 'summary';
  if (entry['isMeta'] === true) return 'system';
  return fieldsOf(origin)?.['kind'] === 'human' ? 'user' : 'system';
}

/** The text of a tool result. An image becomes its marker. A form that is not known gives `undefined`. */
function resultText(content: unknown): string | undefined {
  if (typeof content === 'string') return content;
  if (content === undefined || content === null) return '';
  if (!Array.isArray(content)) return undefined;
  const parts: string[] = [];
  for (const part of content as readonly unknown[]) {
    const fields = fieldsOf(part);
    if (fields?.['type'] === 'text' && typeof fields['text'] === 'string') parts.push(fields['text']);
    else if (fields?.['type'] === 'image') parts.push(IMAGE_DROP);
  }
  return parts.join('\n');
}

interface Mapping {
  readonly blocks: readonly MappedBlock[];
  /** True if the entry, or a block of it, has a form that this module does not know. */
  readonly unknown: boolean;
  /** The new args index and the retained blocks from which it took text. */
  readonly commandArgs?: { readonly index: number; readonly movedFrom: ReadonlySet<number> };
}

function mapBlock(raw: unknown, index: number, kind: TextKind): MappedBlock | 'skip' | 'unknown' {
  const block = fieldsOf(raw);
  const type = block === undefined ? undefined : textOf(block['type']);
  if (block === undefined || type === undefined) return 'unknown';
  if (SKIPPED_BLOCKS.has(type)) return 'skip';
  switch (type) {
    case 'text': {
      const text = textOf(block['text']);
      if (text === undefined) return 'unknown';
      return text.trim() === '' ? 'skip' : { type: 'text', index, kind, text };
    }
    case 'image':
      return { type: 'text', index, kind, text: IMAGE_DROP };
    case 'tool_use': {
      const id = textOf(block['id']);
      const name = textOf(block['name']);
      return !usable(id, MAX_TOOL_USE_ID_CHARS) || !usable(name, MAX_TOOL_NAME_CHARS)
        ? 'unknown' : { type: 'tool_use', index, id, name, input: block['input'] };
    }
    case 'tool_result': {
      const id = textOf(block['tool_use_id']);
      const text = resultText(block['content']);
      return !usable(id, MAX_TOOL_USE_ID_CHARS) || text === undefined ? 'unknown' : { type: 'tool_result', index, id, text };
    }
    default:
      return 'unknown';
  }
}

function mapContent(content: unknown, kind: TextKind): Mapping {
  if (typeof content === 'string') {
    return { blocks: content.trim() === '' ? [] : [{ type: 'text', index: 0, kind, text: content }], unknown: false };
  }
  if (!Array.isArray(content)) return { blocks: [], unknown: true };
  const blocks: MappedBlock[] = [];
  let unknown = false;
  (content as readonly unknown[]).forEach((raw, index) => {
    const mapped = mapBlock(raw, index, kind);
    if (mapped === 'unknown') unknown = true;
    else if (mapped !== 'skip') blocks.push(mapped);
  });
  return { blocks, unknown };
}

const ARGS_OPEN = '<command-args>';
const ARGS_CLOSE = '</command-args>';

function withCommandArgs(mapped: Mapping, content: string | readonly unknown[]): Mapping {
  const { blocks } = mapped;
  const isText = (block: MappedBlock | undefined): block is Extract<MappedBlock, { type: 'text' }> =>
    block?.type === 'text' && (typeof content === 'string' || fieldsOf(content[block.index])?.['type'] === 'text');
  const first = blocks[0];
  if (!isText(first) || first.index !== 0 ||
    (!first.text.startsWith('<command-message>') && !first.text.startsWith('<command-name>'))) return mapped;

  let start: { block: number; offset: number } | undefined;
  let end: { block: number; offset: number } | undefined;
  for (const [index, block] of blocks.entries()) {
    if (!isText(block)) continue;
    if (start === undefined) {
      const offset = block.text.indexOf(ARGS_OPEN);
      if (offset >= 0) start = { block: index, offset };
    }
    const offset = block.text.lastIndexOf(ARGS_CLOSE);
    if (offset >= 0) end = { block: index, offset };
  }
  if (start === undefined || end === undefined || end.block < start.block ||
    (end.block === start.block && end.offset < start.offset + ARGS_OPEN.length)) return mapped;

  const args: string[] = [];
  const rest: MappedBlock[] = [];
  const movedFrom = new Set<number>();
  for (const [index, block] of blocks.entries()) {
    if (!isText(block) || index < start.block || index > end.block) {
      rest.push(block);
      continue;
    }
    const atStart = index === start.block;
    const atEnd = index === end.block;
    args.push(block.text.slice(atStart ? start.offset + ARGS_OPEN.length : 0, atEnd ? end.offset : undefined));
    const text = (atStart ? block.text.slice(0, start.offset) : '') +
      (atEnd ? block.text.slice(end.offset + ARGS_CLOSE.length) : '');
    if (text.trim() !== '') {
      rest.push({ ...block, text });
      movedFrom.add(block.index);
    }
  }
  const text = args.join('\n');
  if (text.trim() === '') return { ...mapped, blocks: rest };
  const index = typeof content === 'string' ? 1 : content.length;
  rest.push({ type: 'text', index, kind: 'user', text });
  return { ...mapped, blocks: rest, commandArgs: { index, movedFrom } };
}

/** The entry of a result holds the id of the background task that the call started. Such an entry has one result. */
function withTaskId(mapped: Mapping, entry: Fields): Mapping {
  const taskId = textOf(fieldsOf(entry['toolUseResult'])?.['backgroundTaskId']);
  if (!usable(taskId, MAX_TOOL_USE_ID_CHARS)) return mapped;
  return { ...mapped, blocks: mapped.blocks.map(block => block.type === 'tool_result' ? { ...block, taskId } : block) };
}

function mapUser(entry: Fields): Mapping {
  const content = fieldsOf(entry['message'])?.['content'];
  const mapped = withTaskId(mapContent(content, userTextKind(entry, entry['origin'])), entry);
  if ((typeof content !== 'string' && !Array.isArray(content)) || Object.hasOwn(entry, 'origin') ||
    Object.hasOwn(entry, 'isCompactSummary') || (Object.hasOwn(entry, 'isMeta') && entry['isMeta'] !== false)) return mapped;
  return withCommandArgs(mapped, content);
}

function mapAttachment(entry: Fields): Mapping {
  const attachment = fieldsOf(entry['attachment']);
  if (attachment?.['type'] !== 'queued_command') return { blocks: [], unknown: true };
  const prompt = attachment['prompt'];
  if (Array.isArray(prompt) && !prompt.every((part: unknown) => {
    const block = fieldsOf(part);
    return block?.['type'] === 'text' && typeof block['text'] === 'string';
  })) return { blocks: [], unknown: true };
  return mapContent(prompt, userTextKind(entry, attachment['origin']));
}

/** A line of text at the top of an entry: a summary entry holds `summary`, a system entry holds `content`. */
function mapPlain(entry: Fields, field: string, kind: TextKind): Mapping {
  const text = textOf(entry[field]);
  if (text === undefined) return { blocks: [], unknown: true };
  return { blocks: text.trim() === '' ? [] : [{ type: 'text', index: 0, kind, text }], unknown: false };
}

function mapBody(entry: Fields, type: string): Mapping {
  switch (type) {
    case 'user':
      return mapUser(entry);
    case 'assistant':
      return mapContent(fieldsOf(entry['message'])?.['content'], 'assistant');
    case 'attachment':
      return mapAttachment(entry);
    case 'summary':
      return mapPlain(entry, 'summary', 'summary');
    case 'system':
      return mapPlain(entry, 'content', 'system');
    default:
      return { blocks: [], unknown: !METADATA_TYPES.has(type) };
  }
}

/** Map one parsed source entry to its events. This function never throws and never fails. */
export function mapEntry(value: unknown): MappedEntry {
  const entry = fieldsOf(value);
  const type = entry === undefined ? undefined : textOf(entry['type']);
  if (entry === undefined || type === undefined) return { uuid: undefined, timestamp: undefined, blocks: [], unknown: true, meta: NO_META };
  const uuid = textOf(entry['uuid']);
  return {
    uuid: uuid !== undefined && parseSessionId(uuid).ok ? uuid : undefined,
    timestamp: normalizeTime(entry['timestamp']),
    ...mapBody(entry, type),
    meta: metaOf(entry),
  };
}
