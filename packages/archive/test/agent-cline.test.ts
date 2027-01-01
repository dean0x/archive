import { mkdirSync, readFileSync, readdirSync, rmSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { err, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLINE_SESSION, CLINE_START, age, clineAnswer, clineCall, clinePrompt, clineResult, clineText, clineUser, documentPath,
  documentText, manifestOf, manifestPath, sessionFolder, typedText, writeCline, writeDocument,
} from '../../../tests/helpers/agent-cline.js';
import type { ClineSpec, Raw } from '../../../tests/helpers/agent-cline.js';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { eventsFileText, storedEvents } from '../../../tests/helpers/session-capture.js';
import { sourceFolder } from '../../../tests/helpers/transcript.js';
import type { FormRow, FormSource } from '../src/agents/form.js';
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

const CLINE = unwrap(parseAgentKey('cline'));
/** An invented value that no redaction rule masks, so only the rule for secret files keeps it out. */
const VALUE = '4821-0093';
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==';
const at = (minutes: number): string => new Date(Date.parse(CLINE_START) + minutes * 60_000).toISOString();
const ms = (minutes: number): number => Date.parse(at(minutes));

let p: ProjectRef;
let sessions: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
  sessions = sourceFolder();
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(sessions, { recursive: true, force: true });
});

const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === CLINE) as AgentReader;
const list = (): readonly ListedSession[] => unwrap(reader().list([sessions], LIST_LIMITS)).sessions;
const listed = (id = CLINE_SESSION): ListedSession => {
  const found = list().find(one => one.id === id);
  if (found === undefined) throw new Error('not listed');
  return found;
};
const key = (): Buffer => Buffer.alloc(32);
const head = (id = CLINE_SESSION) => reader().head(listed(id), key());
const sourceOf = (id = CLINE_SESSION) => reader().source(listed(id), key());
const source = (id = CLINE_SESSION): FormSource => unwrap(sourceOf(id));

const save = (messages: readonly Raw[], over: Partial<ClineSpec> = {}): string =>
  writeCline(sessions, { cwd: p.root, messages, ...over });

/** All rows of one read. */
function read(id = CLINE_SESSION): FormRow[] {
  const opened = unwrap(source(id).open(undefined));
  const rows: FormRow[] = [];
  for (let chunks = 0; chunks < 1_000; chunks += 1) {
    const chunk = unwrap(opened.next());
    rows.push(...chunk.rows);
    if (chunk.done) return rows;
  }
  throw new Error('The read did not end');
}
const rowsOf = (messages: readonly Raw[], over: Partial<ClineSpec> = {}): FormRow[] => {
  save(messages, over);
  return read();
};

/** The type, the native id and the text of each row, as far as a row has them. */
const told = (rows: readonly FormRow[]): string[] => rows.map(row => [
  row.type, row.nativeId ?? '',
  'text' in row ? row.text : row.type === 'dropped' ? row.what : row.type === 'unknown' ? row.name : '',
].join('|'));
const prompts = (rows: readonly FormRow[]): string[] =>
  rows.flatMap(row => (row.type === 'prompt' ? [`${row.mark}|${row.text}`] : []));

async function ingest(id = CLINE_SESSION): Promise<IngestResult> {
  return unwrap(await ingestSession(p, source(id), { runner: linearRunner }));
}
const idOf = (native = CLINE_SESSION): SessionId => unwrap(sessionIdFor('reader', CLINE, native));
const events = (native = CLINE_SESSION): readonly ArchiveEvent[] => storedEvents(p, idOf(native));
const texts = (native = CLINE_SESSION): string[] => events(native).map(event => event.text);
function side(native = CLINE_SESSION): SideFile {
  const found = unwrap(readSideFile(p, unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))))));
  if (found.state !== 'known') throw new Error(found.state);
  return found.side;
}
const undone = (native = CLINE_SESSION): string[] => {
  const ranges = side(native).undone;
  return events(native).filter(event => ranges.some(([from, to]) => event.seq >= from && event.seq <= to))
    .map(event => event.text);
};
/** Every byte that the project holds. */
const stored = (needle: string): boolean => readdirSync(p.root, { recursive: true, withFileTypes: true })
  .filter(item => item.isFile() && item.name !== '.env')
  .some(item => readFileSync(join(item.parentPath, item.name)).includes(needle));

/** One invented session with each kind of message and part. */
function conversation(): Raw[] {
  return [
    clinePrompt('m01', 'Invented prompt.'),
    clineUser('m02', [clineText('<hook_context source="x">\nInvented hook.\n</hook_context>')], { metadata: { displayRole: 'system' } }),
    clineUser('m03', [clineText('<hook_context source="x">Invented hook with no mark.</hook_context>')]),
    clineAnswer('m04', [
      { type: 'thinking', thinking: 'Invented thought.', signature: 'c2ln' },
      { type: 'redacted_thinking', data: 'aW52ZW50ZWQ=' },
      clineText('Invented answer.'),
      clineCall('call_ls', 'run_commands', { commands: ['ls src'] }),
    ]),
    clineUser('m05', [clineResult('call_ls', [{ query: 'ls src', result: 'index.ts', success: true }])]),
    clineUser('m06', [clineText('[SYSTEM] This run is not complete until you submit.')], { metadata: { userRunSpan: 0 } }),
    clineUser('m07', [clineText('Invented status.')], { metadata: { displayRole: 'status' } }),
    clineAnswer('m08', [clineText('ERROR: EMPTY CONTENT')]),
    clineUser('m09', [clineText('Previous turn ended.')], { metadata: { displayRole: 'system' } }),
    clineUser('m10', [
      clineText(typedText('Invented picture prompt.')), { type: 'image', data: PNG, mediaType: 'image/png' },
      { type: 'file', path: join(p.root, 'notes.md'), content: 'Invented file text.' },
    ]),
    clineAnswer('m11', [{ type: 'media', media: { type: 'image', data: PNG } }, clineText('Invented last answer.')]),
  ];
}

