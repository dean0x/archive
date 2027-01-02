import {
  appendFileSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile, SourceOffsets } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { linearRunner, storedFiles, writtenSince } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { DEEP, DEEP_TEXT, withDeep } from '../../../tests/helpers/deep-value.js';
import { batchesOf } from '../../../tests/helpers/form-batches.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { KEPT_NOTHING, SPLIT_CASES, splitSteps, storeInSlices } from '../../../tests/helpers/split-call.js';
import type { SplitStep } from '../../../tests/helpers/split-call.js';
import { sourceFolder } from '../../../tests/helpers/transcript.js';
import type { FormRow, FormSource } from '../src/agents/form.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { ingestSession } from '../src/agents/ingest.js';
import type { IngestResult } from '../src/agents/ingest.js';
import { qwenSource, readQwenSession } from '../src/agents/qwen.js';
import type { QwenOptions } from '../src/agents/qwen.js';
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

const QWEN = unwrap(parseAgentKey('qwen-code'));
const SESSION = '26d31346-77e6-40cc-af45-62848a08e56f';
const FORK = '53fb24b2-24da-441e-87b3-84a93ffa3f6e';
const AT = '2026-12-30T09:00:00.000Z';
const LATER = '2026-12-30T09:10:00.000Z';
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

const record = (uuid: string, parentUuid: string | null, type: string, more: Raw = {}): Raw =>
  ({ uuid, parentUuid, sessionId: SESSION, timestamp: AT, type, cwd: p.root, version: '0.35.0', gitBranch: 'main', ...more });
const user = (uuid: string, parentUuid: string | null, text: string, more: Raw = {}): Raw =>
  record(uuid, parentUuid, 'user', { provenance: 'real_user', message: { role: 'user', parts: [{ text }] }, ...more });
const assistant = (uuid: string, parentUuid: string | null, parts: readonly Raw[]): Raw =>
  record(uuid, parentUuid, 'assistant', { provenance: 'assistant_output', message: { role: 'model', parts } });
const answer = (uuid: string, parentUuid: string | null, text: string): Raw => assistant(uuid, parentUuid, [{ text }]);
const call = (id: string, name: string, args: Raw): Raw => ({ functionCall: { id, name, args } });
const response = (id: string, name: string, output: string): Raw => ({ functionResponse: { id, name, response: { output } } });
const result = (uuid: string, parentUuid: string, callId: string, output: string): Raw => record(uuid, parentUuid, 'tool_result', {
  message: { role: 'user', parts: [response(callId, 'read_file', output)] }, toolCallResult: { callId, status: 'success' },
});
const system = (uuid: string, parentUuid: string | null, subtype: string, systemPayload: Raw = {}): Raw =>
  record(uuid, parentUuid, 'system', { provenance: 'system', subtype, systemPayload });

/** One invented session with each kind of row. */
function conversation(): Raw[] {
  return [
    system('r01', null, 'session_approval_mode', { mode: 'default' }),
    user('r02', 'r01', 'Invented prompt.'),
    system('r03', 'r02', 'file_history_snapshot'),
    system('r04', 'r03', 'permission_context_snapshot'),
    assistant('r05', 'r04', [
      { text: 'Invented thought.', thought: true }, { text: 'Invented answer one.' },
      call('call_ls', 'run_shell_command', { command: 'ls src', is_background: false }), { text: 'Invented answer two.' },
    ]),
    record('r06', 'r05', 'tool_result', {
      message: { role: 'user', parts: [
        response('call_ls', 'run_shell_command', 'index.ts\n'), { inlineData: { mimeType: 'image/png', data: PNG } },
      ] },
      toolCallResult: { callId: 'call_ls', status: 'success' },
    }),
    user('r07', 'r06', 'Invented mid turn words.', { subtype: 'mid_turn_user_message' }),
    user('r08', 'r07', 'Invented scheduled words.', { subtype: 'cron', provenance: 'system' }),
    system('r09', 'r08', 'chat_compression', {
      compressedHistory: [
        { role: 'user', parts: [{ text: '<state_snapshot>Invented summary.</state_snapshot>' }] },
        { role: 'model', parts: [{ text: 'Invented acknowledgement.' }] },
        { role: 'user', parts: [{ text: 'Invented copy of a file.' }] },
      ],
    }),
    system('r10', 'r09', 'custom_title', { customTitle: 'Invented title' }),
    system('r11', 'r10', 'ui_telemetry', { uiEvent: {} }),
    assistant('r12', 'r11', [{ functionCall: { name: 'run_shell_command', args: { command: 'ls docs' } } }]),
    record('r13', 'r12', 'tool_result', {
      message: { role: 'user', parts: [{ functionResponse: { name: 'run_shell_command', response: { error: 'Invented error.' } } }] },
    }),
  ];
}

