import { createHash } from 'node:crypto';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile, SourceOffsets } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linearRunner, storedFiles, writtenSince } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { DEEP, withDeep } from '../../../tests/helpers/deep-value.js';
import { batchesOf } from '../../../tests/helpers/form-batches.js';
import { eventsFileText, storedEvents } from '../../../tests/helpers/session-capture.js';
import { KEPT_NOTHING, SPLIT_CASES, splitSteps, storeInSlices } from '../../../tests/helpers/split-call.js';
import type { SplitStep } from '../../../tests/helpers/split-call.js';
import { sourceFolder } from '../../../tests/helpers/transcript.js';
import type { FormRow, FormSource } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { ingestSession } from '../src/agents/ingest.js';
import type { IngestResult } from '../src/agents/ingest.js';
import { piSource, readPiSession } from '../src/agents/pi.js';
import type { PiOptions } from '../src/agents/pi.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { checkActiveProject } from '../src/project.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readSource } from '../src/store/sources.js';
import { readState, writeState } from '../src/store/state.js';

const PI = unwrap(parseAgentKey('pi'));
const SESSION = '01a2c724-fff5-76a5-818f-435de9b375b6';
const FORK = '01a2c725-0137-76a5-818f-436214772dc8';
const AT = '2026-12-30T09:00:00.000Z';
const LATER = '2026-12-30T09:10:00.000Z';
const FORKED_AT = '2026-12-30T09:05:00.000Z';
const nameOf = (id: string): string => `2026-12-30T09-00-00-000Z_${id}.jsonl`;
/** A picture of one point. */
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
/** An invented value that no redaction rule masks, so only the rule for secret files keeps it out. */
const VALUE = '4821-0093';

type Raw = Record<string, unknown>;

let p: ProjectRef;
let folder: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
  folder = sourceFolder();
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(folder, { recursive: true });
});

const header = (over: Raw = {}): Raw => ({ type: 'session', version: 3, id: SESSION, timestamp: AT, cwd: p.root, ...over });
const entry = (id: string, parentId: string | null, type: string, more: Raw = {}, at = AT): Raw =>
  ({ type, id, parentId, timestamp: at, ...more });
const message = (id: string, parentId: string | null, value: Raw, at = AT): Raw =>
  entry(id, parentId, 'message', { message: value }, at);
const say = (text: string): Raw => ({ type: 'text', text });
const toolCall = (id: string, name: string, args: Raw): Raw => ({ type: 'toolCall', id, name, arguments: args });
const user = (id: string, parentId: string | null, text: string, at = AT): Raw =>
  message(id, parentId, { role: 'user', content: [say(text)] }, at);
const assistant = (id: string, parentId: string | null, content: readonly Raw[], at = AT): Raw =>
  message(id, parentId, { role: 'assistant', content }, at);
const answer = (id: string, parentId: string | null, text: string, at = AT): Raw => assistant(id, parentId, [say(text)], at);
const result = (id: string, parentId: string, callId: string, content: readonly Raw[]): Raw =>
  message(id, parentId, { role: 'toolResult', toolCallId: callId, toolName: 'read', content, isError: false });

/** One invented session with each kind of row. */
function conversation(): Raw[] {
  return [
    header(),
    entry('e01', null, 'model_change', { provider: 'fake', modelId: 'invented' }),
    entry('e02', 'e01', 'thinking_level_change', { thinkingLevel: 'off' }),
    message('e03', 'e02', { role: 'system', content: '', sections: { preamble: 'Invented system rule.' } }),
    message('e04', 'e03', {
      role: 'user', content: [say('Invented first part. '), say('Invented second part.'), { type: 'image', data: PNG }],
    }),
    assistant('e05', 'e04', [
      { type: 'thinking', thinking: 'Invented thought.' }, say('Invented answer one.'),
      toolCall('call_ls', 'bash', { command: 'ls src' }), say('Invented answer two.'),
    ]),
    result('e06', 'e05', 'call_ls', [say('index.ts\n'), { type: 'image', data: PNG }]),
    entry('e07', 'e06', 'custom', { customType: 'invented-state', data: { count: 1 } }),
    entry('e08', 'e07', 'custom_message', { customType: 'invented-note', content: 'Invented injected note.', display: true }),
    entry('e09', 'e08', 'label', { targetId: 'e04', label: 'invented' }),
    entry('e10', 'e09', 'session_info', { name: 'Invented name' }),
    entry('e11', 'e10', 'usage', { kind: 'cache_warm' }),
    entry('e12', 'e11', 'context_edit', { targetId: 'e04', replacement: null }),
    entry('e13', 'e12', 'compaction', { summary: 'Invented compaction summary.', firstKeptEntryId: 'e06' }),
    entry('e14', 'e13', 'branch_summary', { summary: 'Invented branch summary.', fromId: 'e12' }),
    message('e15', 'e14', { role: 'bashExecution', command: 'ls docs', output: 'guide.md\n', exitCode: 0 }),
  ];
}