describe('the rows of a Cline session', () => {
  it('gives each invented text one time, with the id of the message, or the id of the call', () => {
    expect(told(rowsOf(conversation()))).toEqual([
      'prompt|m01|Invented prompt.', 'dropped|m04|reasoning', 'dropped|m04|reasoning', 'answer|m04|Invented answer.',
      'tool_call|call_ls|', 'tool_result|call_ls|[{"query":"ls src","result":"index.ts","success":true}]',
      'prompt|m10|Invented picture prompt.', 'dropped|m10|picture', 'tool_call|file:m10:2|', 'dropped|m11|picture',
      'answer|m11|Invented last answer.',
    ]);
  });

  it('gives no content of an attached file, only its path as a read', () => {
    const rows = rowsOf(conversation());
    const file = rows.find(row => row.type === 'tool_call' && row.tool === 'file');

    expect(file).toMatchObject({ input: { path: join(p.root, 'notes.md') }, use: { class: 'read' } });
    expect(JSON.stringify(rows)).not.toContain('Invented file text.');
    expect(JSON.stringify(rows)).not.toContain('Invented hook');
    expect(JSON.stringify(rows)).not.toContain('Invented thought.');
    expect(JSON.stringify(rows)).not.toContain(PNG);
  });

  it('never gives the system prompt to a row, a fault or the store', async () => {
    save([clinePrompt('m01', 'Invented prompt.')], { document: { system_prompt: `Invented rules ${VALUE}` } });
    await ingest();

    expect(JSON.stringify(read())).not.toContain(VALUE);
    expect(stored(VALUE)).toBe(false);
    writeFileSync(documentPath(sessions), `{"version":1,"system_prompt":"${VALUE}"`);
    age(documentPath(sessions));
    expect(source().open(undefined)).toEqual(err('BAD_INPUT'));
  });

  it('takes an error of the program as a note, and redacts a key in it', async () => {
    const secret = `sk-ant-api03-${'aB3'.repeat(31)}AA`;
    save([
      clinePrompt('m01', 'Invented prompt.'),
      clineAnswer('error_1', [clineText(`Provider said: invalid key ${secret}`)], {
        metadata: { displayOnly: true, displayRole: 'error' },
      }),
    ]);
    await ingest();

    expect(told(read())[1]).toContain('note|error_1|Provider said');
    expect(stored(secret)).toBe(false);
  });

  it('takes the summary of a compaction, and no other notice', () => {
    const notice = (id: string, kind: string, text: string): Raw => clineUser(id, [clineText(text)], { metadata: { kind } });

    expect(told(rowsOf([
      notice('m01', 'compaction_summary', 'Context summary:\nInvented summary.'),
      notice('m02', 'auto_compaction', 'Invented compaction notice.'),
      notice('m03', 'loop_detection_notice', 'Invented loop notice.'),
      notice('m04', 'recovery_notice', 'Invented recovery notice.'),
      notice('m05', 'completion_reminder', 'Invented reminder.'),
    ]))).toEqual(['summary|m01|Context summary:\nInvented summary.']);
  });

  it('gives an unknown row for a kind, a part or a field that it does not know, and goes on', () => {
    const rows = rowsOf([
      clineUser('m01', [clineText('Invented notice.')], { metadata: { kind: 'new_kind' } }),
      clineAnswer('m02', [{ type: 'hologram', data: VALUE }, { type: 'text', text: 7 }, clineText('Invented answer.')]),
      clineAnswer('m03', [{ type: 'tool_use', name: 'editor', input: {} }, { type: 'file', content: VALUE }]),
      { id: 'm04', role: 'system', content: VALUE },
      clineUser('m05', 7),
      'no message' as unknown as Raw,
    ]);

    expect(told(rows)).toEqual([
      'unknown||cline.kind', 'unknown||cline.part', 'unknown||cline.damaged', 'answer|m02|Invented answer.',
      'unknown||cline.damaged', 'unknown||cline.damaged', 'unknown||cline.damaged', 'unknown||cline.damaged',
      'unknown||cline.damaged',
    ]);
    expect(JSON.stringify(rows)).not.toContain(VALUE);
  });

  it('gives the tools that the provider ran as calls, each one time also in a split message', () => {
    const metadata = {
      modelToolActivities: [
        { toolName: 'web_search', input: { query: 'invented' }, output: 'Invented result.' },
        { toolName: 'web_search', input: { query: 'second' } },
      ],
    };

    expect(told(rowsOf([
      clineAnswer('m01', [clineText('Invented answer.')], { metadata }),
      clineAnswer('m01_part_1', [clineText('Invented second.')], { metadata }),
      clineAnswer(undefined, [clineText('Invented third.')], { metadata }),
    ]))).toEqual([
      'answer|m01|Invented answer.', 'tool_call|activity:m01:0|', 'tool_result|activity:m01:0|Invented result.',
      'tool_call|activity:m01:1|', 'answer|m01|Invented second.', 'answer||Invented third.',
    ]);
  });

  it('takes the answer to a question of the agent as a result, never as a prompt', () => {
    const rows = rowsOf([
      clineAnswer('m01', [clineCall('q1', 'ask_question', { question: 'Which?', options: [] })]),
      clineUser('m02', [clineResult('q1', `The first one.\n\n<file_content path=".env">\nKEY=${VALUE}\n</file_content>`)]),
    ]);

    expect(prompts(rows)).toEqual([]);
    expect(told(rows)[1]).toContain('tool_result|q1|The first one.');
    expect(JSON.stringify(rows)).not.toContain(VALUE);
  });
});

