import { createHash } from 'node:crypto';
import {
  appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile, SourceOffsets } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linearRunner, storedFiles, writtenSince } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { DEEP, DEEP_TEXT, TOO_DEEP, deepJson, withDeep } from '../../../tests/helpers/deep-value.js';
import { batchesOf } from '../../../tests/helpers/form-batches.js';
import { eventsFileText, storedEvents } from '../../../tests/helpers/session-capture.js';
import { KEPT_NOTHING, SPLIT_CASES, splitSteps, storeInSlices } from '../../../tests/helpers/split-call.js';
import type { SplitStep } from '../../../tests/helpers/split-call.js';
import { sourceFolder } from '../../../tests/helpers/transcript.js';
import type { FormRow, FormSource } from '../src/agents/form.js';
import { geminiSource, readGeminiSession } from '../src/agents/gemini.js';
import type { GeminiOptions } from '../src/agents/gemini.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { ingestSession } from '../src/agents/ingest.js';
import type { IngestResult } from '../src/agents/ingest.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader, ListedSession } from '../src/agents/readers.js';
import { checkActiveProject } from '../src/project.js';
import { LISTED_FILE_DROP, NO_CALL_DROP } from '../src/redact/secret-files.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readSource } from '../src/store/sources.js';
import { readState } from '../src/store/state.js';

const GEMINI = unwrap(parseAgentKey('gemini-cli'));
const SESSION = '6f3fa78d-5ef3-4294-9c4e-b3a9a0f982cc';
const SUBAGENT = '89e78ba8-1f35-416b-867b-78d25ce1358c';
const SLUG = 'work';
const AT = '2026-12-30T09:00:00.000Z';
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
  mapped({ [p.root]: SLUG });
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(folder, { recursive: true });
});

const data = (): string => join(folder, '.gemini');
const mapped = (projects: Record<string, string>): void => {
  mkdirSync(data(), { recursive: true });
  writeFileSync(join(data(), 'projects.json'), JSON.stringify({ projects }));
};
const chats = (slug = SLUG): string => join(data(), 'tmp', slug, 'chats');
const hashOf = (root: string): string => createHash('sha256').update(root).digest('hex');

const header = (over: Raw = {}): Raw =>
  ({ sessionId: SESSION, projectHash: hashOf(p.root), startTime: AT, lastUpdated: AT, kind: 'main', ...over });
const user = (id: string, ...texts: readonly string[]): Raw =>
  ({ id, timestamp: AT, type: 'user', content: texts.map(text => ({ text })) });
const gemini = (id: string, content: unknown, more: Raw = {}): Raw => ({ id, timestamp: AT, type: 'gemini', content, ...more });
const answer = (callId: string, name: string, response: Raw): Raw => ({ functionResponse: { id: callId, name, response } });
const toolCall = (id: string, name: string, args: Raw, output?: string): Raw => ({
  id, name, args, status: output === undefined ? 'scheduled' : 'success', timestamp: AT,
  ...(output === undefined ? {} : { result: [answer(id, name, { output })] }),
});
const returned = (id: string, callId: string, name: string, output: string): Raw =>
  ({ id, timestamp: AT, type: 'user', content: [answer(callId, name, { output })] });
const set = (value: Raw = { lastUpdated: AT }): Raw => ({ $set: value });
const patch = (value: Raw): Raw => ({ $patch: value });
const rewind = (id: string): Raw => ({ $rewindTo: id });

/** One invented session with each kind of record. */
function conversation(): Raw[] {
  return [
    header(),
    user('m01', '<session_context>\nInvented context.\n</session_context>'),
    set(),
    user('m02', 'Invented prompt.'),
    gemini('m03', '', { thoughts: [{ subject: 'Invented', description: 'Invented thought.' }] }),
    gemini('m03', '', { toolCalls: [toolCall('call_ls', 'run_shell_command', { command: 'ls src' })] }),
    gemini('m03', '', { toolCalls: [toolCall('call_ls', 'run_shell_command', { command: 'ls src' }, 'index.ts\n')] }),
    returned('m04', 'call_ls', 'run_shell_command', 'index.ts\n'),
    gemini('m05', 'Invented answer.'),
    { id: 'm06', timestamp: AT, type: 'info', content: 'Request cancelled.' },
    { id: 'm07', timestamp: AT, type: 'user', content: [{ text: 'Invented picture prompt.' }, { inlineData: { mimeType: 'image/png', data: PNG } }] },
  ];
}

const text = (rows: readonly Raw[]): string => rows.map(value => `${JSON.stringify(value)}\n`).join('');