const text = (rows: readonly Raw[]): string => rows.map(value => `${JSON.stringify(value)}\n`).join('');

function write(rows: readonly Raw[] | string, name = nameOf(SESSION)): string {
  const path = join(folder, name);
  writeFileSync(path, typeof rows === 'string' ? rows : text(rows));
  return path;
}

const key = (): Buffer => Buffer.from(unwrap(readState(p)).hmac_key, 'hex');
const source = (file: string, over: Partial<PiOptions> = {}): FormSource => unwrap(piSource({ file, key: key(), ...over }));

async function ingest(file: string, over: Partial<PiOptions> = {}): Promise<IngestResult> {
  return unwrap(await ingestSession(p, source(file, over), { runner: linearRunner }));
}

/** All rows of one read. */
function read(from: FormSource, offsets?: SourceOffsets) {
  const opened = unwrap(from.open(offsets));
  const rows: FormRow[] = [];
  let chunks = 0;
  for (; chunks < 1_000; chunks += 1) {
    const chunk = unwrap(opened.next());
    rows.push(...chunk.rows);
    if (chunk.done) break;
  }
  return { rows, chunks: chunks + 1, fromStart: opened.fromStart };
}

const rowsOf = (rows: readonly Raw[] | string): FormRow[] => read(source(write(rows))).rows;

/** The type, the native id and the text of each row, as far as a row has them. */
const told = (rows: readonly FormRow[]): string[] => rows.map(value => [
  value.type, value.nativeId ?? '',
  'text' in value ? value.text : value.type === 'dropped' ? value.what : value.type === 'unknown' ? value.name : '',
].join('|'));

const idOf = (native = SESSION): SessionId => unwrap(sessionIdFor('reader', PI, native));
const events = (native = SESSION): readonly ArchiveEvent[] => storedEvents(p, idOf(native));
const texts = (native = SESSION): string[] => events(native).map(value => value.text);
/** The texts of all stored events: `events` gives at most 1,000 of them. */
const allTexts = (): string[] => eventsFileText(p, idOf()).split('\n').slice(0, -1)
  .map(line => (JSON.parse(line) as ArchiveEvent).text);
const paths = (native = SESSION) => unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))));
const offsets = (): SourceOffsets => unwrap(readSource(p, paths())) as SourceOffsets;

function side(native = SESSION): SideFile {
  const record = unwrap(readSideFile(p, paths(native)));
  if (record.state !== 'known') throw new Error(`side file is ${record.state}`);
  return record.side;
}

/** The texts of the events that are marked as undone. */
const undone = (): string[] => events()
  .filter(event => side().undone.some(([from, to]) => event.seq >= from && event.seq <= to))
  .map(event => event.text);

const stored = (needle: string): boolean => readdirSync(p.root, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile() && item.name !== '.env')
  .some(item => readFileSync(join(item.parentPath, item.name)).includes(needle));