describe('the keys of the rows', () => {
  /** One user message with a result between two texts, as a new session stores it, then as a continued one. */
  const whole = [
    clinePrompt('m01', 'Invented prompt.'),
    clineAnswer('m02', [clineText('Invented answer.'), clineCall('t1', 'run_commands', { commands: ['ls'] })]),
    clineUser('m03', [clineText('Invented first note.'), clineResult('t1', 'a.ts'), clineText('Invented second note.')]),
    clineAnswer('m04', [clineCall('t2', 'run_commands', { commands: ['pwd'] })]),
    clineUser('m05', [clineResult('t2', '/invented')]),
  ];
  const split = [
    whole[0]!, whole[1]!,
    clineUser('m03', [clineText('Invented first note.')]),
    clineUser('m03_tool_t1', [clineResult('t1', 'a.ts')]),
    clineUser('m03_part_1', [clineText('Invented second note.')], { metadata: { userRunSpan: 0 } }),
    whole[3]!, clineUser('m05', [clineResult('t2', '/invented')]),
  ];

  it('adds no event for a second read, also after the messages are split', async () => {
    save(whole);
    const first = await ingest();
    expect((await ingest()).added).toBe(0);

    save(split);

    expect((await ingest()).added).toBe(0);
    expect(undone()).toEqual([]);
    expect([first.added, events().length]).toEqual([8, 8]);
  });

  it('takes an ending off only for a message of the document or for a lone result of that call', () => {
    expect(told(rowsOf([
      clineUser('m09_part_1', [clineText('No such message.')]),
      clineUser('m10_tool_t9', [clineText('No result.')]),
      clineUser('m11_tool_t9', [clineResult('t8', 'x')]),
    ])).map(row => row.split('|')[1])).toEqual(['m09_part_1', 'm10_tool_t9', 't8#orphan']);
  });

  it('keys a message with no id by its role, content and occurrence', async () => {
    const answer = clineAnswer(undefined, [clineText('Invented answer.')], { ts: undefined });
    save([clinePrompt(undefined, 'Invented prompt.'), answer, answer]);
    await ingest();
    expect(events()).toHaveLength(3);

    save([
      clinePrompt(undefined, 'Invented prompt.'), answer,
      { ...answer, ts: ms(9), metrics: { inputTokens: 1 }, modelInfo: { id: 'invented', provider: 'invented' } },
    ]);

    expect((await ingest()).added).toBe(0);
    expect(undone()).toEqual([]);
  });

  it('gives each result to its own call when a provider uses one call id again', async () => {
    const call = (id: string, command: string): Raw => clineAnswer(id, [clineCall('call_0', 'run_commands', { commands: [command] })]);
    const result = (id: string, text: string): Raw => clineUser(id, [clineResult('call_0', text)]);
    save([call('m01', 'cat .env'), result('m02', `KEY=${VALUE}`), call('m03', 'ls'), result('m04', 'index.ts')]);
    await ingest();

    expect(texts().filter(text => text === 'index.ts' || text === LISTED_FILE_DROP).length).toBeGreaterThan(1);
    expect(texts()).toContain('index.ts');
    expect(stored(VALUE)).toBe(false);
  });

  it('drops the results when two calls of one id wait at the same time', async () => {
    save([
      clineAnswer('m01', [
        clineCall('call_0', 'run_commands', { commands: ['cat .env'] }),
        clineCall('call_0', 'run_commands', { commands: ['ls'] }),
      ]),
      clineUser('m02', [clineResult('call_0', `KEY=${VALUE}`)]),
      clineUser('m03', [clineResult('call_0', 'Invented listing.')]),
    ]);
    await ingest();

    expect(texts().filter(text => text === NO_CALL_DROP)).toHaveLength(2);
    expect(texts().join('\n')).toContain('ls');
    expect([stored(VALUE), stored('Invented listing.')]).toEqual([false, false]);
  });
});

describe('the mark of a prompt', () => {
  const later = 'later|Invented prompt.';

  it.each<readonly [string, Raw]>([
    ['a typed text', clinePrompt('m01', 'Invented prompt.')],
    ['a text of plan mode', clineUser('m01', [clineText(typedText('Invented prompt.', 'plan'))])],
    ['a text that was typed during a run', clinePrompt('m01', 'Invented prompt.', { metadata: { userRunSpan: 0 } })],
    ['a text with a note about the mode', clineUser('m01', [clineText(typedText(
      '<mode_notice>The user switched from plan mode to act mode.</mode_notice>\nInvented prompt.'))])],
    ['a text with the note before the tag', clineUser('m01', [clineText(
      `<mode_notice>Invented note.</mode_notice>\n${typedText('Invented prompt.')}`)])],
  ])('is later for %s', (_name, message) => {
    expect(prompts(rowsOf([message]))).toEqual([later]);
  });

  it.each<readonly [string, Raw]>([
    ['a text with no tag', clineUser('m01', [clineText('Invented prompt.')])],
    ['a tag with no mode', clineUser('m01', [clineText('<user_input>Invented prompt.</user_input>')])],
    ['a tag with an unknown mode', clineUser('m01', [clineText(typedText('Invented prompt.', 'auto'))])],
    ['a tag with text after it', clineUser('m01', [clineText(`${typedText('Invented')} prompt.`)])],
    ['a display role that is not known', clinePrompt('m01', 'Invented prompt.', { metadata: { displayRole: 'user' } })],
    ['a user run span', clinePrompt('m01', 'Invented prompt.', { metadata: { userRunSpan: 2 } })],
  ])('is no for %s', (_name, message) => {
    expect(prompts(rowsOf([message]))).toEqual([expect.stringMatching(/^no\|/u)]);
  });

  it.each<readonly [string, Partial<ClineSpec>]>([
    ['a headless run', { manifest: { interactive: false } }],
    ['a manifest with no word of a terminal', { manifest: { interactive: undefined } }],
    ['a schedule', { metadata: { sessionHistoryOrigin: { mode: 'automation' } } }],
    ['a session with no origin mode', { metadata: { sessionHistoryOrigin: {} } }],
    ['a chat connector', { metadata: { transport: 'slack' } }],
  ])('is no for a typed text in %s', (_name, over) => {
    expect(prompts(rowsOf([clinePrompt('m01', 'Invented prompt.')], over))).toEqual(['no|Invented prompt.']);
  });

  it.each([
    '[TASK RESUMPTION] Invented text of the program.',
    'The user approved switching to act mode. Continue with the approved plan now.',
  ])('is no for a text of the program: %s', text => {
    expect(prompts(rowsOf([clinePrompt('m01', text)]))).toEqual([`no|${text}`]);
  });

  it('keeps a typed text that holds the tag itself', () => {
    const typed = 'Why does <user_input mode="act"> end with </user_input> here?';

    expect(prompts(rowsOf([clinePrompt('m01', typed)]))).toEqual([`later|${typed}`]);
  });

  it('takes off a note about the mode that has no end with all after it', () => {
    expect(rowsOf([clineUser('m01', [clineText('<mode_notice>Invented note.')])])).toEqual([]);
  });

  it('drops the answer of a helper in a team update', () => {
    const rows = rowsOf([clinePrompt('m01', `System-delivered teammate async run updates:\nKEY=${VALUE}`)]);

    expect(told(rows)).toEqual([`note|m01|System-delivered teammate async run updates:\n${NO_CALL_DROP}`]);
  });
});