const text = (rows: readonly Raw[]): string => rows.map(value => `${JSON.stringify(value)}\n`).join('');
/** The folder that Qwen Code makes for a project: each other character of its path is a dash. */
const projectName = (root = p.root): string => root.replace(/[^a-zA-Z0-9]/gu, '-');
const places = (): string[] => [join(folder, 'projects/*/chats'), join(folder, 'projects/*/chats/archive')];
const chats = (project = projectName()): string => join(folder, 'projects', project, 'chats');

function write(rows: readonly Raw[] | string, id = SESSION, into = chats()): string {
  mkdirSync(into, { recursive: true });
  const path = join(into, `${id}.jsonl`);
  writeFileSync(path, typeof rows === 'string' ? rows : text(rows));
  return path;
}

const key = (): Buffer => Buffer.from(unwrap(readState(p)).hmac_key, 'hex');
const source = (file: string, over: Partial<QwenOptions> = {}): FormSource => unwrap(qwenSource({ file, key: key(), ...over }));

async function ingest(file: string, over: Partial<QwenOptions> = {}): Promise<IngestResult> {
  return unwrap(await ingestSession(p, source(file, over), { runner: linearRunner }));
}

/** All rows of one read. */
function read(from: FormSource, offsets?: SourceOffsets) {
  const opened = unwrap(from.open(offsets));
  const rows: FormRow[] = [];
  for (let chunks = 0; chunks < 1_000; chunks += 1) {
    const chunk = unwrap(opened.next());
    rows.push(...chunk.rows);
    if (chunk.done) break;
  }
  return { rows, fromStart: opened.fromStart };
}

const rowsOf = (rows: readonly Raw[] | string): FormRow[] => read(source(write(rows))).rows;

/** The type, the native id and the text of each row, as far as a row has them. */
const told = (rows: readonly FormRow[]): string[] => rows.map(value => [
  value.type, value.nativeId ?? '',
  'text' in value ? value.text : value.type === 'dropped' ? value.what : value.type === 'unknown' ? value.name : '',
].join('|'));

const idOf = (native = SESSION): SessionId => unwrap(sessionIdFor('reader', QWEN, native));
const events = (native = SESSION): readonly ArchiveEvent[] => storedEvents(p, idOf(native));
const texts = (native = SESSION): string[] => events(native).map(value => value.text);
const paths = (native = SESSION) => unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))));
const offsets = (): SourceOffsets => unwrap(readSource(p, paths())) as SourceOffsets;

function side(native = SESSION): SideFile {
  const found = unwrap(readSideFile(p, paths(native)));
  if (found.state !== 'known') throw new Error(`side file is ${found.state}`);
  return found.side;
}

/** The texts of the events that are marked as undone. */
const undone = (): string[] => events()
  .filter(event => side().undone.some(([from, to]) => event.seq >= from && event.seq <= to))
  .map(event => event.text);

const stored = (needle: string): boolean => readdirSync(p.root, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile() && item.name !== '.env')
  .some(item => readFileSync(join(item.parentPath, item.name)).includes(needle));

