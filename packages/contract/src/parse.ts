import {
  isAgentId, isCheckout, isCitation, isCommitSha, isEventAgent, isFileComponent, isHash, isItemId, isProjectId,
  isRecallCitation, isRowTypeName, isSessionId, isSourceUid, isStoredNativeId, parseFeedbackId, subagentFileId,
} from './ids.js';
import type { SessionId } from './ids.js';
import { isAgentName } from './names.js';
import { err, ok } from './result.js';
import type { Result } from './result.js';
import {
  AGENT_WAYS, DECISION_LIST_MAX, EVENT_KINDS, FEEDBACK_KINDS, HELD_DIGESTS_MAX, HOOK_EVENTS, HOOK_SOURCES, INSTALL_HOOKS_MAX,
  MACHINE_LIST_MAX, PROMPT_MARKS, PROMPT_PIECES_MAX, SIDE_LIST_MAX,
} from './types.js';
import type {
  AgentDecision, ArchiveConfig, ArchiveEvent, ArchiveState, BackfillProgress, CursorOptions, DecisionFile, DroppedCounts,
  EventKind, FeedbackEvent, FeedbackInput, HeldLine, HookPayload, InstallHook, InstallState, MachineEntry, MachineFile,
  MachineProject, ProjectFile, PromptEntry, QueueItem, ReadEventsOptions, RecentSessionOptions, ReplacedPair, SearchParams,
  SeqRange, SessionHeader, ShowParams, SideFile, SourceFileOffset, SourceOffsets, Tombstone, UnknownRows, WorkerPid,
} from './types.js';

type Decoder<T> = (input: unknown) => T | undefined;
type Data = Readonly<Record<string, unknown>>;

function guarded<T>(parse: () => Result<T>): Result<T> {
  try {
    return parse();
  } catch {
    // A hostile object can throw from reflection. Do not use its error text.
    return err('BAD_INPUT');
  }
}

function parseWith<T>(decode: Decoder<T>): (input: unknown) => Result<T> {
  return (input) => guarded(() => {
    const value = decode(input);
    return value === undefined ? err('BAD_INPUT') : ok(value);
  });
}

export function parseJson(input: unknown): Result<unknown> {
  if (typeof input !== 'string') return err('BAD_INPUT');
  return guarded(() => ok<unknown>(JSON.parse(input)));
}

// Copy own data fields. Do not read inherited fields or invoke accessor functions.
function record(input: unknown, fields?: readonly string[], exact = true): Data | undefined {
  if (input === null || typeof input !== 'object') return undefined;
  const prototype: unknown = Object.getPrototypeOf(input);
  if (prototype !== null && prototype !== Object.prototype) return undefined;
  const keys = fields === undefined || exact ? Reflect.ownKeys(input) : fields;
  const copy: Record<string, unknown> = { __proto__: null };
  for (const key of keys) {
    if (typeof key !== 'string' || (exact && fields !== undefined && !fields.includes(key))) return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(input, key);
    if (descriptor === undefined) continue;
    if (!Object.hasOwn(descriptor, 'value')) return undefined;
    copy[key] = descriptor.value;
  }
  return copy;
}

// With `exact` false, the decoder ignores a field that is not in `fields`.
function shape<T extends object>(fields: { [K in keyof T]-?: Decoder<T[K]> }, exact = true): Decoder<T> {
  const keys = Object.keys(fields) as (keyof T & string)[];
  return (input) => {
    const data = record(input, keys, exact);
    if (data === undefined) return undefined;
    const pairs = [];
    for (const key of keys) {
      const value = fields[key](data[key]);
      if (value === undefined) return undefined;
      pairs.push([key, value] as const);
    }
    // Each pair passed the decoder for its key.
    return Object.fromEntries(pairs) as T;
  };
}

function dictionary<T>(
  validKey: (key: string) => boolean, decode: Decoder<T>, max = Number.MAX_SAFE_INTEGER,
): Decoder<Readonly<Record<string, T>>> {
  return (input) => {
    const data = record(input);
    if (data === undefined || Object.keys(data).length > max) return undefined;
    const pairs = [];
    for (const key of Object.keys(data)) {
      if (!validKey(key)) return undefined;
      const value = decode(data[key]);
      if (value === undefined) return undefined;
      pairs.push([key, value] as const);
    }
    return Object.fromEntries(pairs);
  };
}