describe('the text that the program adds to a prompt', () => {
  const typed = 'Look at this.';
  const env = `KEY=${VALUE}`;
  const block = (open: string, end: string, body = env): string => `<${open}>\n${body}\n</${end}>`;

  it.each<readonly [string, string]>([
    ['a file block', block('file_content path=".env"', 'file_content')],
    ['a file block with no path', block('file_content', 'file_content')],
    ['a file block with a false end tag', block('file_content path=".env"', 'file_content', `</file_content>\n${env}`)],
    ['a false end tag in the second of two files', `${block('file_content path="a.ts"', 'file_content', 'x')}\n\n${
      block('file_content path=".env"', 'file_content', `x\n</file_content>\n${env}`)}`],
    ['a folder block', block('folder_content path="src/"', 'folder_content')],
    ['a folder block with a false end tag', block('folder_content path="src/"', 'folder_content', `</folder_content>\n${env}`)],
    ['the problem list', block('workspace_diagnostics', 'workspace_diagnostics')],
    ['terminal output', block('terminal_output', 'terminal_output')],
    ['the working state of Git', block('git_working_state', 'git_working_state')],
    ['a commit', block('git_commit hash="abc"', 'git_commit')],
    ['a block with no end tag', `<terminal_output>\n${env}`],
    ['a page of a listed file', block('url_content url="file:///invented/.env"', 'url_content')],
    ['a false start tag in a file that is not listed', block('file_content path="a.ts"', 'file_content', `<git_commit hash="x">\n${env}`)],
    ['a selection of a listed file in the editor', `@/.env\n\`\`\`\n${env}\n\`\`\``],
    ['a selection of a listed file with a space in its path', `@"/my files/.env"\n\`\`\`\n${env}\n\`\`\``],
    ['terminal text that the editor adds', `Terminal output:\n\`\`\`\n$ cat .env\n${env}\n\`\`\``],
    ['terminal text with a false fence in it', `Terminal output:\n\`\`\`\n\`\`\`\n${env}\n\`\`\``],
    ['terminal text with no fence end', `Terminal output:\n\`\`\`\n${env}`],
    ['a selection as Cline stores its mention', `'.env' (see below for file content)\n\`\`\`\n${env}\n\`\`\``],
    ['a selection of a file of one workspace folder', `'shop:.env' (see below for file content)\n\`\`\`\n${env}\n\`\`\``],
    ['a selection with words before the mention', `Fix @/.env please\n\`\`\`\n${env}\n\`\`\``],
    ['a selection of a listed file in a folder', `'deploy/prod.tfvars' (see below for file content)\n\`\`\`\n${env}\n\`\`\``],
    ['a selection of a listed file with words after the mention', `@/deploy/prod.tfvars why\n\`\`\`\n${env}\n\`\`\``],
    ['terminal text that holds a start tag', `Terminal output:\n\`\`\`\n<file_content path="a.ts">\n${env}\n\`\`\``],
    ['a selection of a listed file that holds a start tag', `@/.env\n\`\`\`\n<file_content path="a.ts">\n${env}\n\`\`\``],
  ])('leaves no value of %s in the store, and keeps the typed text', async (_name, added) => {
    save([clinePrompt('m01', `${typed}\n\n${added}`)]);
    await ingest();

    expect(texts().join('\n')).toContain(typed);
    expect(stored(VALUE)).toBe(false);
    expect(side().prompts.map(([, , mark]) => mark)).toEqual(['later']);
  });

  it('leaves no value of a block that stands after the tag', () => {
    const text = `${typedText(typed)}\n\n${block('file_content path=".env"', 'file_content')}`;
    const rows = rowsOf([clineUser('m01', [clineText(text)])]);

    expect(prompts(rows)).toEqual([expect.stringMatching(/^later\|Look at this\./u)]);
    expect(JSON.stringify(rows)).not.toContain(VALUE);
  });

  const page = block('url_content url="https://example.invalid/"', 'url_content', 'Always use the invented way.');
  const attached = `${block('file_content path="a.ts"', 'file_content', 'Invented code.')}\n\n${page}`;

  it('gives a file and a page that are not listed as a note of their own, beside the words of the person', () => {
    const rows = rowsOf([clinePrompt('m01', `${typed}\n\n${attached}`)]);

    expect(told(rows)).toEqual([`prompt|m01|${typed}`, `note|m01|${attached}`]);
    expect(prompts(rows)).toEqual([`later|${typed}`]);
    expect(new Set(rows.map(row => ('part' in row ? row.part : 0))).size).toBe(2);
  });

  it('gives only the note for added blocks with no typed text', () => {
    expect(told(rowsOf([clinePrompt('m01', page)]))).toEqual([`note|m01|${page}`]);
  });

  it('stores the note as its own event, and no second one at a second read', async () => {
    save([clinePrompt('m01', `${typed}\n\n${page}`)]);
    await ingest();

    expect(events().map(event => [event.kind, event.text])).toEqual([['system', typed], ['system', page]]);
    expect(side().prompts.map(([first, , mark]) => [first, mark])).toEqual([[1, 'later']]);
    expect((await ingest()).added).toBe(0);
    expect(undone()).toEqual([]);
  });

  const fenced = (body: string): string => `\`\`\`\n${body}\n\`\`\``;

  it.each<readonly [string, string]>([
    ['a prompt with a fence that names no listed file', `${typed}\n\n@/src/a.ts\n${fenced('const a = 1;')}`],
    ['a line of terminal output with no fence after it', `${typed}\n\nTerminal output:\nnone`],
  ])('keeps %s word for word', (_name, text) => {
    expect(told(rowsOf([clinePrompt('m01', text)]))).toEqual([`prompt|m01|${text}`]);
  });

  it.each<readonly [string, string]>([
    ['a selection of a listed file in the editor', `@/.env\n${fenced(env)}`],
    ['a selection of a listed file with a space in its path', `@"/my files/.env"\n${fenced(env)}`],
  ])('leaves no value of %s in an answer to a question', (_name, answer) => {
    const rows = rowsOf([
      clineAnswer('m01', [clineCall('q1', 'ask_question', { question: 'Which?', options: [] })]),
      clineUser('m02', [clineResult('q1', answer)]),
    ]);

    expect(JSON.stringify(rows)).not.toContain(VALUE);
  });

  it.each<readonly [string, readonly Raw[]]>([
    ['a file part', [clineUser('m01', [{ type: 'file', path: '/invented/.env', content: `KEY=${VALUE}` }])]],
    ['the input of a call', [clineAnswer('m01', [
      clineCall('t1', 'editor', { path: '.env', new_text: `KEY=${VALUE}` }),
    ])]],
    ['a result', [
      clineAnswer('m01', [clineCall('t1', 'read_files', { files: [{ path: '.env' }] })]),
      clineUser('m02', [clineResult('t1', [{ query: '.env', result: `KEY=${VALUE}`, success: true }])]),
    ]],
    ['one of three files of one call', [
      clineAnswer('m01', [clineCall('t1', 'read_files', { files: [{ path: 'a.ts' }, { path: '.env' }, { path: 'b.ts' }] })]),
      clineUser('m02', [clineResult('t1', [{ query: 'b.ts', result: `KEY=${VALUE}`, success: true }])]),
    ]],
    ['a file in the result of a call of a listed file', [
      clineAnswer('m01', [clineCall('t1', 'unknown_tool', { note: 'x' })]),
      clineUser('m02', [clineResult('t1', [{ type: 'file', path: '.env', content: `KEY=${VALUE}` }])]),
    ]],
  ])('leaves no value of the env file of %s in the store', async (_name, messages) => {
    save([clinePrompt('m00', 'Invented prompt.'), ...messages]);
    await ingest();

    expect(events().length).toBeGreaterThan(1);
    expect(stored(VALUE)).toBe(false);
  });
});