describe('the rows of a session file', () => {
  it('gives each invented text one time, with an id from the entry id', () => {
    expect(told(rowsOf(conversation()))).toEqual([
      'prompt|e04|Invented first part. Invented second part.', 'dropped|e04|picture',
      'dropped|e05|reasoning', 'answer|e05|Invented answer one.', 'tool_call|e05:2|', 'answer|e05|Invented answer two.',
      'tool_result|e06|index.ts\n', 'dropped|e06|picture',
      'note|e08|Invented injected note.', 'summary|e13|Invented compaction summary.',
      'summary|e14|Invented branch summary.', 'tool_call|e15|', 'tool_result|e15|guide.md\n',
    ]);
  });

  it('gives a call its arguments with the use that the table reads, also for a command of the person', () => {
    const calls = rowsOf(conversation()).filter(row => row.type === 'tool_call');

    expect(calls.map(row => row.type === 'tool_call' && [row.callId, row.tool, row.input, row.use.commands])).toEqual([
      ['call_ls', 'bash', { command: 'ls src' }, ['ls src']], ['e15', 'bash', { command: 'ls docs' }, ['ls docs']],
    ]);
  });

  it('numbers the text parts of one answer, so that two equal parts stay two events', async () => {
    await ingest(write([header(), user('a1', null, 'Invented.'), assistant('a2', 'a1', [say('yes'), say('yes')])]));

    expect(texts()).toEqual(['Invented.', 'yes', 'yes']);
  });

  it('gives an unknown row with the name of its type, never with its content', () => {
    const rows = rowsOf([
      header(), entry('a1', null, 'invented_type', { secret: 'Invented content.' }),
      message('a2', 'a1', { role: 'invented_role', content: 'Invented content.' }),
      assistant('a3', 'a2', [{ type: 'invented_block', data: 'Invented content.' }]),
    ]);

    expect(told(rows)).toEqual(['unknown||invented_type', 'unknown||message.invented_role', 'unknown||assistant.invented_block']);
    expect(JSON.stringify(rows)).not.toContain('Invented content.');
  });

  it('counts a line that is no JSON, an entry with no id and a message with another form as damaged, and goes on', () => {
    const lines = [
      JSON.stringify(header()), 'Invented text that is no JSON', JSON.stringify({ type: 'message', parentId: null }),
      '', JSON.stringify(message('a1', null, { role: 'user', content: 7 })), JSON.stringify(user('a2', 'a1', 'Invented.')),
    ];

    expect(told(rowsOf(`${lines.join('\n')}\n`))).toEqual([
      'unknown||damaged', 'unknown||damaged', 'unknown||damaged', 'prompt|a2|Invented.',
    ]);
  });

  it('leaves a line that is cut for a later read', async () => {
    const whole = text([header(), user('a1', null, 'Invented one.')]);
    const next = JSON.stringify(answer('a2', 'a1', 'Invented two.'));
    const path = write(`${whole}${next.slice(0, 20)}`);
    await ingest(path);
    expect(texts()).toEqual(['Invented one.']);

    appendFileSync(path, `${next.slice(20)}\n`);
    expect(await ingest(path)).toMatchObject({ added: 1, fromStart: false });
    expect(texts()).toEqual(['Invented one.', 'Invented two.']);
  });

  it('reads a rewritten file from its start and adds no stored row again', async () => {
    const path = write([header(), user('a1', null, 'Invented one.')]);
    await ingest(path);
    write([header({ cwd: p.root, invented: true }), user('a1', null, 'Invented one.'), answer('a2', 'a1', 'Invented two.')]);

    expect(await ingest(path)).toMatchObject({ added: 1, fromStart: true });
    expect(texts()).toEqual(['Invented one.', 'Invented two.']);
  });

  it('gives the same rows in chunks as in one read', () => {
    const rows = [...tree(), user('d1', 'b2', 'Invented return prompt.')];
    const path = write(rows);
    const chunked = read(source(path, { maxBytes: 1 }));

    expect(chunked.chunks).toBeGreaterThan(5);
    expect(chunked.rows).toEqual(read(source(path)).rows);
  });
});

describe('the session of a file', () => {
  it('takes its id, folder and start from the header, and has no parent and no original', () => {
    expect(source(write(conversation())).session).toEqual({
      agent: 'pi', way: 'reader', nativeId: SESSION, folder: p.root, startedAt: { at: AT, exact: true },
      productVersion: null, gitBranch: null, copyOf: null, parent: null,
    });
  });

  it.each([
    ['an empty file', ''],
    ['a file with no header', `${JSON.stringify({ type: 'message', id: 'a1', parentId: null })}\n`],
    ['a header that is cut', '{"type":"session","version":3'],
    ['a header of the first format, whose entries have no ids', '{"type":"session","id":"x","cwd":"/w","timestamp":"t"}\n'],
    ['a header with no folder', '{"type":"session","version":3,"id":"x","timestamp":"t"}\n'],
    ['a line that is no JSON', 'Invented text\n'],
  ])('is an error for %s, and never a throw', (_name, content) => {
    const path = write(content);

    expect(readPiSession(path, key()).ok).toBe(false);
    expect(piSource({ file: path, key: key() }).ok).toBe(false);
  });

  it('gives an error for a source that is gone when it is opened', () => {
    const path = write(conversation());
    const made = source(path);
    rmSync(path);

    expect(made.open(undefined).ok).toBe(false);
  });

  it('judges a call by the folder of the session', async () => {
    const path = write([
      header({ cwd: join(p.root, '.docker') }), assistant('a1', null, [toolCall('c1', 'read', { path: 'config.json' })]),
      result('a2', 'a1', 'c1', [say(`{"auth":"${VALUE}"}`)]),
    ]);

    await ingest(path);

    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });
});