// An array of at most `max` entries. It reads own data fields only, so a hole or an accessor refuses the list.
function list<T>(decode: Decoder<T>, max: number): Decoder<readonly T[]> {
  return (input) => {
    if (!Array.isArray(input)) return undefined;
    const length = integer(Object.getOwnPropertyDescriptor(input, 'length')?.value);
    if (length === undefined || length > max) return undefined;
    const values: T[] = [];
    for (let i = 0; i < length; i++) {
      const value = decode(Object.getOwnPropertyDescriptor(input, i)?.value);
      if (value === undefined) return undefined;
      values.push(value);
    }
    return values;
  };
}

// An array with one entry for each decoder, in their order.
function tuple<T extends unknown[]>(...decoders: { [K in keyof T]: Decoder<T[K]> }): Decoder<T> {
  const items = list<unknown>((input) => input, decoders.length);
  return (input) => {
    const data = items(input);
    if (data?.length !== decoders.length) return undefined;
    const values = (decoders as readonly Decoder<unknown>[]).map((decode, i) => decode(data[i]));
    // Each value passed the decoder for its place.
    return values.includes(undefined) ? undefined : values as T;
  };
}

function fromGuard<T>(guard: (input: unknown) => input is T): Decoder<T> {
  return (input) => guard(input) ? input : undefined;
}

function nullable<T>(decode: Decoder<T>): Decoder<T | null> {
  return (input) => input === null ? null : decode(input);
}

function oneOf<const T extends string | number>(...values: readonly T[]): Decoder<T> {
  return (input) => values.find((value) => input === value);
}

function text(input: unknown): string | undefined {
  return typeof input === 'string' ? input : undefined;
}

function withinChars(input: string, max: number): boolean {
  if (input.length <= max) return true;
  return input.length <= 2 * max && Array.from(input).length <= max;
}

function cappedText(max: number): Decoder<string> {
  return (input) => typeof input === 'string' && withinChars(input, max) ? input : undefined;
}

// A text of 1 to `max` characters with no control character.
function lineText(max: number): Decoder<string> {
  const capped = cappedText(max);
  return (input) => {
    const value = capped(input);
    return value === undefined || value === '' || CONTROL.test(value) ? undefined : value;
  };
}

function integer(input: unknown): number | undefined {
  return typeof input === 'number' && Number.isSafeInteger(input) && input >= 0 ? input : undefined;
}

function positive(input: unknown): number | undefined {
  const value = integer(input);
  return value === 0 ? undefined : value;
}

function mtime(input: unknown): number | undefined {
  return typeof input === 'number' && Number.isFinite(input) ? input : undefined;
}

function flag(input: unknown): boolean | undefined {
  return typeof input === 'boolean' ? input : undefined;
}

const UTC = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,9})?Z$/;
const DATE_ONLY = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

function utc(input: unknown): string | undefined {
  if (typeof input !== 'string' || input.length > 30 || !UTC.test(input)) return undefined;
  const ms = Date.parse(input);
  if (!Number.isFinite(ms) || new Date(ms).toISOString().slice(0, 19) !== input.slice(0, 19)) return undefined;
  return input;
}

function date(input: unknown): string | undefined {
  if (typeof input === 'string' && input.length === 10 && DATE_ONLY.test(input)) {
    return utc(`${input}T00:00:00Z`) === undefined ? undefined : input;
  }
  return utc(input);
}

function pathText(input: unknown): string | undefined {
  return typeof input === 'string' && input.length !== 0 && !CONTROL.test(input) ? input : undefined;
}

function relativePath(input: unknown): string | undefined {
  const path = pathText(input);
  if (path === undefined || /^(?:[/\\]|[A-Za-z]:)/.test(path) || /(?:^|[/\\])\.\.(?:$|[/\\])/.test(path)) {
    return undefined;
  }
  return path;
}

const sessionId = fromGuard(isSessionId);
const projectId = fromGuard(isProjectId);
const hash = fromGuard(isHash);
const nullableCommit = nullable(fromGuard(isCommitSha));
const nullableText = nullable(text);
const eventKind = oneOf(...EVENT_KINDS);
const hookEvent = oneOf(...HOOK_EVENTS);
const hookSource = oneOf(...HOOK_SOURCES);

// A text check only. `readConsent` checks the path again before it reads the file.
const consentPath: Decoder<string> = input =>
  typeof input === 'string' && input.length <= 4096 && /^(?:\/|[A-Za-z]:\\)/u.test(input) && !CONTROL.test(input) ? input : undefined;