describe('the rows of a Qwen Code session', () => {
  it('gives each invented text one time, with an id from the uuid of its row', () => {
    expect(told(rowsOf(conversation()))).toEqual([
      'prompt|r02|Invented prompt.',
      'dropped|r05|reasoning', 'answer|r05|Invented answer one.', 'tool_call|r05:2|', 'answer|r05|Invented answer two.',
      'tool_result|r06:0|index.ts\n', 'dropped|r06:0|picture',
      'prompt|r07|Invented mid turn words.', 'prompt|r08|Invented scheduled words.',
      'summary|r09|<state_snapshot>Invented summary.</state_snapshot>',
      'tool_call|r12:0|', 'tool_result|r13:0|Invented error.',
    ]);
  });

  it('gives a call its arguments with the use that the table reads', () => {
    const calls = rowsOf(conversation()).filter(row => row.type === 'tool_call');

    expect(calls.map(row => row.type === 'tool_call' && [row.tool, row.use.commands]))
      .toEqual([['run_shell_command', ['ls src']], ['run_shell_command', ['ls docs']]]);
  });

  it.each([
    ['a prompt of a person', { provenance: 'real_user' }, 'later'],
    ['words that a person adds during a turn', { subtype: 'mid_turn_user_message', provenance: 'system' }, 'later'],
    ['a row with no provenance', { provenance: undefined }, 'no'],
    ['words of another program', { provenance: 'external_agent' }, 'no'],
    ['a notice of a task', { subtype: 'notification', provenance: 'system' }, 'no'],
    ['a scheduled prompt', { subtype: 'cron', provenance: 'system' }, 'no'],
    ['a subtype that is not known', { subtype: 'invented_subtype', provenance: 'real_user' }, 'no'],
  ])('marks %s as %s', (_name, more, mark) => {
    const [row] = rowsOf([user('r1', null, 'Invented.', more)]);

    expect(row).toMatchObject({ type: 'prompt', mark });
  });

  it('takes the texts of one message as one prompt, and counts its pictures', () => {
    const parts = [{ text: 'Invented first part. ' }, { text: 'Invented second part.' }, { inlineData: { mimeType: 'image/png', data: PNG } }];

    expect(told(rowsOf([record('r1', null, 'user', { provenance: 'real_user', message: { role: 'user', parts } })])))
      .toEqual(['prompt|r1|Invented first part. Invented second part.', 'dropped|r1|picture']);
  });

  it('numbers the text parts of one answer, so that two equal parts stay two events', async () => {
    await ingest(write([user('r1', null, 'Invented.'), assistant('r2', 'r1', [{ text: 'yes' }, { text: 'yes' }])]));

    expect(texts()).toEqual(['Invented.', 'yes', 'yes']);
  });

  it('gives an unknown row with the name of its type, never with its content', () => {
    const rows = rowsOf([
      record('r1', null, 'invented_type', { secret: 'Invented content.' }),
      system('r2', 'r1', 'invented_subtype', { secret: 'Invented content.' }),
      assistant('r3', 'r2', [{ inventedBlock: 'Invented content.' }]),
      system('r4', 'r3', 'chat_compression', { compressedHistory: [{ role: 'user', parts: [{ text: 'Invented content.' }] }] }),
    ]);

    expect(told(rows)).toEqual([
      'unknown||invented_type', 'unknown||system.invented_subtype', 'unknown||assistant.inventedBlock',
      'unknown||system.chat_compression',
    ]);
    expect(JSON.stringify(rows)).not.toContain('Invented content.');
  });

  it('counts a line that is no JSON, a row with no uuid and a message with another form as damaged, and goes on', () => {
    const lines = [
      JSON.stringify(user('r1', null, 'Invented one.')), 'Invented text that is no JSON', JSON.stringify({ type: 'user' }), '',
      JSON.stringify(record('r2', 'r1', 'assistant', { message: 7 })), JSON.stringify(user('r3', 'r2', 'Invented two.')),
    ];

    expect(told(rowsOf(`${lines.join('\n')}\n`))).toEqual([
      'prompt|r1|Invented one.', 'unknown||damaged', 'unknown||damaged', 'unknown||damaged', 'prompt|r3|Invented two.',
    ]);
  });

  it('leaves a line that is cut for a later read', async () => {
    const whole = text([user('r1', null, 'Invented one.')]);
    const next = JSON.stringify(answer('r2', 'r1', 'Invented two.'));
    const path = write(`${whole}${next.slice(0, 20)}`);
    await ingest(path);
    expect(texts()).toEqual(['Invented one.']);

    appendFileSync(path, `${next.slice(20)}\n`);
    await ingest(path);

    expect(texts()).toEqual(['Invented one.', 'Invented two.']);
    expect(offsets().files['main']?.offset).toBe(readFileSync(path).length);
  });

  it('reads a file that was written again from its start, and keeps one event for one text', async () => {
    const path = write([user('r1', null, 'Invented one.'), answer('r2', 'r1', 'Invented two.')]);
    await ingest(path);

    writeFileSync(path, text([user('r1', null, 'Invented one.'), answer('r3', 'r1', 'Invented three.')]));
    await ingest(path);

    expect(texts()).toEqual(['Invented one.', 'Invented two.', 'Invented three.']);
  });
});