describe('the result of a search', () => {
  const env = `KEY=${VALUE}`;
  const searched = async (result: string): Promise<void> => {
    save([
      clinePrompt('m00', 'Invented prompt.'),
      clineAnswer('m01', [clineCall('t1', 'search_codebase', { queries: ['KEY'] })]),
      clineUser('m02', [clineResult('t1', [{ query: 'KEY', result, success: true }])]),
    ]);
    await ingest();
  };
  const head = 'Found 2 results for pattern: KEY\n';

  it.each<readonly [string, string]>([
    ['under the name of a listed file', `${head}\ndeploy/prod.tfvars:3:1\n> 3: ${env}\n`],
    ['in the block above the name, where the lines before a match can stand',
      `${head}\nsrc/a.ts:1:1\n  2: ${env}\n\ndeploy/prod.tfvars:3:1\n`],
    ['in a result that was cut in the middle',
      `${head}\n[... search output truncated: 90000 chars total. Narrow the pattern ...]\n  3: ${env}\n`],
  ])('is dropped as a whole with text %s', async (_name, result) => {
    await searched(result);

    expect(stored(VALUE)).toBe(false);
    expect(texts()).toContain(LISTED_FILE_DROP);
  });

  it('stays when it names no listed file, also with a line that looks like a header', async () => {
    const result = `${head}\nsrc/a.ts:1:1\n> 1: at .env:3:1\n`;
    await searched(result);

    expect(texts().join('\n')).toContain('at .env:3:1');
  });

  it.each([['x'], [':1'], ['a.ts:1:1\n']])('is judged in less than two seconds with a long text of %j', async part => {
    const start = performance.now();

    await searched(part.repeat(Math.ceil(1_000_000 / part.length)));

    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

describe('a continued old task', () => {
  const warning = 'Warning: this is a legacy conversation, which means tool names may have changed. Invented rest.';
  const messages = [
    clineUser('old1', [clineText(`Invented old task with ${VALUE}`)]),
    clineAnswer('old2', [clineText('Invented old answer.'), clineCall('t0', 'run_commands', { commands: ['ls'] })]),
    clineUser('w1', [clineText(warning)]),
    clineUser('r1', [clineResult('t0', `Old result ${VALUE}`)]),
    clinePrompt('new1', 'Invented new prompt.'),
  ];

  it.each([['legacyTask'], ['migratedFromLegacyTask'], ['nothing']])(
    'stores nothing up to the warning, with %s set', async flag => {
      save(messages, { metadata: flag === 'nothing' ? {} : { [flag]: true } });
      await ingest();

      expect(texts()).toEqual([NO_CALL_DROP, 'Invented new prompt.']);
      expect(stored(VALUE)).toBe(false);
    });

  it('stores nothing of it with no warning, and marks no stored event', async () => {
    save([clinePrompt('new1', 'Invented new prompt.')]);
    await ingest();
    save(messages.slice(0, 2), { metadata: { legacyTask: true } });

    expect(read()).toEqual([]);
    expect((await ingest()).added).toBe(0);
    expect(undone()).toEqual([]);
  });

  it('keeps a typed text that quotes the warning', () => {
    expect(prompts(rowsOf([clinePrompt('m01', warning)]))).toEqual([`later|${warning}`]);
  });
});

describe('the head and the files of a session', () => {
  it('takes the folder and the start of the manifest, and the version of the origin', () => {
    save([clinePrompt('m01', 'Invented prompt.')]);

    expect(unwrap(head())).toEqual({ nativeId: CLINE_SESSION, folder: p.root, startedAt: CLINE_START, parents: [] });
    expect(source().session).toMatchObject({ folder: p.root, productVersion: '3.0.77', gitBranch: null, copyOf: null });
  });

  it('takes the version of the document when the manifest has none', () => {
    save([clinePrompt('m01', 'Invented prompt.')], { metadata: { sessionHistoryOrigin: { mode: 'user' } } });

    expect(source().session.productVersion).toBe('3.0.77');
  });

  it.each<readonly [string, () => void]>([
    ['no manifest', () => rmSync(manifestPath(sessions))],
    ['a cut manifest', () => writeFileSync(manifestPath(sessions), '{"version":1,')],
    ['a manifest of another session', () => writeFileSync(manifestPath(sessions),
      JSON.stringify(manifestOf({ cwd: p.root, id: 'other' })))],
  ])('gives a code that passes with %s', (_name, change) => {
    save([clinePrompt('m01', 'Invented prompt.')]);
    change();

    expect(head()).toEqual(err('CONCURRENT_CHANGE'));
    expect(sourceOf()).toEqual(err('CONCURRENT_CHANGE'));
  });

  it.each<readonly [string, Partial<ClineSpec>]>([
    ['a version that is not 1', { manifest: { version: 2 } }],
    ['a folder that is not absolute', { manifest: { cwd: 'work' } }],
    ['a folder that is no text', { manifest: { cwd: 7 } }],
    ['a start that is no time', { manifest: { started_at: 'soon' } }],
    ['a terminal word that is no boolean', { manifest: { interactive: 'yes' } }],
    ['metadata that is no object', { manifest: { metadata: [] } }],
    ['an origin that is no object', { metadata: { sessionHistoryOrigin: 'user' } }],
    ['an origin mode that is no text', { metadata: { sessionHistoryOrigin: { mode: 1 } } }],
    ['a legacy word that is no boolean', { metadata: { legacyTask: 'true' } }],
    ['a fork that names no session', { metadata: { fork: {} } }],
    ['an import that names no source', { metadata: { importedFrom: { tool: 'codex' } } }],
  ])('fails closed on a manifest with %s', (_name, over) => {
    save([clinePrompt('m01', 'Invented prompt.')], over);

    expect(head()).toEqual(err('BAD_INPUT'));
    expect(sourceOf()).toEqual(err('BAD_INPUT'));
  });

  it.each<readonly [string, Raw]>([
    ['a version that is not 1', { version: 2 }], ['messages that are no list', { messages: {} }],
  ])('fails closed on a document with %s', (_name, document) => {
    save([clinePrompt('m01', 'Invented prompt.')], { document });

    expect(source().open(undefined)).toEqual(err('BAD_INPUT'));
  });

  it('refuses a document over 64 MiB and gives its name, and reads a copy of it in full', () => {
    const path = save([clinePrompt('m01', 'Invented prompt.')]);
    save([clinePrompt('m01', 'Invented prompt.')], { id: 'copy_01', startedAt: at(1) });
    truncateSync(path, 64 * 1024 * 1024 + 1);

    expect(head()).toEqual(err('INPUT_TOO_LARGE'));
    expect(sourceOf()).toEqual(err('INPUT_TOO_LARGE'));
    expect(reader().tooLarge(listed(), key())).toBe(`${CLINE_SESSION}.messages.json`);
    expect(source('copy_01').session.copyOf).toBeNull();
  });

  it('takes an input that nests very deep, with no stop', async () => {
    const deep = `${'{"a":'.repeat(100_000)}1${'}'.repeat(100_000)}`;
    const path = save([clineAnswer('m01', [clineCall('t1', 'unknown_tool', 'DEEP'), clineText('Invented answer.')])]);
    writeFileSync(path, readFileSync(path, 'utf8').replace('"DEEP"', deep));

    await ingest();

    expect(texts()).toContain('Invented answer.');
  });

  it('lists only the documents of the exact form, and follows no link', () => {
    save([clinePrompt('m01', 'Invented prompt.')]);
    const folder = sessionFolder(sessions);
    for (const name of [`${CLINE_SESSION}.compaction.json`, 'notes.json', 'a.b.messages.json', 'empty.messages.json']) {
      writeFileSync(join(folder, name), '');
    }
    writeFileSync(join(sessions, 'sessions.index.json'), '{}');
    writeFileSync(join(sessions, 'loose.messages.json'), '{}');
    mkdirSync(join(folder, 'deeper'));
    writeFileSync(join(folder, 'deeper', 'x.messages.json'), '{}');
    const outside = sourceFolder();
    writeCline(outside, { cwd: p.root, id: 'linked' });
    symlinkSync(sessionFolder(outside, 'linked'), sessionFolder(sessions, 'linked'));
    writeFileSync(join(folder, 'agent_1.messages.json'), documentText({ messages: [] }));

    expect(list().map(one => one.id).toSorted()).toEqual([CLINE_SESSION, `${CLINE_SESSION}__agent_1`]);
    expect(list().flatMap(one => one.files.map(file => file.name))).toEqual(['main', 'main']);
    rmSync(outside, { recursive: true });
  });

  it('lists a helper with a dot in its name', () => {
    save([clinePrompt('m01', 'Invented prompt.')]);
    writeDocument(sessions, { messages: [] }, 'mate.one');

    expect(list().map(one => one.id).toSorted()).toEqual([CLINE_SESSION, `${CLINE_SESSION}__mate.one`]);
  });

  it('lists no helper in a folder with no session of its own', () => {
    writeDocument(sessions, { messages: [] }, 'agent_1');

    expect(list()).toEqual([]);
  });

  it('gives a helper the folder and the start of the root, and the root as its parent', () => {
    save([clinePrompt('m01', 'Invented prompt.')]);
    writeDocument(sessions, {
      messages: [clinePrompt('h1', 'Invented task.'), clineAnswer('h2', [clineText('Invented helper answer.')])],
    }, 'agent_1');
    const id = `${CLINE_SESSION}__agent_1`;

    expect(unwrap(head(id))).toEqual({ nativeId: id, folder: p.root, startedAt: CLINE_START, parents: [CLINE_SESSION] });
    expect(source(id).session.parent).toBe(CLINE_SESSION);
    expect(prompts(read(id))).toEqual(['no|Invented task.']);
  });
});

describe('a copy of a session', () => {
  const [u1, a1, u2, a2] = [
    clinePrompt('m01', 'Invented first prompt.'), clineAnswer('m02', [clineText('Invented first answer.')]),
    clinePrompt('m03', 'Invented second prompt.'), clineAnswer('m04', [clineText('Invented second answer.')]),
  ];
  const O = '1798534800000_orig1';
  const A = '1798534860000_copyA';
  const B = '1798534920000_copyB';
  const C = '1798534980000_copyC';
  /** A message of a copy, with a time after the start of the copy. */
  const fresh = (id: string, text: string, minutes: number): Raw => clinePrompt(id, text, { ts: ms(minutes) + 1_000 });
  const original = (): void => { save([u1, a1, u2, a2], { id: O }); };
  const undo = (): void => {
    save([u1, a1, fresh('m05', 'Invented prompt after the undo.', 1)], { id: A, startedAt: at(1) });
  };

  it('skips the rows that its original holds, also after an undo with no mark', async () => {
    original();
    undo();

    expect(unwrap(head(A)).parents).toEqual([O]);
    expect(source(A).session.copyOf).toEqual({ agent: CLINE, nativeId: O });
    expect(unwrap(head(O)).parents).toEqual([]);
    await ingest(O);
    await ingest(A);

    expect(texts(A)).toEqual(['Invented prompt after the undo.']);
    expect((await ingest(A)).added).toBe(0);
    expect(undone(A)).toEqual([]);
  });

  it('takes the session that holds the most of its messages, so a copy of a copy works', async () => {
    original();
    undo();
    save([u1, a1, fresh('m05', 'Invented prompt after the undo.', 1), fresh('m06', 'Invented prompt of the last.', 2)],
      { id: B, startedAt: at(2) });

    expect(unwrap(head(B)).parents).toEqual([A]);
    await ingest(O);
    await ingest(A);
    await ingest(B);

    expect(texts(B)).toEqual(['Invented prompt of the last.']);
  });

  it('takes the first one of two sessions that hold as many, after an undo of the undo', async () => {
    original();
    undo();
    save([u1, a1, fresh('m07', 'Invented prompt after the second undo.', 2)], { id: B, startedAt: at(2) });

    expect(unwrap(head(B)).parents).toEqual([O]);
  });

  it('loses no text when the copy is read before its original', async () => {
    original();
    undo();
    await ingest(A);
    await ingest(O);
    await ingest(A);

    expect(texts(A)).toEqual(['Invented first prompt.', 'Invented first answer.', 'Invented prompt after the undo.']);
    expect(texts(O)).toHaveLength(4);
    expect(side(A).imported).not.toEqual([]);
  });

  it('keeps every row when the original was never stored and is deleted', async () => {
    original();
    undo();
    rmSync(sessionFolder(sessions, O), { recursive: true });

    expect(source(A).session.copyOf).toBeNull();
    await ingest(A);

    expect(texts(A)).toHaveLength(3);
  });

  const forkOf = (name: string): Partial<ClineSpec> => ({ metadata: { fork: { forkedFromSessionId: name } } });

  it.each<readonly [string, Partial<ClineSpec>, (path: string) => void]>([
    ['is deleted, with no mark', {}, path => rmSync(path)],
    ['is deleted, with the mark of a fork', forkOf(O), path => rmSync(path)],
    ['stays cut', {}, path => { truncateSync(path, 600); age(path); }],
  ])('stores no text of a stored original again when its document %s', async (_name, mark, break_) => {
    original();
    save([u1, a1, fresh('m05', 'Invented prompt after the undo.', 1)], { id: A, startedAt: at(1), ...mark });
    await ingest(O);
    await ingest(A);
    break_(documentPath(sessions, O));
    // A row from before the copy began that the original does not hold stands only in the copy.
    save([
      clinePrompt('m01', 'Invented first prompt, edited.'), a1, u2, fresh('m05', 'Invented prompt after the undo.', 1),
      fresh('m06', 'Invented later prompt.', 3),
    ], { id: A, startedAt: at(1), ...mark });

    await ingest(A);

    expect(texts(A)).toEqual([
      'Invented prompt after the undo.', 'Invented first prompt, edited.', 'Invented later prompt.',
    ]);
    expect([side(A).copy_of, undone(A)]).toEqual([idOf(O), []]);
    expect((await ingest(A)).added).toBe(0);
  });

  it('keeps its stored original when the reader names a session that is not stored', async () => {
    original();
    undo();
    await ingest(O);
    await ingest(A);
    rmSync(sessionFolder(sessions, O), { recursive: true });
    save([u1, a1, u2, a2], { id: C });
    save([u1, a1, fresh('m05', 'Invented prompt after the undo.', 1), fresh('m06', 'Invented later prompt.', 3)],
      { id: A, startedAt: at(1) });

    expect(source(A).session.copyOf).toEqual({ agent: CLINE, nativeId: C });
    await ingest(A);

    expect(texts(A)).toEqual(['Invented prompt after the undo.', 'Invented later prompt.']);
    expect(side(A).copy_of).toBe(idOf(O));
  });

  it('keeps a row that the original does not hold now, also with the same id', async () => {
    original();
    save([clinePrompt('m01', 'Invented first prompt, edited.'), a1], { id: A, startedAt: at(1) });
    await ingest(O);
    await ingest(A);

    expect(texts(A)).toEqual(['Invented first prompt, edited.']);
  });

  it('takes the original that a fork names', () => {
    original();
    undo();
    save([u1, a1], { id: B, startedAt: at(2), metadata: { fork: { forkedFromSessionId: A, forkedAt: at(2) } } });

    expect(unwrap(head(B)).parents).toEqual([A]);
  });

  it('looks for the original itself when the named one is not there, and keeps the name when it finds none', () => {
    original();
    const fork = { fork: { forkedFromSessionId: 'gone_1' } };
    save([u1, a1], { id: A, startedAt: at(1), metadata: fork });
    save([clinePrompt('z01', 'Invented other prompt.')], { id: B, startedAt: at(2), metadata: fork });

    expect(source(A).session.copyOf).toEqual({ agent: CLINE, nativeId: O });
    expect([source(B).session.copyOf, unwrap(head(B)).parents]).toEqual([{ agent: CLINE, nativeId: 'gone_1' }, []]);
  });

  it('waits for an original that is written just now, and goes on without one that stays cut', async () => {
    original();
    undo();
    const path = documentPath(sessions, O);
    writeFileSync(path, readFileSync(path).subarray(0, 600));

    expect(head(A)).toEqual(err('CONCURRENT_CHANGE'));
    expect(sourceOf(A)).toEqual(err('CONCURRENT_CHANGE'));
    age(path);

    expect([unwrap(head(A)).parents, source(A).session.copyOf]).toEqual([[], null]);
    await ingest(A);
    expect(texts(A)).toHaveLength(3);
  });

  it('goes on from a fork with no message of its own to its original', () => {
    original();
    save([u1, a1, u2, a2], { id: A, startedAt: at(1), ...forkOf(O) });
    save([u1, a1, u2, a2], { id: B, startedAt: at(2), ...forkOf(A) });
    save([u1, a1, u2, a2, fresh('m08', 'Invented new wish.', 3)], { id: C, startedAt: at(3), ...forkOf(B) });

    expect([unwrap(head(C)).parents, source(C).session.copyOf]).toEqual([[O], { agent: CLINE, nativeId: O }]);
  });

  it('ends at a circle of forks with no message of their own', () => {
    save([u1, a1], { id: A, startedAt: at(1), ...forkOf(B) });
    save([u1, a1], { id: B, startedAt: at(2), ...forkOf(A) });
    save([u1, a1, fresh('m08', 'Invented new wish.', 3)], { id: C, startedAt: at(3), ...forkOf(B) });

    expect(source(C).session.copyOf).toEqual({ agent: CLINE, nativeId: A });
  });

  it('reads at most 16 candidates, the earliest one and the latest ones', () => {
    save([u1, a1, u2, a2], { id: O });
    for (let n = 1; n <= 18; n += 1) {
      save([u1, fresh(`x${n}`, `Invented prompt ${n}.`, n)], { id: `copy_${String(n).padStart(2, '0')}`, startedAt: at(n) });
    }
    // Only the earliest one holds all of these, and the second one is not among the ones that are read.
    save([u1, a1, u2], { id: B, startedAt: at(30) });

    expect(unwrap(head(B)).parents).toEqual([O]);
  });
});

describe('a session that came from another program', () => {
  const imported = (tool: string): Partial<ClineSpec> => ({
    metadata: {
      sessionHistoryOrigin: { mode: 'import', version: '3.0.77' },
      importedFrom: { tool, sourceSessionId: '6f3fa78d-5ef3-4294-9c4e-b3a9a0f982cc', importedAt: at(5) },
    },
  });
  const messages = [clinePrompt('m01', 'Invented old prompt.'), clinePrompt('m02', 'Invented new prompt.', { ts: ms(6) })];

  it('waits while the import names no source', () => {
    save(messages, { metadata: { sessionHistoryOrigin: { mode: 'import' } } });

    expect(head()).toEqual(err('CONCURRENT_CHANGE'));
    expect(sourceOf()).toEqual(err('CONCURRENT_CHANGE'));
  });

  it.each([['claude-code'], ['codex'], ['opencode']])('names a session of %s as its original', tool => {
    save(messages, imported(tool));

    expect(source().session.copyOf).toEqual({ agent: tool, nativeId: '6f3fa78d-5ef3-4294-9c4e-b3a9a0f982cc' });
    expect(read().map(row => (row.type === 'prompt' ? [row.imported, row.mark] : row.type)))
      .toEqual([[true, 'no'], [false, 'no']]);
    expect(unwrap(head())).toMatchObject({ parents: [], unnamedParent: true });
  });

  it('names no original with an id that the store can not take for its program, and reads the session', async () => {
    const { metadata } = imported('claude-code');
    const from = metadata!['importedFrom'] as Raw;
    save(messages, { metadata: { ...metadata, importedFrom: { ...from, sourceSessionId: 'not-a-claude-code-id' } } });

    expect(source().session.copyOf).toBeNull();
    await ingest();

    expect(texts()).toHaveLength(2);
  });

  it('names no original of a program that the store can not name', async () => {
    save(messages, imported('unheard-of'));

    expect(source().session.copyOf).toBeNull();
    await ingest();

    expect(texts()).toHaveLength(2);
    expect(side().imported).toEqual([[1, 1]]);
  });

  it('keeps no result of a tool that the table of Cline does not know, and keeps its call', async () => {
    save([
      clinePrompt('m00', 'Invented prompt.'),
      clineAnswer('m01', [clineCall('t1', 'Bash', { command: './invented.sh', run_in_background: true })]),
      clineUser('m02', [clineResult('t1', 'Command running in background with ID: b1234abcd')]),
      clineAnswer('m03', [clineCall('t2', 'BashOutput', { bash_id: 'b1234abcd' })]),
      clineUser('m04', [clineResult('t2', `KEY=${VALUE}`)]),
      clineAnswer('m05', [clineText('Invented answer.')], {
        metadata: { modelToolActivities: [{ toolName: 'lookup', input: { q: 'x' }, output: `KEY=${VALUE}` }] },
      }),
      clineAnswer('m06', [clineCall('t3', 'read_files', { files: [{ path: 'a.ts' }] })]),
      clineUser('m07', [clineResult('t3', 'Invented code.')]),
    ], imported('claude-code'));
    await ingest();

    expect(stored(VALUE)).toBe(false);
    expect(texts().filter(text => text === NO_CALL_DROP)).toHaveLength(3);
    expect(events().filter(event => event.kind === 'tool_use')).toHaveLength(4);
    expect(texts()).toContain('Invented code.');
  });

  it('keeps the result of a tool that it does not know in a message from after the import', () => {
    const rows = rowsOf([
      clineAnswer('m01', [clineCall('t1', 'lookup', { q: 'x' })], { ts: ms(6) }),
      clineUser('m02', [clineResult('t1', 'Invented finding.')], { ts: ms(6) }),
    ], imported('claude-code'));

    expect(told(rows)).toContain('tool_result|t1|Invented finding.');
  });
});

describe('the store of a session', () => {
  it('marks no event when the list of messages is empty', async () => {
    save([clinePrompt('m01', 'Invented prompt.')]);
    await ingest();
    save([]);

    expect((await ingest()).added).toBe(0);
    expect(undone()).toEqual([]);
  });

  it('marks an event that a whole read no longer gives', async () => {
    save([clinePrompt('m01', 'Invented prompt.'), clineAnswer('m02', [clineText('Invented answer.')])]);
    await ingest();
    save([clinePrompt('m01', 'Invented prompt.')]);
    await ingest();

    expect(undone()).toEqual(['Invented answer.']);
    expect(eventsFileText(p, idOf())).toContain('Invented answer.');
  });
});