export const parseConsentPath = parseWith(consentPath);
const projectFields = { schema: oneOf(1), project_id: projectId, created_at: utc, remote: nullableText };
const managedFields = { ...projectFields, managed: (input: unknown) => input === true ? true as const : undefined };
const standAloneProject = shape<Omit<ProjectFile, 'managed' | 'consent_file'>>(projectFields);
const managedProject = shape(managedFields);
const projectWithConsent = shape({ ...managedFields, consent_file: consentPath });
const decodeProject: Decoder<ProjectFile> = input => standAloneProject(input) ?? managedProject(input) ?? projectWithConsent(input);
export const parseProject = parseWith(decodeProject);

const projectKeys = [...Object.keys(projectFields), 'managed', 'consent_file'];

/** Identify a rejected record without accepting any unknown field or schema. */
export const parseProjectRecordForm = parseWith(input => {
  const data = record(input, projectKeys, false);
  if (data === undefined) return undefined;
  const schema = positive(data.schema);
  if (schema === undefined) return undefined;
  const known = decodeProject({ ...data, schema: 1 });
  return known === undefined ? undefined : { schema, projectId: known.project_id };
});

const backfill: Decoder<BackfillProgress> = dictionary(isFileComponent, shape({
  after: nullable(shape({ mtime_ms: mtime, session_id: sessionId })),
  complete: flag,
}));

export const parseState = parseWith(shape<ArchiveState>({
  published: integer, index_gen: integer, gen_record: integer, gen_feedback: integer,
  strings_redaction_floor: integer, hmac_key: hash, last_expiry_at: nullable(utc), backfill,
  overflow: nullable(shape({ after_session_id: nullable(sessionId), catchup_complete: flag, backfill })),
}));

const header = shape<SessionHeader>({
  v: oneOf(1), type: oneOf('session'), session_id: sessionId, project_id: projectId,
  cwd_rel: relativePath, git_branch: nullableText, head_start: nullableCommit, head_end: nullableCommit,
  started_at: utc, ended_at: nullable(utc), last_event_at: utc, title: cappedText(120),
  event_count: integer, capture_seq: integer, cc_version: nullableText,
  redaction: shape({ rules: text, version: integer }), redaction_floor: integer,
  status: oneOf('open', 'ended'), forked_from: nullable(sessionId),
});

export const parseHeader = parseWith<SessionHeader>(input => {
  const value = header(input);
  if (value?.capture_seq === 0 && value.event_count !== 0) return undefined;
  return value;
});

const event = shape<ArchiveEvent>({
  seq: positive, ts: utc, kind: eventKind, agent: fromGuard(isEventAgent), tool: nullableText,
  tool_use_id: nullableText, head: nullableCommit, text, truncated: flag, redactions: integer,
  source_uid: fromGuard(isSourceUid),
});

export const parseEvent = parseWith<ArchiveEvent>((input) => {
  const value = event(input);
  if (value === undefined) return undefined;
  const { kind, text: body } = value;
  const max = kind === 'user' || kind === 'assistant' || kind === 'summary' ? 8_000 : 2_000;
  return withinChars(body, max) ? value : undefined;
});

const sourceFile = shape<SourceFileOffset>({
  offset: integer, size: integer, mtime_ms: mtime, fingerprint: nullable(hash), head_fingerprint: hash,
  tail_fingerprint: hash, last_seq: integer, open_tool_pairs: dictionary((key) => key.length > 0, flag),
});

export const parseSrc = parseWith(shape<SourceOffsets>({
  files: dictionary((key) => key === 'main' || subagentFileId(key) !== undefined, (input) => {
    const file = sourceFile(input);
    return file !== undefined && file.offset <= file.size ? file : undefined;
  }),
  unknown_entries: integer, oversize_entries: integer,
}));

export const parseTombstone = parseWith(shape<Tombstone>({
  n: positive, session_id: sessionId, deleted_at: utc, reason: oneOf('forget', 'retention'),
}));

const feedbackFields = {
  kind: oneOf(...FEEDBACK_KINDS), item_id: fromGuard(isItemId), session_id: nullable(sessionId),
  citation: nullable(fromGuard(isCitation)), note: cappedText(500),
};

export const parseFeedbackInput = parseWith(shape<FeedbackInput>(feedbackFields));