describe('the branches of a session', () => {
  /** A rewind to the first answer, then a new prompt. */
  const rewound = (): Raw[] => [
    user('r1', null, 'Invented one.'), answer('r2', 'r1', 'Invented answer one.'),
    user('r3', 'r2', 'Invented two.'), answer('r4', 'r3', 'Invented answer two.'),
    system('r5', 'r2', 'rewind'), user('r6', 'r5', 'Invented three.'), answer('r7', 'r6', 'Invented answer three.'),
  ];

  it('marks each row off the present branch as undone, and gives each row one time in file order', async () => {
    await ingest(write(rewound()));

    expect(texts()).toHaveLength(6);
    expect(undone()).toEqual(['Invented two.', 'Invented answer two.']);
  });

  it('reads from the start when a new row does not follow the row before it', async () => {
    const path = write(rewound().slice(0, 4));
    await ingest(path);
    expect(undone()).toEqual([]);

    appendFileSync(path, text(rewound().slice(4)));
    await ingest(path);

    expect(undone()).toEqual(['Invented two.', 'Invented answer two.']);
  });

  it.each(['session_artifact_event', 'session_artifact_snapshot', 'session_sources_snapshot', 'generated_ui_state'])(
    'keeps the present branch at the row before a last row of %s', async subtype => {
      const rows = [user('r1', null, 'Invented one.'), answer('r2', 'r1', 'Invented two.'), system('r3', 'r1', subtype)];
      const path = write(rows);
      await ingest(path);
      expect(undone()).toEqual([]);
      appendFileSync(path, text([user('r4', 'r2', 'Invented three.')]));
      await ingest(path);

      expect(texts()).toHaveLength(3);
      expect(undone()).toEqual([]);
    });

  it.each([
    ['goes back over the lines that are no entry', 3, false],
    ['reads from the start after more such lines than its bound', 200, true],
  ])('%s before a stored place', async (_name, count, fromStart) => {
    const beside = Array.from({ length: count }, (_, at) => system(`s${at}`, 'r1', 'session_artifact_event'));
    const path = write([user('r1', null, 'Invented one.'), answer('r2', 'r1', 'Invented two.'), ...beside]);
    await ingest(path);
    appendFileSync(path, text([user('r4', 'r2', 'Invented three.')]));

    expect(await ingest(path)).toMatchObject({ added: 1, fromStart });
    expect(undone()).toEqual([]);
  });

  it('gives the same batches of rows and places for each slice size', () => {
    const path = write([...rewound(), user('r8', 'r2', 'Invented last.'), answer('r9', 'r8', 'Invented last answer.')]);
    const sliced = (sliceBytes: number) => batchesOf(unwrap(source(path, { maxBytes: 700, sliceBytes }).open(undefined)));
    const whole = sliced(700);

    for (const slice of [1, 250, 500]) {
      expect(JSON.stringify(sliced(slice).batches) === JSON.stringify(whole.batches), `slice of ${slice}`).toBe(true);
    }
    expect(sliced(1).chunks).toBeGreaterThan(whole.chunks);
    expect(whole.batches.length).toBeGreaterThan(2);
  });

  it('writes no file when a stored session is read again from its start with one line in each chunk', async () => {
    const path = write(rewound());
    await ingest(path);
    const before = storedFiles(p, idOf());
    const made = source(path, { sliceBytes: 1 });

    const again = unwrap(await ingestSession(p, { ...made, open: () => made.open(undefined) }, { runner: linearRunner }));

    expect([again.fromStart, again.added, writtenSince(p, idOf(), before)]).toEqual([true, 0, []]);
    expect(undone()).toEqual(['Invented two.', 'Invented answer two.']);
  });

  it('gives a normal read in one chunk, so a new branch is seen before the first write', async () => {
    const path = write(rewound().slice(0, 4));
    await ingest(path);
    appendFileSync(path, text(rewound().slice(4)));

    const chunk = unwrap(unwrap(source(path, { sliceBytes: 1 }).open(offsets())).next());

    expect([chunk.done, chunk.batchGoesOn, chunk.rows.map(row => row.type)])
      .toEqual([true, undefined, ['undone', 'prompt', 'answer']]);
  });

  it.each([['one chunk', {}], ['one line in each chunk', { sliceBytes: 1 }]])(
    'leaves the lines that are added during a read from the start to the next read, with %s', (_name, over) => {
      const first = rewound().slice(0, 4);
      const path = write(first);
      const opened = unwrap(source(path, over).open(undefined));
      appendFileSync(path, text(rewound().slice(4)));

      const { batches } = batchesOf(opened);

      expect([batches.flatMap(batch => batch.rows).length, batches.at(-1)?.files['main']?.offset])
        .toEqual([4, Buffer.byteLength(text(first))]);
    });

  it('takes the rows of a copy as imported, and names the session that it is a copy of', async () => {
    const copy = (value: Raw): Raw => ({ ...value, sessionId: FORK, forkedFrom: { sessionId: SESSION, messageUuid: value['uuid'] } });
    const path = write([
      copy(user('r1', null, 'Invented copied prompt.')),
      { ...answer('r2', 'r1', 'Invented new answer.'), sessionId: FORK, timestamp: LATER },
    ], FORK);

    expect(source(path).session.copyOf).toEqual({ agent: 'qwen-code', nativeId: SESSION });
    expect(read(source(path)).rows.map(row => 'imported' in row && row.imported)).toEqual([true, false]);
  });
});