describe('the mark of a prompt', () => {
  it('is later, also for a headless run, and no for a skill block', async () => {
    await ingest(write([
      header(), user('a1', null, 'Invented typed text.'),
      user('a2', 'a1', '<skill name="invented" location="/skills/invented/SKILL.md">\nInvented body.\n</skill>\n\nGo.'),
      user('a3', 'a2', '<skills are fine to talk about>'),
    ]));

    expect(side().prompts.map(([, , mark]) => mark)).toEqual(['later', 'no', 'later']);
    expect(events().map(value => value.kind)).toEqual(['system', 'system', 'system']);
  });
});

/** A branch `b`, then a branch `c` from the answer before it. */
function tree(): Raw[] {
  return [
    header(), user('a1', null, 'Invented root prompt.'), answer('a2', 'a1', 'Invented root answer.'),
    user('b1', 'a2', 'Invented old prompt.'), answer('b2', 'b1', 'Invented old answer.'),
    user('c1', 'a2', 'Invented new prompt.'), answer('c2', 'c1', 'Invented new answer.'),
  ];
}

const OLD = ['Invented old prompt.', 'Invented old answer.'];
const NEW = ['Invented new prompt.', 'Invented new answer.'];

describe('a session with branches', () => {
  it('gives each row one time in file order, with the rows off the present branch as undone', async () => {
    const path = write(tree());

    expect(read(source(path)).rows.map(row => row.type === 'undone' ? ['undone', row.from] : row.nativeId))
      .toEqual(['a1', 'a2', 'b1', 'b2', ['undone', { row: 2 }], 'c1', 'c2']);
    await ingest(path);
    expect(texts()).toEqual(['Invented root prompt.', 'Invented root answer.', ...OLD, ...NEW]);
    expect(undone()).toEqual(OLD);
  });

  it('leaves the lines that are added during a read from the start to the next read', async () => {
    const path = write(tree().slice(0, 5));
    const made = source(path);
    const growing: FormSource = {
      ...made,
      open: from => {
        const opened = made.open(from);
        appendFileSync(path, text(tree().slice(5)));
        return opened;
      },
    };

    unwrap(await ingestSession(p, growing, { runner: linearRunner }));
    expect(texts()).toHaveLength(4);
    await ingest(path);

    expect([texts().length, undone()]).toEqual([6, OLD]);
  });

  it('asks for a read from the start for a row whose parent is not the row before it, and not else', async () => {
    const path = write(tree().slice(0, 4));
    await ingest(path);

    appendFileSync(path, text([tree()[4] as Raw]));
    const linear = read(source(path), offsets());
    expect([linear.fromStart, told(linear.rows)]).toEqual([false, ['answer|b2|Invented old answer.']]);
    expect(await ingest(path)).toMatchObject({ added: 1, fromStart: false });

    appendFileSync(path, text(tree().slice(5)));
    expect(await ingest(path)).toMatchObject({ added: 2, fromStart: true });
    expect(undone()).toEqual(OLD);
  });

  it('asks for a read from the start for a new root, also over two chunks', async () => {
    const path = write(tree().slice(0, 3));
    await ingest(path);
    appendFileSync(path, text([user('b1', 'a2', 'Invented next prompt.'), user('z1', null, 'Invented other root.')]));

    expect(await ingest(path, { maxBytes: 1 })).toMatchObject({ added: 2, fromStart: true });
    expect(undone()).toEqual(['Invented root prompt.', 'Invented root answer.', 'Invented next prompt.']);
  });

  it('takes the marks away when the old branch comes back, and adds no event for a stored row', async () => {
    const path = write(tree().slice(0, 5));
    expect(await ingest(path)).toMatchObject({ added: 4 });
    expect(undone()).toEqual([]);

    appendFileSync(path, text(tree().slice(5)));
    expect(await ingest(path)).toMatchObject({ added: 2 });
    expect(undone()).toEqual(OLD);

    appendFileSync(path, text([user('d1', 'b2', 'Invented return prompt.')]));
    expect(await ingest(path)).toMatchObject({ added: 1, fromStart: true });
    expect(undone()).toEqual(NEW);
    expect(texts()).toHaveLength(7);
  });

  it('keeps the rows before a line that is too long for the reader on the present branch', async () => {
    const long = user('a2', 'a1', 'x'.repeat(8 * 1024 * 1024));
    const path = write([header(), user('a1', null, 'Invented one.'), long, user('a3', 'a2', 'Invented three.')]);

    await ingest(path);

    expect(texts()).toEqual(['Invented one.', 'Invented three.']);
    expect(undone()).toEqual([]);
  });
});