export const parseFeedbackEvent = parseWith(shape<FeedbackEvent>({
  ...feedbackFields,
  id: (input) => {
    const id = parseFeedbackId(input);
    return id.ok ? id.value : undefined;
  },
  ts: utc,
}));

export const parseConfig = parseWith<ArchiveConfig>((input) => {
  const data = record(input, ['retention_days']);
  if (data === undefined) return undefined;
  if (!Object.hasOwn(data, 'retention_days')) return {};
  const days = integer(data.retention_days);
  return days === undefined ? undefined : { retention_days: days };
});

// Old settings can have wrong types. Copy JSON data without calling user code.
function jsonData(input: unknown, budget: { left: number }, depth: number): unknown {
  if (budget.left <= 0 || depth > 64) return undefined;
  budget.left -= 1;
  if (input === null || typeof input === 'boolean' || typeof input === 'string' ||
    (typeof input === 'number' && Number.isFinite(input))) return input;
  if (Array.isArray(input)) {
    const length = integer(Object.getOwnPropertyDescriptor(input, 'length')?.value);
    if (length === undefined || length > budget.left) return undefined;
    const values: unknown[] = [];
    for (let i = 0; i < length; i++) {
      const value = jsonData(Object.getOwnPropertyDescriptor(input, i)?.value, budget, depth + 1);
      if (value === undefined) return undefined;
      values.push(value);
    }
    return values;
  }
  const data = record(input);
  if (data === undefined) return undefined;
  const entries = [];
  for (const key of Object.keys(data)) {
    const value = jsonData(data[key], budget, depth + 1);
    if (value === undefined) return undefined;
    entries.push([key, value] as const);
  }
  return Object.fromEntries(entries);
}

const MAX_HOOK_COMMAND_CHARS = 4096;

const installHooks = list(shape<InstallHook>({ event: hookEvent, command: lineText(MAX_HOOK_COMMAND_CHARS) }), INSTALL_HOOKS_MAX);

export const parseInstall = parseWith<InstallState>((input) => {
  const fields = ['autoMemoryEnabled', 'autoDreamEnabled'] as const;
  const data = record(input, [...fields, 'hooks', 'nativeMemoryUntouched']);
  if (data === undefined) return undefined;
  const snapshot: Partial<Record<(typeof fields)[number], unknown>> & {
    hooks?: readonly InstallHook[]; nativeMemoryUntouched?: true;
  } = {};
  if (Object.hasOwn(data, 'nativeMemoryUntouched')) {
    if (data['nativeMemoryUntouched'] !== true || fields.some(key => Object.hasOwn(data, key))) return undefined;
    snapshot.nativeMemoryUntouched = true;
  }
  const budget = { left: 65_536 };
  for (const key of fields) {
    if (!Object.hasOwn(data, key)) continue;
    const value = jsonData(data[key], budget, 0);
    if (value === undefined) return undefined;
    snapshot[key] = value;
  }
  if (Object.hasOwn(data, 'hooks')) {
    const hooks = installHooks(data['hooks']);
    if (hooks === undefined) return undefined;
    snapshot.hooks = hooks;
  }
  return snapshot;
});

export const parseQueueItem = parseWith(shape<QueueItem>({
  v: oneOf(1), event: hookEvent, session_id: sessionId, agent_id: nullable(fromGuard(isAgentId)),
  checkout: fromGuard(isCheckout), at: utc,
}));

export const parseWorkerPid = parseWith(shape<WorkerPid>({ pid: positive, started_at: utc }));

export const parseHookPayload = parseWith<HookPayload>((input) => {
  const data = record(input, ['hook_event_name', 'session_id', 'agent_id', 'cwd', 'transcript_path', 'source'], false);
  if (data === undefined) return undefined;
  const eventName = hookEvent(data.hook_event_name);
  const session = sessionId(data.session_id);
  const agent = data.agent_id ?? null;
  const cwd = pathText(data.cwd);
  const transcript = pathText(data.transcript_path);
  // Only a session start has a source. A value that is not one of the four is left out and never refuses the payload.
  const source = eventName === 'SessionStart' ? hookSource(data.source) : undefined;
  if (eventName === undefined || session === undefined || (agent !== null && !isAgentId(agent)) ||
    (eventName === 'SubagentStop' && agent === null) || (Object.hasOwn(data, 'cwd') && cwd === undefined) ||
    (Object.hasOwn(data, 'transcript_path') && transcript === undefined)) return undefined;
  return {
    hook_event_name: eventName, session_id: session, agent_id: agent,
    ...(cwd === undefined ? {} : { cwd }),
    ...(transcript === undefined ? {} : { transcript_path: transcript }),
    ...(source === undefined ? {} : { source }),
  };
});