describe('the head of a session', () => {
  it('has the facts of the first row', () => {
    expect(unwrap(readQwenSession(write(conversation()), key()))).toEqual({
      nativeId: SESSION, cwd: p.root, startedAt: AT, version: '0.35.0', gitBranch: 'main', forkedFrom: null,
    });
  });

  it('also holds for a session in the archive folder', () => {
    expect(readQwenSession(write(conversation(), SESSION, join(chats(), 'archive')), key()).ok).toBe(true);
  });

  it.each([
    ['an empty file', ''],
    ['a first line that is no JSON', 'Invented text\n'],
    ['a first row with no session id', `${JSON.stringify({ uuid: 'r1', cwd: '/invented', timestamp: AT })}\n`],
  ])('is an error for %s', (_name, content) => {
    expect(qwenSource({ file: write(content), key: key() })).toMatchObject({ ok: false });
  });

  it('is an error when the folder is not the one that Qwen Code makes for the folder of the rows', () => {
    const file = write(conversation(), SESSION, chats('-another-project'));

    expect(readQwenSession(file, key())).toEqual({ ok: false, error: expect.objectContaining({ code: 'BAD_INPUT' }) });
  });
});

describe('a file that must not be stored', () => {
  const env = `CARD_PIN=${VALUE}\n`;
  const attached = (path: string, content = env): Raw => record('r1', null, 'user', {
    provenance: 'real_user',
    message: { role: 'user', parts: [
      { text: 'Invented typed prompt.' }, { text: '\n--- Content from referenced files ---' },
      { text: `\nContent from ${path}:\n` }, { text: content }, { text: '\n--- End of content ---' },
    ] },
  });

  it.each(['.env', 'shop/.env'])('leaves no value of an attached file in the store, and keeps the typed text: %s', async path => {
    await ingest(write([attached(path)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([
      `Invented typed prompt.\n--- Content from referenced files ---\nContent from ${path}:\n${LISTED_FILE_DROP}\n--- End of content ---`,
    ]);
  });

  it('keeps a file that is not listed, and no content of a listed one after it', async () => {
    await ingest(write([attached('notes.txt', `Invented note.\n\nContent from .env:\n${env}`)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toEqual([
      'Invented typed prompt.\n--- Content from referenced files ---\nContent from notes.txt:\nInvented note.\n\n' +
      `Content from .env:\n${LISTED_FILE_DROP}\n--- End of content ---`,
    ]);
  });

  it('keeps an attached file that is not listed', async () => {
    await ingest(write([attached('notes.txt', 'Invented note.\n')]));

    expect(texts()[0]).toContain('Content from notes.txt:\nInvented note.\n');
  });

  it.each([
    ['run_shell_command', { command: 'cat .env' }], ['monitor', { command: 'cat .env' }],
    ['read_file', { file_path: '.env' }], ['zoom_image', { file_path: '.env' }],
    ['write_file', { file_path: '.env', content: env }],
    ['edit', { file_path: '.env', old_string: 'SHOP', new_string: env }], ['notebook_edit', { notebook_path: '.env' }],
    ['grep_search', { pattern: 'SHOP', path: '.env' }], ['grep_search', { pattern: 'SHOP', glob: '.env' }],
    ['glob', { pattern: '*', path: '.env' }], ['list_directory', { path: '.env' }],
    ['exec', { code: 'cat .env' }], ['tool_call', { name: 'read_file', arguments: { file_path: '.env' } }],
    // A call that leaves out the path of the table is judged by each of its texts.
    ['read_file', { path: '.env' }],
  ])('leaves no value of the env file in the store for a call of %s', async (tool, args) => {
    await ingest(write([assistant('r1', null, [call('c1', tool, args)]), result('r2', 'r1', 'c1', env)]));

    expect(stored(VALUE)).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  /** A prompt of an editor or of an MCP resource: the typed text and each block are parts of their own. */
  const prompt = (...parts: readonly string[]): Raw =>
    user('r1', null, '', { message: { role: 'user', parts: parts.map(part => ({ text: part })) } });

  it.each([
    ['a listed file', 'file:///invented/shop/.env'],
    ['a listed file with a code in its address', 'file:///invented/shop/%2Eenv'],
    ['an address that can not be decoded', 'file:///invented/shop/%zz'],
  ])('keeps no content of %s that an editor puts into a prompt', async (_name, uri) => {
    await ingest(write([prompt('Typed. ', `File: ${uri}\nshop host is blue-horse`)]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([`Typed. File: ${uri}\n${LISTED_FILE_DROP}`]);
  });

  it('keeps a file of an editor that is not listed, and the text after a listed one', async () => {
    const note = 'File: file:///invented/shop/notes.txt\nInvented note.';

    await ingest(write([prompt(note, 'File: file:///invented/shop/.env\nshop host is blue-horse', ' Typed.')]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([`${note}File: file:///invented/shop/.env\n${LISTED_FILE_DROP} Typed.`]);
  });

  const mark = (side: 'Content from' | 'End of', uri: string): string =>
    `\n--- ${side} MCP resource desk:${uri} [1a2b3c4d] ---\n`;

  it.each(['file:///invented/shop/.env', 'file:///invented/shop/%2Eenv', 'config://invented/.env'])(
    'keeps no content of a listed MCP resource: %s', async uri => {
      await ingest(write([prompt('Typed.', mark('Content from', uri), 'shop host is blue-horse', mark('End of', uri))]));

      expect(stored('blue-horse')).toBe(false);
      expect(texts()).toEqual([`Typed.${mark('Content from', uri)}${LISTED_FILE_DROP}${mark('End of', uri)}`]);
    },
  );

  it('keeps an MCP resource that is not listed', async () => {
    const uri = 'file:///invented/shop/notes.txt';

    await ingest(write([prompt(mark('Content from', uri), 'Invented note.', mark('End of', uri))]));

    expect(texts()).toEqual([`${mark('Content from', uri)}Invented note.${mark('End of', uri)}`]);
  });

  it('drops a read of the file that holds the output of a background command', async () => {
    const saved = `/invented/.qwen/tmp/${'ab'.repeat(32)}/background-shells/s1/shell-bg_1a2b3c4d.output`;
    const ran = (uuid: string, parent: string, callId: string, name: string, output: string): Raw => record(uuid, parent, 'tool_result', {
      message: { role: 'user', parts: [response(callId, name, output)] }, toolCallResult: { callId, status: 'success' },
    });

    await ingest(write([
      assistant('r1', null, [call('c1', 'run_shell_command', { command: 'cat .env', is_background: true })]),
      ran('r2', 'r1', 'c1', 'run_shell_command', `Background shell started.\nid: bg_1a2b3c4d\noutput file: ${saved}`),
      assistant('r3', 'r2', [call('c2', 'read_file', { file_path: saved })]),
      result('r4', 'r3', 'c2', 'shop host is blue-horse'),
    ]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  /** One record with the results of two calls, `c1` and `c2`, which read the named files. */
  const two = (first: string, second: string, parts: readonly Raw[]): Raw[] => [
    assistant('r1', null, [call('c1', 'read_file', { file_path: first }), call('c2', 'read_file', { file_path: second })]),
    record('r2', 'r1', 'tool_result', { message: { role: 'user', parts } }),
  ];
  const one = response('c1', 'read_file', 'One.');
  const other = response('c2', 'read_file', 'Two.');
  const beside: Raw = { text: ' shop host is blue-horse' };

  it('judges text beside a result with the call of the result', async () => {
    await ingest(write([
      assistant('r1', null, [call('c1', 'read_file', { file_path: '.env' })]),
      record('r2', 'r1', 'tool_result', { message: { role: 'user', parts: [response('c1', 'read_file', 'Invented.'), beside] } }),
    ]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts().at(-1)).toBe(LISTED_FILE_DROP);
  });

  it.each([
    ['after the first result', '.env', 'a.ts', [one, beside, other], [LISTED_FILE_DROP, 'Two.']],
    ['before the first result', '.env', 'a.ts', [beside, one, other], [LISTED_FILE_DROP, 'Two.']],
    ['after the last result', 'a.ts', '.env', [one, other, beside], ['One.', LISTED_FILE_DROP]],
    ['after a clean result', 'a.ts', '.env', [one, beside, other], ['One. shop host is blue-horse', LISTED_FILE_DROP]],
  ])('gives the text %s of two to the response before it, and else to the first one', async (_name, a, b, parts, kept) => {
    await ingest(write(two(a, b, parts)));

    expect(texts().slice(-2)).toEqual(kept);
  });

  it('gives the data beside a result to the response before it', () => {
    const picture: Raw = { inlineData: { mimeType: 'image/png', data: PNG } };

    const rows = rowsOf(two('a.png', 'b.ts', [one, picture, other]));

    expect(told(rows).slice(-3)).toEqual(['tool_result|r2:0|One.', 'dropped|r2:0|picture', 'tool_result|r2:1|Two.']);
    expect(rows.flatMap(row => (row.type === 'tool_result' ? [row.callId] : []))).toEqual(['c1', 'c2']);
  });

  it('leaves no output of a background monitor task in the store', async () => {
    const notice = '<task-notification>\n<task-id>t1</task-id>\n<kind>monitor</kind>\n<status>running</status>\n' +
      '<summary>Invented summary.</summary>\n<result>shop host is blue-horse</result>\n</task-notification>';

    await ingest(write([user('r1', null, notice, { subtype: 'notification', provenance: 'system' })]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([notice.replace('shop host is blue-horse', NO_CALL_DROP)]);
  });

  /** The notice of a finished background command, as Qwen Code writes it, around its blocks of output. */
  const shellNotice = (blocks: string): string =>
    '<task-notification>\n<task-id>bg_1a2b3c4d</task-id>\n<kind>shell</kind>\n<status>completed</status>\n' +
    '<summary>Shell command "cat .env" completed.</summary>\n<command>cat .env</command>\n<cwd>/invented</cwd>\n' +
    `<exit-code>0</exit-code>\n${blocks}\n<output-file>/invented/out.txt</output-file>\n</task-notification>`;
  const tail = (truncated: boolean, body: string): string => `<output-tail truncated="${truncated}">${body}</output-tail>`;

  it.each([
    ['of a finished command', tail(false, 'shop host is blue-horse'), tail(false, NO_CALL_DROP)],
    ['of a long output', tail(true, 'shop host is blue-horse'), tail(true, NO_CALL_DROP)],
    [
      'of a failed command, after its error text', `<result>Invented error.</result>\n${tail(false, 'shop host is blue-horse')}`,
      `<result>${NO_CALL_DROP}</output-tail>`,
    ],
    ['that holds the end mark', tail(false, 'first</output-tail>\nshop host is blue-horse'), tail(false, NO_CALL_DROP)],
  ])('keeps no output %s', async (_name, blocks, kept) => {
    await ingest(write([user('r1', null, shellNotice(blocks), { subtype: 'notification', provenance: 'system' })]));

    expect(stored('blue-horse')).toBe(false);
    expect(texts()).toEqual([shellNotice(kept)]);
  });

  it('keeps the result of a subagent in its notice', async () => {
    const notice = '<task-notification>\n<task-id>t1</task-id>\n<status>completed</status>\n' +
      '<result>Invented report.</result>\n</task-notification>';

    await ingest(write([user('r1', null, notice, { subtype: 'notification', provenance: 'system' })]));

    expect(texts()).toEqual([notice]);
  });
});

describe('two calls with no id in one record', () => {
  const bare = (command: string): Raw => ({ functionCall: { name: 'run_shell_command', args: { command } } });

  it('stay two calls, and no one is replaced', async () => {
    await ingest(write([assistant('r1', null, [bare('ls src'), bare('ls docs')])]));

    expect(texts()).toEqual(['{"command":"ls src"}', '{"command":"ls docs"}']);
    expect(new Set(events().map(value => value.tool_use_id)).size).toBe(2);
    expect(side().replaced).toEqual([]);
  });
});

describe('the list of the Qwen Code sessions', () => {
  const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === 'qwen-code') as AgentReader;
  const listed = () => unwrap(reader().list(places(), LIST_LIMITS));
  const only = (): ListedSession => listed().sessions[0] as ListedSession;

  it('gives one session for each file of a session, with its facts', () => {
    write(conversation());
    write([{ ...user('r1', null, 'Invented.'), sessionId: FORK, forkedFrom: { sessionId: SESSION, messageUuid: 'r1' } }], FORK);
    write('{}\n', 'archive-meta', join(chats(), 'archive'));
    writeFileSync(join(chats(), `${SESSION}.ledger.jsonl`), '{}\n');
    writeFileSync(join(chats(), `${SESSION}.cwd.json`), '{}\n');

    const { sessions, limited } = listed();

    expect([limited, sessions.map(session => session.id).toSorted()]).toEqual([false, [SESSION, FORK].toSorted()]);
    const fork = sessions.find(session => session.id === FORK) as ListedSession;
    expect(unwrap(reader().head(fork, key()))).toEqual({ nativeId: FORK, folder: p.root, startedAt: AT, parents: [SESSION] });
    expect(reader().source(fork, key()).ok).toBe(true);
  });

  it('keeps a session that moves to the archive folder, with no new event', async () => {
    const active = write(conversation());
    await ingest(active);
    const before = texts();
    mkdirSync(join(chats(), 'archive'));
    renameSync(active, join(chats(), 'archive', `${SESSION}.jsonl`));

    const session = only();
    const again = unwrap(await ingestSession(p, unwrap(reader().source(session, key())), { runner: linearRunner }));

    expect([session.id, again.sessionId, texts()]).toEqual([SESSION, idOf(), before]);
    expect(undone()).toEqual([]);
  });

  it('takes a session that is in both folders one time, from the folder of the present sessions', () => {
    const active = write(conversation());
    write(conversation(), SESSION, join(chats(), 'archive'));

    expect(listed().sessions.map(session => session.files.map(file => file.path))).toEqual([[realpathSync(active)]]);
  });

  it('keeps two files of one id in two projects apart', () => {
    write(conversation());
    write(conversation(), SESSION, chats('-another-project'));

    expect(new Set(listed().sessions.map(session => session.id)).size).toBe(2);
  });

  it('takes no file or folder that is a link below the place, and reads no linked file', () => {
    const outside = join(folder, `${SESSION}.jsonl`);
    writeFileSync(outside, text(conversation()));
    mkdirSync(chats(), { recursive: true });
    symlinkSync(outside, join(chats(), `${SESSION}.jsonl`));
    write(conversation(), FORK, join(folder, 'elsewhere', 'chats'));
    symlinkSync(join(folder, 'elsewhere'), join(folder, 'projects', '-linked'));

    expect(listed().sessions).toEqual([]);
    expect(qwenSource({ file: join(chats(), `${SESSION}.jsonl`), key: key() }))
      .toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });
});

describe('a call and its result in two slices', () => {
  /** Each step as one record of the chain, after the record before it. */
  const row = (step: SplitStep, n: number): Raw => {
    const uuid = `r${n}`;
    const parent = `r${n - 1}`;
    if (step.kind === 'say') return user(uuid, n === 0 ? null : parent, step.text);
    if (step.kind === 'call') return assistant(uuid, parent, [call(step.id, 'read_file', { file_path: step.path })]);
    return result(uuid, parent, step.id, step.output);
  };

  it.each(SPLIT_CASES)('keeps no listed text and no masked value with %i prompts between and slices of %i bytes', async (between, slice) => {
    const file = write(splitSteps(between).map(row));

    expect(await storeInSlices(p, sliceBytes => source(file, { sliceBytes }), slice)).toEqual(KEPT_NOTHING);
  });
});

describe('a value that nests very deep', () => {
  const ran = (parts: readonly Raw[]): string => text([
    user('r1', null, 'Invented prompt before.'), assistant('r2', 'r1', parts),
    result('r3', 'r2', 'c1', 'Invented result.'), user('r4', 'r3', 'Invented prompt after.'),
  ]);

  it('drops a deep call and its result, and stores each other text', async () => {
    await ingest(write(withDeep(ran([call('c1', 'read_file', { file_path: 'notes.md', extra: DEEP })]))));

    expect(texts()).toEqual(['Invented prompt before.', LISTED_FILE_DROP, 'Invented prompt after.']);
    expect([stored(DEEP_TEXT), stored('Invented result.')]).toEqual([false, false]);
  });

  it('stores the marker for a deep result', async () => {
    const rows = [
      user('r1', null, 'Invented prompt before.'), assistant('r2', 'r1', [call('c1', 'run_shell_command', { command: 'ls' })]),
      result('r3', 'r2', 'c1', DEEP), user('r4', 'r3', 'Invented prompt after.'),
    ];

    await ingest(write(withDeep(text(rows))));

    expect(texts()).toEqual(['Invented prompt before.', '{"command":"ls"}', LISTED_FILE_DROP, 'Invented prompt after.']);
    expect(stored(DEEP_TEXT)).toBe(false);
  });
});