describe('a read in slices', () => {
  /** Two branches that are left, each over several chunks, and a line that is too long. */
  const branched = (): Raw[] => [
    ...tree().slice(0, 6), user('x1', 'c1', 'x'.repeat(8 * 1024 * 1024)), answer('c2', 'x1', 'Invented new answer.'),
    user('d1', 'c2', 'Invented left prompt.'), answer('d2', 'd1', 'Invented left answer.'),
    user('e1', 'c2', 'Invented last prompt.'), answer('e2', 'e1', 'Invented last answer.'),
  ];
  const LEFT = [...OLD, 'Invented left prompt.', 'Invented left answer.'];

  it('gives the same batches of rows and places for each slice size', () => {
    const path = write(branched());
    const sliced = (sliceBytes: number) => batchesOf(unwrap(source(path, { maxBytes: 500, sliceBytes }).open(undefined)));
    const whole = sliced(500);

    for (const slice of [1, 150, 333]) {
      expect(JSON.stringify(sliced(slice).batches) === JSON.stringify(whole.batches), `slice of ${slice}`).toBe(true);
    }
    expect(sliced(1).chunks).toBeGreaterThan(whole.chunks);
    expect([whole.batches.length > 2, whole.batches.reduce((sum, batch) => sum + batch.oversize, 0)]).toEqual([true, 1]);
  });

  it('writes no file when a stored session is read again from its start with one line in each chunk', async () => {
    const path = write(branched());
    await ingest(path);
    const before = storedFiles(p, idOf());
    const made = source(path, { sliceBytes: 1 });

    const again = unwrap(await ingestSession(p, { ...made, open: () => made.open(undefined) }, { runner: linearRunner }));

    expect([again.fromStart, again.added, writtenSince(p, idOf(), before)]).toEqual([true, 0, []]);
    expect(undone()).toEqual(LEFT);
  });

  it('gives a normal read in one chunk, so a new branch is seen before the first write', async () => {
    const path = write(tree().slice(0, 4));
    await ingest(path);
    appendFileSync(path, text(tree().slice(4)));

    const chunk = unwrap(unwrap(source(path, { sliceBytes: 1 }).open(offsets())).next());

    expect([chunk.done, chunk.batchGoesOn, chunk.rows.map(row => row.type)])
      .toEqual([true, undefined, ['answer', 'undone', 'prompt', 'answer']]);
  });

  it('gets the missing rows after a stop between two chunks, and stores no row two times', async () => {
    // A chain of prompts. The entry 1,150 goes on from the entry 1,094, so the entries between them are left.
    const rows = [header(), ...Array.from({ length: 1_200 }, (_, n) =>
      user(`e${n}`, n === 0 ? null : `e${n === 1_150 ? 1_094 : n - 1}`, `Invented prompt ${n}.`))];
    const path = write(rows);
    const prompts = Array.from({ length: 1_200 }, (_, n) => `Invented prompt ${n}.`);
    // The first chunk ends after 1,100 entries: it has more rows than one write takes.
    const made = source(path, { sliceBytes: Buffer.byteLength(text(rows.slice(0, 1_101))) });
    let part = 0;
    const stopped = await ingestSession(p, {
      ...made,
      open: from => {
        const opened = made.open(from);
        if (!opened.ok) return opened;
        return ok({ ...opened.value, next: () => ((part += 1) === 2 ? err('IO_ERROR') : opened.value.next()) });
      },
    }, { runner: linearRunner });
    expect(stopped).toEqual(err('IO_ERROR'));
    const before = allTexts().length;
    expect(before > 0 && before < 1_100, 'only rows of the first chunk are stored').toBe(true);

    expect((await ingest(path, { sliceBytes: 1_000 })).added).toBe(1_200 - before);

    expect(allTexts().join() === prompts.join(), 'each row one time, in order').toBe(true);
    expect(side().undone).toEqual([[1_096, 1_150]]);
    expect(offsets().files['main']).toMatchObject({ offset: Buffer.byteLength(text(rows)), last_seq: 1_200 });
    expect((await ingest(path)).added).toBe(0);
  });
});