const eventKinds: Decoder<readonly EventKind[]> = list(eventKind, EVENT_KINDS.length);

const agentName = fromGuard(isAgentName);
const seqPair: Decoder<ReplacedPair> = tuple<[number, number]>(positive, positive);
const seqRange: Decoder<SeqRange> = (input) => {
  const pair = seqPair(input);
  return pair !== undefined && pair[0] <= pair[1] ? pair : undefined;
};
const pieces: Decoder<number> = (input) => {
  const count = positive(input);
  return count !== undefined && count <= PROMPT_PIECES_MAX ? count : undefined;
};
const promptEntry: Decoder<PromptEntry> = tuple<[number, number, PromptEntry[2]]>(positive, pieces, oneOf(...PROMPT_MARKS));
const versionText = nullable(lineText(40));

// A reader ignores a field that it does not know, at each depth.
export const parseSideFile = parseWith(shape<SideFile>({
  v: oneOf(1), agent: agentName, way: oneOf(...AGENT_WAYS), native_id: fromGuard(isStoredNativeId),
  product_version: versionText, reader: versionText, tools: versionText, copy_of: nullable(sessionId),
  parent: nullable(sessionId),
  imported: list(seqRange, SIDE_LIST_MAX.imported),
  prompts: list(promptEntry, SIDE_LIST_MAX.prompts),
  estimated: list(seqRange, SIDE_LIST_MAX.estimated),
  replaced: list(seqPair, SIDE_LIST_MAX.replaced),
  undone: list(seqRange, SIDE_LIST_MAX.undone),
  unknown: list(shape<UnknownRows>({
    type: fromGuard(isRowTypeName), count: positive, first: integer, bytes: integer,
  }, false), SIDE_LIST_MAX.unknown),
  dropped: shape<DroppedCounts>({
    pictures: integer, encoded: integer, reasoning: integer, results_without_call: integer,
  }, false),
  notes: oneOf('yes', 'skip'),
}, false));

export const parseDecisionFile = parseWith(shape<DecisionFile>({
  v: oneOf(1),
  agents: dictionary(isAgentName, shape<AgentDecision>({ since: utc, scope: oneOf('from-update', 'all') }), DECISION_LIST_MAX),
  off: list(agentName, DECISION_LIST_MAX),
}));

const DOT_PART = /(?:^|\/)\.\.?(?:\/|$)/;
// The form of a real path: absolute, with no `.` or `..` part.
const realPath: Decoder<string> = (input) => {
  const path = consentPath(input);
  return path === undefined || DOT_PART.test(path) ? undefined : path;
};
const entryText: Decoder<string> = (input) => {
  const value = cappedText(65_536)(input);
  return value === '' ? undefined : value;
};

export const parseMachineFile = parseWith(shape<MachineFile>({
  v: oneOf(1),
  projects: list(shape<MachineProject>({ id: projectId, root: realPath, store: realPath }), MACHINE_LIST_MAX.projects),
  entries: list(shape<MachineEntry>({
    agent: agentName, kind: oneOf('mcp', 'hook'), way: oneOf('command', 'insert', 'file'), file: realPath, text: entryText,
    backup: nullable(realPath),
  }), MACHINE_LIST_MAX.entries),
}));

const heldDigests = shape<Extract<HeldLine, { session_id: unknown }>>({
  v: oneOf(1), session_id: sessionId, digests: list(hash, HELD_DIGESTS_MAX),
});
const letIn = shape<Extract<HeldLine, { let_in: unknown }>>({ v: oneOf(1), let_in: sessionId });
export const parseHeldLine = parseWith<HeldLine>((input) => heldDigests(input) ?? letIn(input));

function limitOf(data: Data, fallback: number, max: number): Result<number> {
  if (!Object.hasOwn(data, 'limit')) return ok(fallback);
  const value = positive(data.limit);
  if (value === undefined) return err('BAD_INPUT');
  return value > max ? err('LIMIT_TOO_LARGE') : ok(value);
}

const PAGE_SIZE = 100;
const PAGE_MAX = 1_000;