function write(rows: readonly Raw[] | string, name = 'session-2026-12-30T09-00-6f3fa78d.jsonl', into = chats()): string {
  mkdirSync(into, { recursive: true });
  const path = join(into, name);
  writeFileSync(path, typeof rows === 'string' ? rows : text(rows));
  return path;
}

const key = (): Buffer => Buffer.from(unwrap(readState(p)).hmac_key, 'hex');
const source = (file: string, over: Partial<GeminiOptions> = {}): FormSource =>
  unwrap(geminiSource({ file, key: key(), ...over }));

async function ingest(file: string, over: Partial<GeminiOptions> = {}): Promise<IngestResult> {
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

const idOf = (native = SESSION): SessionId => unwrap(sessionIdFor('reader', GEMINI, native));
const events = (native = SESSION): readonly ArchiveEvent[] => storedEvents(p, idOf(native));
const texts = (native = SESSION): string[] => events(native).map(value => value.text);
/** The texts of all stored events: `events` gives at most 1,000 of them. */
const allTexts = (): string[] => eventsFileText(p, idOf()).split('\n').slice(0, -1)
  .map(line => (JSON.parse(line) as ArchiveEvent).text);
const paths = (native = SESSION) => unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))));

function side(native = SESSION): SideFile {
  const found = unwrap(readSideFile(p, paths(native)));
  if (found.state !== 'known') throw new Error(`side file is ${found.state}`);
  return found.side;
}

/** The texts of the events that are marked as undone, and of those that another event replaced. */
const marked = (): { undone: string[]; replaced: string[] } => {
  const { undone, replaced } = side();
  return {
    undone: events().filter(event => undone.some(([from, to]) => event.seq >= from && event.seq <= to)).map(event => event.text),
    replaced: events().filter(event => replaced.some(([old]) => old === event.seq)).map(event => event.text),
  };
};

const stored = (needle: string): boolean => readdirSync(p.root, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile() && item.name !== '.env')
  .some(item => readFileSync(join(item.parentPath, item.name)).includes(needle));

describe('the rows of a Gemini CLI session', () => {
  it('gives each invented text one time, with the id of the message, or the id of the call', () => {
    expect(told(rowsOf(conversation()))).toEqual([
      'prompt|m01|<session_context>\nInvented context.\n</session_context>', 'prompt|m02|Invented prompt.',
      'dropped|m03|reasoning', 'tool_call|call_ls|', 'tool_result|call_ls|index.ts\n',
      'answer|m05|Invented answer.', 'prompt|m07|Invented picture prompt.', 'dropped|m07|picture',
    ]);
  });

  it('gives a call its arguments with the use that the table reads', () => {
    const calls = rowsOf(conversation()).filter(row => row.type === 'tool_call');

    expect(calls.map(row => row.type === 'tool_call' && [row.tool, row.use.commands])).toEqual([['run_shell_command', ['ls src']]]);
  });

  it.each([
    ['a prompt', 'Invented prompt.', 'later'],
    ['a slash command', '/memory show', 'no'],
    ['a question mark command', '?', 'no'],
    ['the context of the session', '<session_context>\nInvented.', 'no'],
    ['the context of a hook', '<hook_context>Invented.</hook_context>', 'no'],
    ['a summary of a compaction', '<state_snapshot>Invented.</state_snapshot>', 'no'],
    ['a warning of the program', 'System: Potential loop detected. Invented.', 'no'],
    ['nothing but space', '   ', 'no'],
  ])('marks %s: %j as %s', (_name, said, mark) => {
    const [row] = rowsOf([header(), user('m1', said)]);

    expect(row).toMatchObject({ type: 'prompt', mark });
  });

  it('takes the result of a call from the tool answer when the call holds none', () => {
    expect(told(rowsOf([
      header(), gemini('m1', '', { toolCalls: [toolCall('c1', 'glob', { pattern: '*.ts' })] }), returned('m2', 'c1', 'glob', 'a.ts'),
    ]))).toEqual(['tool_call|c1|', 'tool_result|c1|a.ts']);
  });

  it('takes the text of a command of the person in the shell as a call and its result', () => {
    const said = 'I ran the following shell command:\n```sh\nls docs\n```\n\nThis produced the following result:\n```\nguide.md\n```';

    const rows = rowsOf([header(), user('m1', said)]);

    expect(told(rows)).toEqual(['tool_call|m1|', 'tool_result|m1|guide.md']);
    expect(rows[0]).toMatchObject({ tool: 'run_shell_command', input: { command: 'ls docs' } });
  });

  it('counts a command text that it can not take apart, and keeps none of it', () => {
    const rows = rowsOf([header(), user('m1', 'I ran the following shell command:\nInvented content.')]);

    expect(told(rows)).toEqual(['unknown||user.shell']);
    expect(JSON.stringify(rows)).not.toContain('Invented content.');
  });

  it('gives an unknown row with the name of its type, never with its content', () => {
    const rows = rowsOf([
      header(), { id: 'm1', timestamp: AT, type: 'invented_type', content: 'Invented content.' },
      { invented_record: 'Invented content.' }, gemini('m2', [{ inventedPart: 'Invented content.' }]),
    ]);

    expect(told(rows)).toEqual(['unknown||invented_type', 'unknown||damaged', 'unknown||gemini.inventedPart']);
    expect(JSON.stringify(rows)).not.toContain('Invented content.');
  });

  it('counts a line that is no JSON and a message with another form as damaged, and goes on', () => {
    const lines = [
      JSON.stringify(header()), 'Invented text that is no JSON', JSON.stringify({ id: 'm1', type: 'gemini', content: 7 }), '',
      JSON.stringify(user('m2', 'Invented.')),
    ];

    expect(told(rowsOf(`${lines.join('\n')}\n`))).toEqual(['unknown||damaged', 'unknown||damaged', 'prompt|m2|Invented.']);
  });

  it('gives the rows of a long file in parts', () => {
    const rows = read(source(write(conversation()), { maxBytes: 300 }));

    expect([rows.chunks > 1, told(rows.rows)]).toEqual([true, told(rowsOf(conversation()))]);
  });

  it('leaves a line that is cut for a later read', async () => {
    const whole = text([header(), user('m1', 'Invented one.')]);
    const next = JSON.stringify(gemini('m2', 'Invented two.'));
    const path = write(`${whole}${next.slice(0, 20)}`);
    await ingest(path);
    expect(texts()).toEqual(['Invented one.']);

    appendFileSync(path, `${next.slice(20)}\n`);
    await ingest(path);

    expect(texts()).toEqual(['Invented one.', 'Invented two.']);
  });

  it('reads a file that was written again, and keeps one event for one text', async () => {
    const path = write([header(), user('m1', 'Invented one.'), gemini('m2', 'Invented two.')]);
    await ingest(path);

    writeFileSync(path, text([header(), user('m1', 'Invented one.'), gemini('m3', 'Invented three.')]));
    await ingest(path);

    expect(texts()).toEqual(['Invented one.', 'Invented two.', 'Invented three.']);
  });
});