describe('a fork', () => {
  const original = (): Raw[] => [header(), user('a1', null, 'Invented root prompt.'), answer('a2', 'a1', 'Invented root answer.')];
  const fork = (parentSession: unknown): Raw[] => [
    header({ id: FORK, timestamp: FORKED_AT, parentSession }),
    user('a1', null, 'Invented root prompt.'), answer('a2', 'a1', 'Invented root answer.'),
    user('f1', 'a2', 'Invented fork prompt.', LATER),
  ];
  const parent = (): string => join(folder, 'not-there', nameOf(SESSION));

  it('names its original by the id in the name of the parent file, and stores no copied row again', async () => {
    await ingest(write(original()));
    const path = write(fork(parent()), nameOf(FORK));

    expect(source(path).session.copyOf).toEqual({ agent: 'pi', nativeId: SESSION });
    await ingest(path);
    expect(texts(FORK)).toEqual(['Invented fork prompt.']);
  });

  it('keeps its copied rows, marked as imported, when the original is not stored', async () => {
    await ingest(write(fork(parent()), nameOf(FORK)));

    expect(texts(FORK)).toEqual(['Invented root prompt.', 'Invented root answer.', 'Invented fork prompt.']);
    expect(side(FORK).imported).toEqual([[1, 2]]);
  });

  it.each([
    ['a file of another name', () => join(folder, 'notes.jsonl')],
    ['a folder', () => folder],
    ['no text', () => 7],
    ['itself', () => join(folder, nameOf(FORK))],
  ])('names no original for %s, and keeps all its rows', async (_name, parentSession) => {
    await ingest(write(original()));
    const path = write(fork(parentSession()), nameOf(FORK));

    expect(source(path).session.copyOf).toBeNull();
    await ingest(path);
    expect(texts(FORK)).toHaveLength(3);
  });

  it('never opens the parent file: a parent with another header changes nothing', () => {
    const named = write([header({ id: 'other' })]);

    expect(source(write(fork(named), nameOf(FORK))).session.copyOf).toEqual({ agent: 'pi', nativeId: SESSION });
  });
});