/** The `forNotes` option of a session list: false when absent, undefined when it is no boolean. */
function forNotesOf(data: Data): boolean | undefined {
  return Object.hasOwn(data, 'forNotes') ? flag(data.forNotes) : false;
}

/** Only a session list takes `forNotes`, so its caller says so. Every other list refuses the field. */
export function parseCursorOptions(input: unknown, takesForNotes = false): Result<CursorOptions> {
  return guarded(() => {
    const data = record(input, takesForNotes ? ['afterCursor', 'limit', 'forNotes'] : ['afterCursor', 'limit']);
    if (data === undefined) return err('BAD_INPUT');
    const afterCursor = Object.hasOwn(data, 'afterCursor') ? integer(data.afterCursor) : 0;
    const forNotes = forNotesOf(data);
    if (afterCursor === undefined || forNotes === undefined) return err('BAD_INPUT');
    const limit = limitOf(data, PAGE_SIZE, PAGE_MAX);
    return limit.ok ? ok({ afterCursor, limit: limit.value, ...(forNotes ? { forNotes } : {}) }) : limit;
  });
}

export function parseRecentSessionOptions(input: unknown): Result<RecentSessionOptions> {
  return guarded(() => {
    const data = record(input, ['limit', 'forNotes']);
    if (data === undefined) return err('BAD_INPUT');
    const forNotes = forNotesOf(data);
    if (forNotes === undefined) return err('BAD_INPUT');
    const limit = limitOf(data, 10, 50);
    return limit.ok ? ok({ limit: limit.value, ...(forNotes ? { forNotes } : {}) }) : limit;
  });
}

/** A list of at most 1,000 session ids. A repeated id is no error. */
export function parseSessionIds(input: unknown): Result<readonly SessionId[]> {
  return guarded(() => {
    if (Array.isArray(input) && input.length > PAGE_MAX) return err('LIMIT_TOO_LARGE');
    const ids = list(sessionId, PAGE_MAX)(input);
    return ids === undefined ? err('BAD_INPUT') : ok(ids);
  });
}

export function parseReadEventsOptions(input: unknown): Result<ReadEventsOptions> {
  return guarded(() => {
    const data = record(input, ['afterSeq', 'limit', 'kinds']);
    if (data === undefined) return err('BAD_INPUT');
    const afterSeq = Object.hasOwn(data, 'afterSeq') ? integer(data.afterSeq) : 0;
    const kinds = eventKinds(data.kinds);
    if (afterSeq === undefined || (Object.hasOwn(data, 'kinds') && kinds === undefined)) return err('BAD_INPUT');
    const limit = limitOf(data, PAGE_SIZE, PAGE_MAX);
    return limit.ok ? ok({ afterSeq, limit: limit.value, ...(kinds === undefined ? {} : { kinds }) }) : limit;
  });
}

export function parseSearchParams(input: unknown): Result<SearchParams> {
  return guarded(() => {
    const data = record(input, ['query', 'limit', 'since', 'until', 'kinds']);
    if (data === undefined || typeof data.query !== 'string') return err('BAD_INPUT');
    const query = data.query;
    if (!withinChars(query, 512)) return err('INPUT_TOO_LARGE');
    if (query.trim() === '' || CONTROL.test(query)) return err('BAD_INPUT');
    if (query.trim().split(/\s+/u).length > 16) return err('INPUT_TOO_LARGE');
    const limit = limitOf(data, 5, 8);
    if (!limit.ok) return limit;
    const since = date(data.since);
    const until = date(data.until);
    const kinds = eventKinds(data.kinds);
    if ((Object.hasOwn(data, 'since') && since === undefined) || (Object.hasOwn(data, 'until') && until === undefined) ||
      (Object.hasOwn(data, 'kinds') && kinds === undefined)) return err('BAD_INPUT');
    return ok({
      query, limit: limit.value,
      ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }),
      ...(kinds === undefined ? {} : { kinds }),
    });
  });
}

export function parseShowParams(input: unknown): Result<ShowParams> {
  return guarded(() => {
    const data = record(input, ['citation', 'context']);
    if (data === undefined || !isRecallCitation(data.citation)) return err('BAD_INPUT');
    const { citation } = data;
    if (!Object.hasOwn(data, 'context')) return ok({ citation });
    const context = integer(data.context);
    if (context === undefined) return err('BAD_INPUT');
    return context > 20 ? err('LIMIT_TOO_LARGE') : ok({ citation, context });
  });
}