describe('the changes of a message', () => {
  it('reads each session from its start, and redacts no stored row again', async () => {
    const path = write(conversation());
    await ingest(path);
    const redacted: string[] = [];
    const counting: typeof linearRunner = {
      ...linearRunner, redact: (value, cap) => { redacted.push(value); return linearRunner.redact(value, cap); },
    };

    expect(source(path).open(undefined)).toMatchObject({ ok: true, value: { fromStart: true } });
    const again = unwrap(await ingestSession(p, source(path), { runner: counting }));

    // Only the id of the call is tested again, and no text of a row.
    expect([again.added, redacted]).toEqual([0, ['call_ls']]);
  });

  it('keeps each content of one message as an event, and marks the older one as replaced', async () => {
    const path = write([header(), gemini('m1', 'Invented A.')]);
    await ingest(path);
    appendFileSync(path, text([gemini('m1', 'Invented B.')]));
    await ingest(path);

    expect([texts(), marked()]).toEqual([['Invented A.', 'Invented B.'], { undone: [], replaced: ['Invented A.'] }]);

    appendFileSync(path, text([gemini('m1', 'Invented A.')]));
    await ingest(path);

    // A return to older content adds no event, and the older one is the present one again.
    expect([texts(), marked()]).toEqual([['Invented A.', 'Invented B.'], { undone: [], replaced: ['Invented B.'] }]);
  });

  it('keeps the text of a message when its next record holds only calls', async () => {
    await ingest(write([
      header(), gemini('m1', 'Invented text.'), gemini('m1', '', { toolCalls: [toolCall('c1', 'glob', { pattern: '*' }, 'a.ts')] }),
    ]));

    expect([texts()[0], marked().replaced]).toEqual(['Invented text.', []]);
  });

  it.each([
    ['one patch', patch({ id: 'm1', content: [{ text: 'Invented B.' }] })],
    ['a list of patches', patch({ updates: [{ id: 'm1', content: [{ text: 'Invented B.' }] }] })],
  ])('takes %s as a new content of the message', async (_name, change) => {
    await ingest(write([header(), gemini('m1', 'Invented A.'), change]));

    expect([texts(), marked().replaced]).toEqual([['Invented A.', 'Invented B.'], ['Invented A.']]);
  });

  it('takes a patch of a result as a new result of the call', async () => {
    await ingest(write([
      header(), gemini('m1', '', { toolCalls: [toolCall('c1', 'glob', { pattern: '*' }, 'Invented old.')] }),
      patch({ updates: [{ id: 'm1', toolCalls: [{ id: 'c1', result: [answer('c1', 'glob', { output: 'Invented new.' })] }] }] }),
    ]));

    expect(marked().replaced).toEqual(['Invented old.']);
  });

  it('adds no event for a patch that writes the same text as parts', async () => {
    await ingest(write([header(), gemini('m1', 'Invented A.'), patch({ updates: [{ id: 'm1', content: [{ text: 'Invented A.' }] }] })]));

    expect(texts()).toEqual(['Invented A.']);
  });

  it('marks the messages from a rewind as undone, and no message after it', async () => {
    await ingest(write([
      header(), user('m1', 'Invented one.'), gemini('m2', 'Invented answer one.'), user('m3', 'Invented two.'),
      gemini('m4', 'Invented answer two.', { toolCalls: [toolCall('c1', 'glob', { pattern: '*' }, 'Invented files.')] }),
      rewind('m3'), user('m5', 'Invented three.'),
    ]));

    expect(marked().undone).toEqual(['Invented two.', 'Invented answer two.', '{"pattern":"*"}', 'Invented files.']);
    expect(texts().at(-1)).toBe('Invented three.');
  });

  it('marks the same messages when a rewind spans chunks as in one read', () => {
    const path = write([
      header(), user('m1', 'Invented one.'), user('m2', 'Invented two.'), gemini('m3', 'Invented answer.'), rewind('m2'),
      user('m4', 'Invented three.'),
    ]);
    const chunked = read(source(path, { maxBytes: 1 }));

    expect(chunked.chunks).toBeGreaterThan(3);
    expect(chunked.rows).toEqual(read(source(path)).rows);
    expect(chunked.rows.map(row => row.type)).toEqual(['prompt', 'prompt', 'answer', 'undone', 'prompt']);
  });

  it('does not mark a message that comes back after a rewind', async () => {
    await ingest(write([
      header(), user('m1', 'Invented one.'), user('m2', 'Invented two.'), rewind('m2'), user('m2', 'Invented two.'),
    ]));

    expect([texts(), marked().undone]).toEqual([['Invented one.', 'Invented two.'], []]);
  });

  it('counts a picture of a result', () => {
    const picture: Raw = { inlineData: { mimeType: 'image/png', data: PNG } };
    const call = { ...toolCall('c1', 'read_file', { file_path: 'a.png' }), result: [answer('c1', 'read_file', {}), picture] };

    expect(rowsOf([header(), gemini('m1', '', { toolCalls: [call] })]).map(row => row.type))
      .toEqual(['tool_call', 'tool_result', 'dropped']);
  });

  it('leaves out reasoning that is a part of the content', () => {
    expect(told(rowsOf([header(), gemini('m1', [{ text: 'Invented thought.', thought: true }, { text: 'Answer.' }])])))
      .toEqual(['answer|m1|Answer.']);
  });

  it('gives the messages that a `$set` states, also a new one', async () => {
    await ingest(write([
      header(), user('m1', 'Invented one.'), set({ messages: [user('m1', 'Invented one.'), user('m2', 'Invented two.')] }),
    ]));

    expect(texts()).toEqual(['Invented one.', 'Invented two.']);
  });

  it.each([['one chunk', {}], ['one line in each chunk', { sliceBytes: 1 }]])(
    'leaves the lines that are added during a read to the next read, with %s', (_name, over) => {
      const rows = [header(), user('m1', 'Invented one.')];
      const path = write(rows);
      const opened = unwrap(source(path, over).open(undefined));
      appendFileSync(path, text([user('m2', 'Invented two.')]));

      const { batches } = batchesOf(opened);

      // The stored place ends where the first pass ended, not at the end of the file.
      expect([batches.flatMap(batch => batch.rows).length, batches.at(-1)?.files['main']?.offset])
        .toEqual([1, Buffer.byteLength(text(rows))]);
      expect(read(source(path)).rows).toHaveLength(2);
    });

  /** Two rewinds, the second one at the end of the file, and a line that is too long. */
  const rewoundTwice = (): Raw[] => [
    header(), user('m1', 'Invented one.'), gemini('m2', 'Invented answer one.'), user('m3', 'Invented two.'),
    gemini('m4', 'Invented answer two.'), rewind('m3'), user('m5', 'x'.repeat(8 * 1024 * 1024)), user('m6', 'Invented three.'),
    gemini('m7', 'Invented answer three.'), user('m8', 'Invented four.'), gemini('m9', 'Invented answer four.'), rewind('m8'),
  ];

  it('gives the same batches of rows and places for each slice size', () => {
    const path = write(rewoundTwice());
    const sliced = (sliceBytes: number) => batchesOf(unwrap(source(path, { maxBytes: 300, sliceBytes }).open(undefined)));
    const whole = sliced(300);

    for (const slice of [1, 100, 200]) {
      expect(JSON.stringify(sliced(slice).batches) === JSON.stringify(whole.batches), `slice of ${slice}`).toBe(true);
    }
    expect(sliced(1).chunks).toBeGreaterThan(whole.chunks);
    expect([whole.batches.length > 2, whole.batches.reduce((sum, batch) => sum + batch.oversize, 0)]).toEqual([true, 1]);
    // The last mark of a taken back message comes with the last chunk.
    expect(sliced(1).batches.flatMap(batch => batch.rows).map(row => row.type)).toEqual(
      ['prompt', 'answer', 'prompt', 'answer', 'undone', 'prompt', 'answer', 'prompt', 'answer', 'undone'],
    );
  });

  it('writes no file when a stored session is read again with one line in each chunk', async () => {
    const path = write(rewoundTwice());
    await ingest(path);
    const before = storedFiles(p, idOf());

    const again = await ingest(path, { sliceBytes: 1 });

    expect([again.added, writtenSince(p, idOf(), before)]).toEqual([0, []]);
    expect(marked().undone).toEqual(['Invented two.', 'Invented answer two.', 'Invented four.', 'Invented answer four.']);
  });

  it('gets the missing rows after a stop between two chunks, and stores no row two times', async () => {
    const prompts = Array.from({ length: 1_200 }, (_, n) => `Invented prompt ${n}.`);
    const messages = prompts.map((said, n) => user(`m${n}`, said));
    // The messages 1,095 to 1,149 are taken back.
    const rows = [header(), ...messages.slice(0, 1_150), rewind('m1095'), ...messages.slice(1_150)];
    const path = write(rows);
    // The first chunk ends after 1,100 messages: it has more rows than one write takes.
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
    expect(unwrap(readSource(p, paths()))?.files['main']).toMatchObject({ offset: Buffer.byteLength(text(rows)), last_seq: 1_200 });
    expect((await ingest(path)).added).toBe(0);
  });

  it('marks all messages when a rewind names one that it does not have', async () => {
    await ingest(write([header(), user('m1', 'Invented one.'), rewind('other')]));

    expect(marked().undone).toEqual(['Invented one.']);
  });

  it('does not take a removal of a compaction as a rewind', async () => {
    await ingest(write([
      header(), user('m1', 'Invented one.'), gemini('m2', 'Invented two.'), patch({ removeIds: ['m1', 'm2'] }),
      user('m3', '<state_snapshot>Invented summary.</state_snapshot>'), set({ messages: [user('m3', 'Invented.')] }),
    ]));

    expect(marked().undone).toEqual([]);
  });

  it('adds no event for the messages that a compaction writes again with new ids', async () => {
    const call = toolCall('c1', 'glob', { pattern: '*' }, 'Invented files.');
    const path = write([
      header(), user('m1', 'Invented one.'), gemini('m2', 'Invented two.', { toolCalls: [call] }),
    ]);
    await ingest(path);

    appendFileSync(path, text([
      user('s1', '<state_snapshot>Invented summary.</state_snapshot>'), user('n1', 'Invented one.'),
      gemini('n2', [{ text: 'Invented two.' }, { functionCall: { id: 'c1', name: 'glob', args: { pattern: '*' } } }]),
      returned('n3', 'c1', 'glob', 'Invented files.'), user('n4', 'Invented new.'),
      patch({ removeIds: ['m1', 'm2'] }),
    ]));
    await ingest(path);

    expect(texts()).toEqual([
      'Invented one.', 'Invented two.', '{"pattern":"*"}', 'Invented files.',
      '<state_snapshot>Invented summary.</state_snapshot>', 'Invented new.',
    ]);
    expect(marked()).toEqual({ undone: [], replaced: [] });
  });

  it('keeps a text that a person says again, when no summary stands before it', async () => {
    await ingest(write([header(), user('m1', 'Invented.'), user('m2', 'Invented.'), patch({ removeIds: ['m1'] })]));

    expect(texts()).toEqual(['Invented.', 'Invented.']);
  });

  it('follows the order of a patch in a later rewind', async () => {
    await ingest(write([
      header(), user('m1', 'Invented one.'), user('m2', 'Invented two.'), patch({ orderIds: ['m2', 'm1'] }), rewind('m1'),
    ]));

    expect(marked().undone).toEqual(['Invented one.']);
  });
});