describe('a file that must not be stored', () => {
  const env = `CARD_PIN=${VALUE}\n`;

  it('keeps a file that is not listed, and no content of a listed one after it', async () => {
    const note = '<file name="notes.txt">\nInvented note.\n</file>\n';

    await ingest(write([header(), user('a1', null, `${note}<file name=".env">\n${env}</file>\nInvented typed prompt.`)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([`${note}<file name=".env">${LISTED_FILE_DROP}</file>\nInvented typed prompt.`]);
  });

  it('leaves no value of an attached file in the store, and keeps the typed text', async () => {
    const attached = `<file name="${join(p.root, '.env')}">\n${env}</file>\n` +
      `<file name="${join(p.root, 'notes.txt')}">\nInvented </file> note.\n</file>\nInvented typed prompt.`;

    await ingest(write([header(), user('a1', null, attached)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([
      `<file name="${join(p.root, '.env')}">${LISTED_FILE_DROP}</file>\nInvented typed prompt.`,
    ]);
  });

  it('drops an attached file that has no end', async () => {
    await ingest(write([header(), user('a1', null, `<file name=".env">\n${env}`)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([`<file name=".env">${LISTED_FILE_DROP}`]);
  });

  it('keeps an attached file that is not listed', async () => {
    const attached = `<file name="${join(p.root, 'notes.txt')}">\nInvented note.\n</file>\nInvented typed prompt.`;

    await ingest(write([header(), user('a1', null, attached)]));

    expect(texts()).toEqual([attached]);
  });

  it.each([
    ['bash', { command: 'cat .env' }], ['read', { path: '.env' }], ['write', { path: '.env', content: env }],
    ['edit', { path: '.env', edits: [{ oldText: 'SHOP', newText: env }] }], ['grep', { pattern: 'SHOP', path: '.env' }],
    ['find', { pattern: '*', path: '.env' }], ['ls', { path: '.env' }],
    // A call that leaves out the path of the table is judged by each of its texts.
    ['read', { file_path: '.env' }], ['grep', { pattern: 'SHOP', glob: '.env' }],
  ])('leaves no value of the env file in the store for a call of %s', async (tool, args) => {
    await ingest(write([
      header(), assistant('a1', null, [toolCall('c1', tool, args)]), result('a2', 'a1', 'c1', [say(env)]),
    ]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it('drops the output of a command of the person that reads it', async () => {
    await ingest(write([
      header(), message('a1', null, { role: 'bashExecution', command: 'cat .env', output: env, exitCode: 0 }),
    ]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it('drops a read of the file that holds the whole output of a command', async () => {
    const saved = '/invented/T/pi-bash-0123456789abcdef.log';

    await ingest(write([
      header(), assistant('a1', null, [toolCall('c1', 'read', { path: saved })]),
      result('a2', 'a1', 'c1', [say('shop host is blue-horse')]),
    ]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });
});

describe('a call id that the model gives again', () => {
  const turn = (at: string, parent: string, id: string, path: string, out: string): Raw[] => [
    assistant(`${at}1`, parent, [toolCall(id, 'read', { path })]),
    result(`${at}2`, `${at}1`, id, [say(out)]),
  ];

  it('joins only its own call and result, after a compaction too', async () => {
    await ingest(write([
      header(), user('e1', null, 'Invented prompt.'), ...turn('a', 'e1', 'call_1', '.env', VALUE),
      entry('c1', 'a2', 'compaction', { summary: 'Invented summary.' }), ...turn('b', 'c1', 'call_1', 'a.ts', 'Invented clean.'),
    ]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().filter(value => value !== 'Invented prompt.')).toEqual([
      '{"paths":[".env"],"commands":[]}', LISTED_FILE_DROP, 'Invented summary.', '{"path":"a.ts"}', 'Invented clean.',
    ]);
    expect(side().replaced).toEqual([]);
  });
});

describe('the list of the Pi sessions', () => {
  const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === 'pi') as AgentReader;
  const places = (): string => join(folder, 'sessions');

  function place(project: string, rows: readonly Raw[], name = nameOf(SESSION)): string {
    const into = join(places(), project);
    mkdirSync(into, { recursive: true });
    writeFileSync(join(into, name), text(rows));
    return join(into, name);
  }

  const listed = () => unwrap(reader().list([places()], LIST_LIMITS));
  /** The name that Pi gives the folder of a project. */
  const folderOf = (cwd: string): string => `--${cwd.slice(1).replaceAll('/', '-')}--`;

  it.each([
    ['the folder of its own project', (): string => p.root, (): string => folderOf(p.root)],
    ['a folder with another form, as a session folder of a variable has', (): string => p.root, (): string => 'flat'],
    ['the folder of its own project on Windows', (): string => 'C:\\invented\\shop', (): string => '--C--invented-shop--'],
  ])('reads a file in %s', (_name, cwd, project) => {
    const path = place(project(), [header({ cwd: cwd() })]);

    expect(unwrap(readPiSession(path, key())).cwd).toBe(cwd());
  });

  it('refuses a file in the folder of another project than its header names', () => {
    const path = place('--invented-project-one--', [header({ cwd: '/invented/project-two' })]);

    expect(readPiSession(path, key())).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('gives one session for each file, with the id in its name and its facts from the header', () => {
    place(folderOf(p.root), [header()]);
    place(folderOf(p.root), [header({ id: FORK, parentSession: `/anywhere/${nameOf(SESSION)}` })], nameOf(FORK));

    const { sessions, limited } = listed();

    expect([limited, sessions.map(session => session.id).toSorted()]).toEqual([false, [SESSION, FORK].toSorted()]);
    const fork = sessions.find(session => session.id === FORK);
    expect(fork && unwrap(reader().head(fork, key()))).toEqual({
      nativeId: FORK, folder: p.root, startedAt: AT, parents: [SESSION],
    });
    expect(fork && reader().source(fork, key()).ok).toBe(true);
  });

  it('keeps two files of one id apart', () => {
    place('--one--', [header()]);
    place('--two--', [header()]);

    expect(new Set(listed().sessions.map(session => session.id)).size).toBe(2);
  });

  it('takes no file or folder that is a link below the place, and reads no linked file', () => {
    const outside = write([header(), user('a1', null, 'Invented outside text.')]);
    mkdirSync(join(places(), '--work--'), { recursive: true });
    symlinkSync(outside, join(places(), '--work--', nameOf(SESSION)));
    mkdirSync(join(folder, 'elsewhere'));
    writeFileSync(join(folder, 'elsewhere', nameOf(FORK)), text([header({ id: FORK })]));
    symlinkSync(join(folder, 'elsewhere'), join(places(), '--linked--'));

    expect(listed().sessions).toEqual([]);
    expect(piSource({ file: join(places(), '--work--', nameOf(SESSION)), key: key() }))
      .toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });
});

describe('a call and its result in two slices', () => {
  /** Each step as one entry of the chain, after the entry before it. */
  const row = (step: SplitStep, n: number): Raw => {
    const id = `e${n}`;
    const parent = `e${n - 1}`;
    if (step.kind === 'say') return user(id, n === 0 ? null : parent, step.text);
    if (step.kind === 'call') return assistant(id, parent, [toolCall(step.id, 'read', { path: step.path })]);
    return result(id, parent, step.id, [say(step.output)]);
  };

  it.each(SPLIT_CASES)('keeps no listed text and no masked value with %i prompts between and slices of %i bytes', async (between, slice) => {
    const file = write([header(), ...splitSteps(between).map(row)]);

    expect(await storeInSlices(p, sliceBytes => source(file, { sliceBytes }), slice)).toEqual(KEPT_NOTHING);
  });
});

describe('a tool call that nests very deep', () => {
  const deepCall = (id: string, parent: string, name: string, args: Raw): Raw[] => [
    assistant(`${id}a`, parent, [toolCall(id, name, { ...args, extra: DEEP })]),
    result(`${id}r`, `${id}a`, id, [say(`Invented result of ${name}.`)]),
  ];
  const session = (...calls: Raw[]): string =>
    text([header(), user('a1', null, 'Invented prompt before.'), ...calls, user('a9', 'a1', 'Invented prompt after.')]);

  it.each([
    ['bash', { command: 'ls src' }, ['{"paths":[],"commands":["ls src"]}', LISTED_FILE_DROP]],
    ['read', { path: 'notes.md' }, [LISTED_FILE_DROP]],
    ['mystery', {}, [LISTED_FILE_DROP, LISTED_FILE_DROP]],
  ])('drops a deep %s call and its result, and stores each other text', async (name, args, kept) => {
    await ingest(write(withDeep(session(...deepCall('c1', 'a1', name, args)))));

    expect(texts()).toEqual(['Invented prompt before.', ...kept, 'Invented prompt after.']);
  });

  // The digest of the stored events, byte for byte, as a reader gave them before a value could be too deep to write.
  it.each([
    [20, '63c9c121732f2b1390ff0b44f9c08e2439d5ec45671171154a8753e0243bd8a8'],
    [40, '0b7c2a817cb2d96854eafc5edf6bfe9e0d14c6bc6314bac7f139c0ca67a64285'],
    [300, 'e6c5942710733162631e7a4d98b5cd066f5ea2aea806e40ae2d71afafdc41056'],
    [3_000, 'e6c5942710733162631e7a4d98b5cd066f5ea2aea806e40ae2d71afafdc41056'],
  ])('stores calls of %i levels as before', async (levels, digest) => {
    unwrap(writeState(p, { ...unwrap(readState(p)), hmac_key: 'a'.repeat(64) }));
    const calls = [
      ...deepCall('c1', 'a1', 'bash', { command: 'ls src' }), ...deepCall('c2', 'c1r', 'read', { path: 'notes.md' }),
      ...deepCall('c3', 'c2r', 'mystery', {}),
    ];

    await ingest(write(withDeep(session(...calls), levels)));

    expect(createHash('sha256').update(eventsFileText(p, idOf())).digest('hex')).toBe(digest);
  });
});