describe('the head of a session', () => {
  it('has the facts of its first record and the folder of the project map', () => {
    expect(unwrap(readGeminiSession(write(conversation()), key()))).toEqual({
      nativeId: SESSION, cwd: p.root, startedAt: AT, parentId: null,
    });
  });

  it('names the session of a subagent after the folder of its parent, and marks its task as no', () => {
    const path = write([header({ sessionId: SUBAGENT, kind: 'subagent' }), user('m1', 'Invented task.')],
      `${SUBAGENT}.jsonl`, join(chats(), SESSION));

    expect(unwrap(readGeminiSession(path, key())).parentId).toBe(SESSION);
    expect(source(path).session.parent).toBe(SESSION);
    expect(read(source(path)).rows[0]).toMatchObject({ mark: 'no' });
  });

  it.each([
    ['an empty file', () => ''],
    ['a first line that is no JSON', () => 'Invented text\n'],
    ['a first record with no session id', () => `${JSON.stringify({ projectHash: hashOf(p.root), startTime: AT })}\n`],
  ])('is an error for %s', (_name, content) => {
    expect(geminiSource({ file: write(content()), key: key() })).toMatchObject({ ok: false });
  });

  it.each([
    ['names no folder of the session', 'BAD_INPUT', () => mapped({ [p.root]: 'another' })],
    ['names two projects for the folder', 'BAD_INPUT', () => mapped({ [p.root]: SLUG, '/invented/other': SLUG })],
    ['names a project with another hash', 'BAD_INPUT', () => mapped({ '/invented/other': SLUG })],
    ['is no JSON', 'CONCURRENT_CHANGE', () => writeFileSync(join(data(), 'projects.json'), 'Invented text')],
    ['is not there', 'CONCURRENT_CHANGE', () => rmSync(join(data(), 'projects.json'))],
    ['is over its limit', 'INPUT_TOO_LARGE', () => mapped({ [p.root]: SLUG, [`/invented/${'x'.repeat(1024 * 1024)}`]: 'y' })],
  ])('gives when the project map %s the code %s', (_name, code, change) => {
    const file = write(conversation());
    change();

    expect(readGeminiSession(file, key())).toMatchObject({ ok: false, error: { code } });
  });

  it('is an error for a file that is not below a chats folder of a project folder', () => {
    expect(readGeminiSession(write(conversation(), 'one.jsonl', join(data(), 'tmp', SLUG)), key()).ok).toBe(false);
  });
});

describe('a file that must not be stored', () => {
  const env = `CARD_PIN=${VALUE}\n`;
  const attached = (path: string, content = env, end: readonly string[] = ['\n--- End of content ---']): Raw => user(
    'm1', 'Invented typed prompt.', '\n--- Content from referenced files ---', `\nContent from @${path}:\n`, content, ...end);

  it.each(['.env', '/invented/shop/.env'])('leaves no value of an attached file in the store, and keeps the typed text: %s', async path => {
    await ingest(write([header(), attached(path)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([
      `Invented typed prompt.\n--- Content from referenced files ---\nContent from @${path}:\n${LISTED_FILE_DROP}\n--- End of content ---`,
    ]);
  });

  it('drops an attached file that has no end mark', async () => {
    await ingest(write([header(), attached('.env', env, [])]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([`Invented typed prompt.\n--- Content from referenced files ---\nContent from @.env:\n${LISTED_FILE_DROP}`]);
  });

  it('keeps a file that is not listed, and no content of a listed one after it', async () => {
    await ingest(write([header(), attached('notes.txt', `Invented note.\n\nContent from @.env:\n${env}`)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([
      'Invented typed prompt.\n--- Content from referenced files ---\nContent from @notes.txt:\nInvented note.\n\n' +
      `Content from @.env:\n${LISTED_FILE_DROP}\n--- End of content ---`,
    ]);
  });

  it('keeps an attached file that is not listed', async () => {
    await ingest(write([header(), attached('notes.txt', 'Invented note.\n')]));

    expect(texts()[0]).toContain('Content from @notes.txt:\nInvented note.\n');
  });

  it.each([
    ['run_shell_command', { command: 'cat .env' }], ['read_file', { file_path: '.env' }],
    ['write_file', { file_path: '.env', content: env }], ['replace', { file_path: '.env', old_string: 'SHOP', new_string: env }],
    ['grep_search', { pattern: 'SHOP', dir_path: '.env' }], ['grep_search', { pattern: 'SHOP', dir_path: '.', include_pattern: '.env' }],
    ['grep_search', { pattern: 'SHOP', include_pattern: '.env' }], ['glob', { pattern: '*', dir_path: '.env' }],
    ['list_directory', { dir_path: '.env' }], ['read_many_files', { include: ['.env'] }],
    ['get_internal_docs', { path: '.env' }],
  ])('leaves no value of the env file in the store for a call of %s', async (tool, args) => {
    await ingest(write([header(), gemini('m1', '', { toolCalls: [toolCall('c1', tool, args, env)] }), returned('m2', 'c1', tool, env)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it('leaves no output of a background command in the store', async () => {
    await ingest(write([
      header(), gemini('m1', '', { toolCalls: [toolCall('c1', 'read_background_output', { pid: 7 }, env)] }),
    ]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  const whole = "Here is the user's editor context as a JSON object. This is for your information only.";
  const changes = "Here is a summary of changes in the user's editor context, in JSON format. This is for your information only.";
  const editor = (start: string, value: Raw): string => `${start}\n\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;
  const active = (path: string | undefined, selectedText: string): Raw => ({
    activeFile: { path, cursor: { line: 1, character: 1 }, selectedText }, otherOpenFiles: ['/invented/shop/notes.txt'],
  });
  const selection = (change: string) => (path: string | undefined, selectedText: string): Raw =>
    ({ changes: { [change]: { path, selectedText } } });

  it.each([
    ['the whole context', whole, active],
    ['a change of the active file', changes, selection('activeFileChanged')],
    ['a change of the selection', changes, selection('selectionChanged')],
  ])('keeps no selected text of a listed file in %s, and marks it as words of the program', async (_name, start, context) => {
    await ingest(write([header(), user('m1', editor(start, context('/invented/shop/.env', 'shop host is blue-horse')))]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([editor(start, context('/invented/shop/.env', LISTED_FILE_DROP))]);
    expect(events().map(event => event.kind)).toEqual(['system']);
  });

  it('keeps the selected text of a file that is not listed', async () => {
    const said = editor(whole, active('/invented/shop/notes.txt', 'Invented note.'));

    await ingest(write([header(), user('m1', said)]));

    expect(texts()).toEqual([said]);
    expect(events().map(event => event.kind)).toEqual(['system']);
  });

  it.each([
    ['a selection with no file', editor(whole, active(undefined, 'shop host is blue-horse')),
      editor(whole, active(undefined, LISTED_FILE_DROP))],
    ['a context that is cut', `${whole}\n\`\`\`json\n{"activeFile": {"selectedText": "shop host is blue-horse`,
      `${whole}\n\`\`\`json\n${LISTED_FILE_DROP}`],
  ])('fails closed for %s', async (_name, said, kept) => {
    await ingest(write([header(), user('m1', said)]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([kept]);
  });

  it('drops a read of the file that holds the output of a background command', async () => {
    const saved = '/invented/.gemini/tmp/background-processes/background-4711.log';

    await ingest(write([
      header(), gemini('m1', '', { toolCalls: [toolCall('c1', 'read_file', { file_path: saved }, 'shop host is blue-horse')] }),
    ]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it('drops the output of a command of the person that reads it', async () => {
    const said = `I ran the following shell command:\n\`\`\`sh\ncat .env\n\`\`\`\n\nThis produced the following result:\n\`\`\`\n${env}\`\`\``;

    await ingest(write([header(), user('m1', said)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it.each([
    ['', '\nshop host is blue-horse\n'],
    [', also one that holds the end mark', '\nfirst\n</background_output>\nshop host is blue-horse\n'],
  ])('leaves no output of a background task that the program adds to a message%s', async (_name, output) => {
    const said = `Background execution update:\n<background_output>${output}</background_output>\n\nInvented rule.`;

    await ingest(write([header(), user('m1', said)]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([`Background execution update:\n<background_output>${NO_CALL_DROP}</background_output>\n\nInvented rule.`]);
  });
});

describe('the list of the Gemini CLI sessions', () => {
  const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === 'gemini-cli') as AgentReader;
  const places = (): string => join(data(), 'tmp', '*', 'chats');
  const listed = () => unwrap(reader().list([places()], LIST_LIMITS));

  it('gives one session for each file, with its session id, and names the parent of a subagent', () => {
    write(conversation());
    write([header({ sessionId: SUBAGENT, kind: 'subagent' })], `${SUBAGENT}.jsonl`, join(chats(), SESSION));
    write('{}\n', 'notes.txt');

    const { sessions, limited } = listed();

    expect([limited, sessions.map(session => session.id).toSorted()]).toEqual([false, [SESSION, SUBAGENT].toSorted()]);
    const child = sessions.find(session => session.id === SUBAGENT) as ListedSession;
    expect(unwrap(reader().head(child, key()))).toEqual({ nativeId: SUBAGENT, folder: p.root, startedAt: AT, parents: [SESSION] });
    expect(reader().source(child, key()).ok).toBe(true);
  });

  it('names the file beside a session that its start is read from, also for a subagent', () => {
    write(conversation());
    write([header({ sessionId: SUBAGENT, kind: 'subagent' }), user('m1', 'Invented.')], `${SUBAGENT}.jsonl`, join(chats(), SESSION));

    const map = join(realpathSync(data()), 'projects.json');
    expect(listed().sessions.map(session => reader().besideFiles?.(session))).toEqual([[map], [map]]);
  });

  it('keeps two files of one session id apart, and takes a file with no id by its path', () => {
    write(conversation());
    write(conversation(), 'session-2026-12-30T10-00-6f3fa78d.jsonl');
    write('', 'session-2026-12-30T11-00-00000000.jsonl');

    expect(new Set(listed().sessions.map(session => session.id)).size).toBe(3);
  });

  it('takes no file or folder that is a link below the place, and reads no linked file', () => {
    const outside = join(folder, 'outside.jsonl');
    writeFileSync(outside, text(conversation()));
    mkdirSync(chats(), { recursive: true });
    symlinkSync(outside, join(chats(), 'session-linked.jsonl'));
    write(conversation(), 'session-elsewhere.jsonl', join(folder, 'elsewhere', 'chats'));
    symlinkSync(join(folder, 'elsewhere'), join(data(), 'tmp', 'linked'));

    expect(listed().sessions).toEqual([]);
    expect(geminiSource({ file: join(chats(), 'session-linked.jsonl'), key: key() }))
      .toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });
});

describe('a call and its result in two slices', () => {
  const row = (step: SplitStep, n: number): Raw => {
    const id = `m${n}`;
    if (step.kind === 'say') return user(id, step.text);
    if (step.kind === 'call') return gemini(id, '', { toolCalls: [toolCall(step.id, 'read_file', { file_path: step.path })] });
    return returned(id, step.id, 'read_file', step.output);
  };

  it.each(SPLIT_CASES)('keeps no listed text and no masked value with %i prompts between and slices of %i bytes', async (between, slice) => {
    const file = write([header(), ...splitSteps(between).map(row)]);

    expect(await storeInSlices(p, sliceBytes => source(file, { sliceBytes }), slice)).toEqual(KEPT_NOTHING);
  });
});

describe('a value that nests very deep', () => {
  const ran = (name: string, args: Raw, output: string): Raw[] => [
    header(), user('m1', 'Invented prompt before.'), gemini('m2', '', { toolCalls: [toolCall('c1', name, args, output)] }),
    user('m3', 'Invented prompt after.'),
  ];

  it('drops a deep call and its result, and stores each other text', async () => {
    const rows = ran('read_file', { file_path: 'notes.md', extra: DEEP }, 'Invented result.');

    await ingest(write(withDeep(text(rows))));

    expect(texts()).toEqual(['Invented prompt before.', LISTED_FILE_DROP, 'Invented prompt after.']);
    expect([stored(DEEP_TEXT), stored('Invented result.')]).toEqual([false, false]);
  });

  it('stores the marker for a deep result', async () => {
    await ingest(write(withDeep(text(ran('run_shell_command', { command: 'ls' }, DEEP)))));

    expect(texts()).toEqual(['Invented prompt before.', '{"command":"ls"}', LISTED_FILE_DROP, 'Invented prompt after.']);
    expect(stored(DEEP_TEXT)).toBe(false);
  });

  it('drops a deep editor context whole', async () => {
    const head = "Here is the user's editor context as a JSON object. This is for your information only.\n```json\n";
    const said = `${head}${deepJson(TOO_DEEP)}\n\`\`\``;

    await ingest(write([header(), user('m1', said), user('m2', 'Invented prompt after.')]));

    expect(texts()).toEqual([`${head}${LISTED_FILE_DROP}\n\`\`\``, 'Invented prompt after.']);
    expect(stored(DEEP_TEXT)).toBe(false);
  });
});
