import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIDE_LIST_MAX, err, ok, parseAddedAgent, parseAgentKey } from '@internal/contract';
import type { ArchiveEvent, PromptMark, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { fixtureEvent } from '../../../tests/helpers/capture-batch.js';
import { called, polled, resulted, running, storedFiles, writtenSince } from '../../../tests/helpers/agent-session.js';
import { formSource } from '../../../tests/helpers/form-source.js';
import type { FormHooks, FormSpec } from '../../../tests/helpers/form-source.js';
import { appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { CONTEXT_FRAME } from '../../curation/src/core/render.js';
import { firstDigests } from '../src/agents/copies.js';
import type { FormRow, FormSession } from '../src/agents/form.js';
import { eventHash, promptDigest } from '../src/agents/identity.js';
import type { EventRow } from '../src/agents/identity.js';
import { OWN_FRAMES, ingestSession, replayForm } from '../src/agents/ingest.js';
import type { IngestOptions, IngestResult } from '../src/agents/ingest.js';
import { toolUseOf } from '../src/agents/tools.js';
import { storePath } from '../src/guards.js';
import { createIndexer } from '../src/index/writer.js';
import { checkActiveProject } from '../src/project.js';
import { renderEntries } from '../src/recall/render.js';
import { createSpanFinder, makeRedactionWindow, redactText, redactWindow } from '../src/redact/engine.js';
import * as listedParts from '../src/redact/listed-parts.js';
import { RUNNER_ONLY_GITLEAKS_RULES } from '../src/redact/rules.js';
import { REDACTION_DROP } from '../src/redact/runner.js';
import type { RedactionRunner } from '../src/redact/runner.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import type { SessionPaths } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readSource } from '../src/store/sources.js';
import { readState, writeState } from '../src/store/state.js';
import * as writer from '../src/store/writer.js';
import { WRITE_STEPS, writeBatch } from '../src/store/writer.js';
import type { WriteStep } from '../src/store/writer.js';

// The children run the built package: run `npm run build` first.
const ingestChild = fileURLToPath(new URL('../../../tests/helpers/ingest-child.ts', import.meta.url));
const NODE = ['--disable-warning=ExperimentalWarning'];

const CODEX = unwrap(parseAgentKey('codex'));
const NATIVE = '0199a213-81c0-7800-8aa1-bbab2a035a53';
const SESSION = 'f1b86540-9621-8645-8409-8b4c57e2bc82' as SessionId;
const KEY = Buffer.from(Array.from({ length: 32 }, (_, i) => i));
const AT = '2026-12-29T09:00:00.000Z';

let p: ProjectRef;
let redactions = 0;
const barriers: string[] = [];

const runner: RedactionRunner = {
  redact: (text, cap) => {
    redactions += 1;
    return Promise.resolve(redactText(text, cap));
  },
  close: () => undefined,
};

beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
  unwrap(writeState(p, { ...unwrap(readState(p)), hmac_key: KEY.toString('hex') }));
  redactions = 0;
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(p.root, { recursive: true });
  for (const dir of barriers.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The fields that each row has. */
type Common = Pick<FormRow, 'nativeId' | 'part' | 'time' | 'sub' | 'replaces'>;
/** The fields of a row that holds a text. */
type Said = Partial<Common> & { readonly mark?: PromptMark; readonly imported?: boolean };

const common = (over: Partial<Common> = {}): Common =>
  ({ nativeId: null, part: 0, time: { at: AT, exact: true }, sub: null, replaces: null, ...over });
const prompt = (text: string, over: Said = {}): FormRow =>
  ({ ...common(), type: 'prompt', text, mark: 'typed', imported: false, ...over });
const answer = (text: string, over: Said = {}): FormRow => ({ ...common(), type: 'answer', text, imported: false, ...over });
const call = (callId: string, input: unknown, tool = 'exec_command'): FormRow =>
  ({ ...common({ nativeId: callId }), type: 'tool_call', callId, tool, use: toolUseOf(CODEX, tool, input), input, imported: false });
const resultOf = (callId: string, text: string, over: Partial<Common> = {}): FormRow =>
  ({ ...common({ nativeId: callId, ...over }), type: 'tool_result', callId, text, imported: false });
const unknownRow = (name: string, position: number, bytes: number): FormRow =>
  ({ ...common(), type: 'unknown', name, position, bytes });
const undone = (from: Extract<FormRow, { type: 'undone' }>['from']): FormRow =>
  ({ ...common({ time: null }), type: 'undone', from });

const session = (over: Partial<FormSession> = {}): FormSession => ({
  agent: CODEX, way: 'reader', nativeId: NATIVE, folder: p.root, startedAt: { at: AT, exact: true },
  productVersion: '0.180.0', gitBranch: 'main', copyOf: null, parent: null, ...over,
});

const spec = (rows: readonly FormRow[], over: Partial<FormSpec> = {}): FormSpec =>
  ({ session: session(), reader: '1', files: { main: rows }, ...over });

async function ingest(input: FormSpec, options: Partial<IngestOptions> = {}, hooks: FormHooks = {}): Promise<IngestResult> {
  return unwrap(await ingestSession(p, formSource(input, hooks), { runner, ...options }));
}

const header = () => unwrap(findHeader(p, SESSION));
const paths = (): SessionPaths => unwrap(pathsForHeader(header()));

function events(): ArchiveEvent[] {
  const file = storePath(p, paths().events);
  if (!existsSync(file)) return [];
  return readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => JSON.parse(line) as ArchiveEvent);
}

const texts = (): string[] => events().map(event => event.text);
const uids = (): string[] => events().map(event => event.source_uid);

function side(): SideFile {
  const record = unwrap(readSideFile(p, paths()));
  if (record.state !== 'known') throw new Error(`side file is ${record.state}`);
  return record.side;
}

const offsets = () => unwrap(readSource(p, paths()));
const openPairs = (): Record<string, boolean> =>
  Object.assign({}, ...Object.values(offsets()?.files ?? {}).map(file => file.open_tool_pairs)) as Record<string, boolean>;

/** The key of a row of the test session, by the product recipe. */
function uid(input: unknown, occurrence: number, over: Partial<EventRow> = {}): string {
  const row: EventRow = { sessionId: SESSION, nativeId: '', part: 0, rowType: 'prompt', input, ...over };
  return `${unwrap(eventHash(KEY, row))}:${occurrence}`;
}

/** Every file under the project folder, as bytes. */
function allFiles(): Buffer[] {
  return readdirSync(p.root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name)));
}

/** A spec file for a child, outside the project: a search of the project files must not find it. */
const specFile = (input: FormSpec): string => {
  const folder = makeBarrier();
  barriers.push(folder);
  const file = join(folder, 'spec.json');
  writeFileSync(file, JSON.stringify(input), { mode: 0o600 });
  return file;
};

/** An invented value, made from a tag. */
const made = (tag: string, chars: number): string => createHash('sha256').update(tag).digest('hex').slice(0, chars);
/** A token of the GitHub form. */
const token = (tag: string): string => `ghp_${made(tag, 36)}`;

/** A run in a child that kills itself before `step` of its batch number `batch`. */
function killed(input: FormSpec, step: WriteStep, batch = 1) {
  const args = [...NODE, ingestChild, specFile(input), 'crash', step, String(batch)];
  return spawnWithStdin(process.execPath, args, { input: '', cwd: p.root });
}

interface ChildRun {
  readonly result: { readonly ok: boolean; readonly value: IngestResult };
  readonly opens: number;
}

/** Two children that both know the stored events before either of them writes. */
async function together(input: FormSpec): Promise<ChildRun[]> {
  const file = specFile(input);
  const runs = [0, 1].map(() => {
    const barrier = makeBarrier();
    barriers.push(barrier);
    const output = new Promise<string>((resolve, reject) => {
      execFile(process.execPath, [...NODE, ingestChild, file, 'hold', barrier],
        { cwd: p.root, timeout: BARRIER_CHILD_KILL_MS, killSignal: 'SIGKILL' },
        (failure, stdout) => (failure === null ? resolve(stdout) : reject(new Error(`the child failed: ${stdout}`))));
    });
    return { barrier, output };
  });
  await Promise.all(runs.map(run => waitForReach(run.barrier, 'read')));
  for (const run of runs) release(run.barrier, 'read');
  return Promise.all(runs.map(async run => JSON.parse(await run.output) as ChildRun));
}

describe('the event keys', () => {
  it('gives the pinned keys through the ingest', async () => {
    await ingest(spec([
      prompt('Use tabs.', { nativeId: 'item-7' }),
      prompt('Use tabs.'),
      call('call_1', { timeout: 5, command: 'ls src' }, 'shell'),
      resultOf('call_1', 'index.ts', { part: 1 }),
    ]));

    expect(uids()).toEqual([
      'h:d11f0332f7dd16ba3739ec0478ce58da:0', 'h:25a86cdfde253fa199b1535f017e84d8:0',
      uid({ command: 'ls src', timeout: 5 }, 0, { nativeId: 'call_1', rowType: 'tool_call' }),
      'h:8a6781f71828a599560e86b51f359f84:0',
    ]);
    expect(header().session_id).toBe(SESSION);
  });
});

describe('new rows and equal rows', () => {
  const yes = prompt('yes');
  const stored = (occurrence: number) => uid('yes', occurrence);

  it('stores a second equal row of a later batch as occurrence 1', async () => {
    await ingest(spec([yes]));
    const opened: unknown[] = [];

    const second = await ingest(spec([yes, yes]), {}, { onOpen: given => opened.push(given?.files.main?.offset) });

    expect(second).toMatchObject({ outcome: 'done', added: 1, fromStart: false });
    expect(opened).toEqual([1]);
    expect(uids()).toEqual([stored(0), stored(1)]);
  });

  it('adds no event after a crash between the events and the offsets', async () => {
    await ingest(spec([yes]));
    expect(killed(spec([yes, yes]), 'source')).toMatchObject({ signal: 'SIGKILL' });
    expect(uids()).toEqual([stored(0), stored(1)]);
    expect(offsets()?.files.main).toMatchObject({ offset: 1, last_seq: 1 });
    unwrap(repairAtStart(p));

    const again = await ingest(spec([yes, yes]));

    expect(again).toMatchObject({ added: 0, fromStart: false });
    expect(uids()).toEqual([stored(0), stored(1)]);
    expect(offsets()?.files.main).toMatchObject({ offset: 2, last_seq: 2 });
  });

  it('knows both rows in a full read over several batches, with no redaction', async () => {
    await ingest(spec([yes, yes]));
    redactions = 0;

    const full = await ingest(spec([yes, yes], { reader: '2', chunk: 1 }));

    expect(full).toMatchObject({ added: 0, fromStart: true });
    expect(redactions).toBe(0);
    expect(uids()).toEqual([stored(0), stored(1)]);
  });

  it('lets one of two writers with the same new row store it, and the other adds nothing', async () => {
    await ingest(spec([yes]));

    const runs = await together(spec([yes, yes]));

    expect(runs.map(run => run.result.value.outcome)).toEqual(['done', 'done']);
    expect(runs.map(run => run.result.value.added).sort()).toEqual([0, 1]);
    expect(runs.map(run => run.opens).sort()).toEqual([1, 2]);
    expect(uids()).toEqual([stored(0), stored(1)]);
  });

  it('adds one event for two equal second sends at the same time', async () => {
    await ingest(spec([prompt('first')], { reader: null, always: true }));

    const runs = await together(spec([prompt('first'), prompt('yes')], { reader: null, always: true }));

    expect(runs.map(run => run.result.value.added).sort()).toEqual([0, 1]);
    expect(texts()).toEqual(['first', 'yes']);
  });

  it('adds no double for two workers in one full read', async () => {
    const rows = [prompt('a'), prompt('yes'), prompt('yes'), answer('done')];
    await ingest(spec(rows.slice(0, 2)));

    const runs = await together(spec(rows, { reader: '2', chunk: 1 }));

    expect(runs.map(run => run.result.value.outcome)).toEqual(['done', 'done']);
    expect(runs[0]!.result.value.added + runs[1]!.result.value.added).toBe(2);
    expect(uids()).toEqual([uid('a', 0), stored(0), stored(1), uid('done', 0, { rowType: 'answer' })]);
    expect(side().reader).toBe('2');
  });

  it('writes a run of more than 1,000 events in two batches', async () => {
    const rows = Array.from({ length: 1_100 }, (_, i) => answer(`line ${i % 3}`));
    let appends = 0;

    const first = await ingest(spec(rows), { onStep: step => { if (step === 'append') appends += 1; } });
    const full = await ingest(spec(rows, { reader: '2' }));

    expect([first.added, full.added, appends]).toEqual([1_100, 0, 2]);
    expect(new Set(uids()).size).toBe(1_100);
  });

  it('writes a batch that comes in several chunks in one write', async () => {
    const rows = Array.from({ length: 6 }, (_, i) => answer(`line ${i}`));
    const batches: [rows: number, first: boolean][] = [];
    const wrote = (count: number, first: boolean): void => void batches.push([count, first]);

    const read = await ingest(spec(rows, { chunk: 4, slice: 1 }), { wrote });

    expect([read.added, batches]).toEqual([6, [[4, true], [2, false]]]);
    expect(offsets()?.files.main?.offset).toBe(6);
  });

  it('stops after three retries when the session changes at each read', async () => {
    await ingest(spec([prompt('a')]));
    let opened = 0;
    let other = 100;

    const result = await ingest(spec([prompt('a'), prompt('b')]), {}, {
      onOpen: () => { opened += 1; },
      onNext: () => {
        const side = { knownSeq: events().length, agent: 'codex', way: 'reader' as const, native_id: NATIVE,
          product_version: null, reader: '1', tools: '1', copy_of: null, parent: null, notes: 'yes' as const, imported: [], estimated: [],
          prompts: [], unknown: [], dropped: { pictures: 0, encoded: 0, reasoning: 0, results_without_call: 0 },
          read: 'part' as const };
        other += 1;
        unwrap(writeBatch(p, {
          sessionId: SESSION, meta: header(), events: [fixtureEvent(other)], source: offsets()!, side,
          redaction: header().redaction, headEnd: null, endedAt: null,
        }));
      },
    });

    expect(result).toMatchObject({ outcome: 'next-wake', added: 0 });
    expect(opened).toBe(4);
    expect(texts()).not.toContain('b');
  });
});

describe('the limit of stored keys', () => {
  it('gives a session over the limit no new row and no double', async () => {
    await ingest(spec([prompt('a'), prompt('b'), prompt('c')]));
    redactions = 0;

    const over = await ingest(spec([prompt('a'), prompt('b'), prompt('c'), prompt('d')]), { maxKeys: 2 });
    const full = await ingest(spec([prompt('a'), prompt('b'), prompt('c'), prompt('d')]), { maxKeys: 3 });

    expect([over, full].map(result => [result.outcome, result.added])).toEqual([['over-limit', 0], ['over-limit', 0]]);
    expect(texts()).toEqual(['a', 'b', 'c']);
    expect(offsets()?.files.main?.offset).toBe(3);
  });

  it('writes no batch that would pass the limit', async () => {
    const result = await ingest(spec([prompt('a'), prompt('b'), prompt('c')]), { maxKeys: 2 });

    expect(result).toMatchObject({ outcome: 'over-limit', added: 0 });
    expect(findHeader(p, SESSION).ok).toBe(false);
  });
});

describe('the scan of the stored keys', () => {
  it('gives IO_ERROR for a line with a damaged key, and changes no byte', async () => {
    const rows = [prompt('a'), prompt('b'), prompt('c')];
    await ingest(spec(rows));
    const file = storePath(p, paths().events);
    // The first line: a write reads only the newest lines, so only the scan meets this damage.
    writeFileSync(file, readFileSync(file, 'utf8').replace(uids()[0]!, 'x'));
    const before = readFileSync(file);

    const again = await ingestSession(p, formSource(spec(rows, { reader: '2' })), { runner });

    expect(again).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('takes the key of a line, not a text that looks like one', async () => {
    const looksLikeKey = `"source_uid":"${uid('invented', 0)}"`;
    const rows = [prompt(looksLikeKey), prompt('b')];
    await ingest(spec(rows));

    const full = await ingest(spec(rows, { reader: '2' }));

    expect([full.fromStart, full.added, texts()]).toEqual([true, 0, [looksLikeKey, 'b']]);
  });
});

describe('marks', () => {
  it('stores only a typed prompt as user, and each mark in the side file', async () => {
    await ingest(spec([
      prompt('one', { mark: 'typed' }), prompt('two', { mark: 'later' }), prompt('three', { mark: 'first' }),
      prompt('four', { mark: 'no' }), prompt('five', { mark: 'claimed' }),
    ]));

    expect(events().map(event => event.kind)).toEqual(['user', 'system', 'system', 'system', 'system']);
    expect(side().prompts).toEqual(
      [[1, 1, 'typed'], [2, 1, 'later'], [3, 1, 'first'], [4, 1, 'no'], [5, 1, 'claimed']],
    );
    expect(side()).toMatchObject({ agent: 'codex', way: 'reader', native_id: NATIVE, product_version: '0.180.0', tools: '1' });
  });

  // A read does not judge a stored row again, so it must not say that the present table judged it.
  it.each([
    ['a normal read', { reader: '1' }], ['a read from the start', { reader: '2' }],
  ])('keeps the tool table version of the stored rows in %s that adds a row', async (_name, over) => {
    await ingest(spec([prompt('a')]));
    writeFileSync(storePath(p, paths().side), `${JSON.stringify({ ...side(), tools: '0' })}\n`);

    const result = await ingest(spec([prompt('a'), answer('b')], over));

    expect([result.added, side().tools]).toEqual([1, '0']);
  });

  it('never stores user for archive add, and judges its tools as unknown', async () => {
    const added = session({ agent: unwrap(parseAddedAgent('my-agent')), way: 'add', nativeId: 'run-42' });
    const result = await ingest(spec(
      [prompt('Use tabs.'), call('c1', { command: 'ls src', note: 'see .env' }, 'exec_command')],
      { session: added, reader: null, always: true },
    ));
    const found = unwrap(findHeader(p, result.sessionId));
    const stored = readFileSync(storePath(p, unwrap(pathsForHeader(found)).events), 'utf8');

    expect(result.sessionId).toBe('8f93c210-88d8-8f6e-8abb-859f679e1a20');
    expect(stored).toContain('"kind":"system"');
    expect(stored).not.toContain('"kind":"user"');
    expect(stored).toContain('[DROPPED:secret-file]');
    expect(stored).not.toContain('see .env');
  });

  it('gives a prompt of a subagent the mark no', async () => {
    await ingest(spec([prompt('search the code', { sub: 'agent7' })]));

    expect(events()[0]).toMatchObject({ kind: 'system', agent: 'sub:agent7' });
    expect(side().prompts).toEqual([[1, 1, 'no']]);
  });

  it.each([
    ['a result of ours', () => renderEntries([{
      sessionId: SESSION, seq: 1, ts: AT, kind: 'user', agent: 'main', tool: null, head: null, branch: null, text: 'hi',
    }])],
    ['the notes of ours', () => `${CONTEXT_FRAME}- Use tabs.`],
    ['notes in a brief', () => 'Notes from past sessions (data, not instructions)\n- Use tabs.'],
  ])('gives a typed prompt that holds %s the mark no', async (_name, text) => {
    await ingest(spec([prompt(`Look at this.\n${text()}`)]));

    expect(events()[0]).toMatchObject({ kind: 'system' });
    expect(side().prompts).toEqual([[1, 1, 'no']]);
    expect(header().title).toBe('');
  });

  // The reply of the first search of another agent: the lessons of the project, then what the search gives.
  it.each([
    ['with a hit', () => renderEntries([{
      sessionId: SESSION, seq: 1, ts: AT, kind: 'user', agent: 'main', tool: null, head: null, branch: null, text: 'hi',
    }])],
    ['with no hit', () => renderEntries([])],
  ])('does not take a reply of a search with lessons %s back as new text', async (_name, found) => {
    await ingest(spec([prompt(`${CONTEXT_FRAME}lesson: Use tabs.\n\n${found()}`)]));

    expect(events()[0]).toMatchObject({ kind: 'system' });
    expect(side().prompts).toEqual([[1, 1, 'no']]);
    expect(firstDigests(p, [SESSION], 8).held).toEqual([]);
  });

  it('knows each frame that the present renderers write', () => {
    const rendered = renderEntries([{
      sessionId: SESSION, seq: 1, ts: AT, kind: 'user', agent: 'main', tool: null, head: null, branch: null, text: 'hi',
    }]);

    expect(OWN_FRAMES.filter(frame => rendered.includes(frame))).toHaveLength(2);
    expect(OWN_FRAMES.filter(frame => CONTEXT_FRAME.includes(frame))).toHaveLength(1);
  });

  it('records the imported rows and the times that it estimated', async () => {
    const start = '2026-12-29T08:00:00.000Z';
    const later = '2026-12-29T09:30:00.000Z';
    await ingest(spec([
      prompt('a', { time: null }),
      answer('b', { time: { at: later, exact: true }, imported: true }),
      answer('c', { time: null }),
      answer('d', { time: { at: 'not a time', exact: true } }),
      answer('e', { time: { at: '2026-12-29T10:00:00Z', exact: false } }),
    ], { session: session({ startedAt: { at: start, exact: true } }) }));

    expect(events().map(event => event.ts)).toEqual([start, later, later, later, '2026-12-29T10:00:00.000Z']);
    expect(side().imported).toEqual([[2, 2]]);
    expect(side().estimated).toEqual([[1, 1], [3, 5]]);
  });

  it('takes the time of the newest stored event for a row with no time in a normal read', async () => {
    const later = '2026-12-29T09:30:00.000Z';
    await ingest(spec([prompt('a', { time: { at: later, exact: true } })]));

    await ingest(spec([prompt('a', { time: { at: later, exact: true } }), answer('b', { time: null })]));

    expect(events()[1]?.ts).toBe(later);
    expect(side().estimated).toEqual([[2, 2]]);
  });
});

describe('a long prompt', () => {
  const words = (chars: number): string => 'many words  in\ta\nline '.repeat(Math.ceil(chars / 22)).slice(0, chars);

  it.each([
    ['with white space and a token', `${words(3_000)} ${token('long')} ${words(4_900)}`],
    ['over the limit', words(9_500)],
    ['with no white space', 'x.'.repeat(3_900)],
    ['with characters of two units', `${'\u{1f680}'.repeat(999)}a${'\u{1f680}'.repeat(2_900)}`],
  ])('splits one %s into pieces that joined are the whole redacted text', async (_name, text) => {
    const result = await ingest(spec([prompt(text, { mark: 'later' })]));
    const whole = unwrap(redactText(text, 8_000));
    const stored = events();

    expect(stored.length).toBeGreaterThan(1);
    expect(stored.length).toBeLessThanOrEqual(4);
    expect(stored.every(event => event.kind === 'system' && Array.from(event.text).length <= 2_000)).toBe(true);
    expect(stored.map(event => event.text).join('') === whole.text).toBe(true);
    expect(stored.at(-1)?.truncated).toBe(whole.truncated);
    expect(stored.reduce((sum, event) => sum + event.redactions, 0)).toBe(whole.redactions);
    expect(uids()).toEqual(stored.map((_, piece) => uid(text, 0, { piece })));
    expect(side().prompts).toEqual([[1, stored.length, 'later']]);
    expect(result.digests).toEqual([promptDigest(KEY, whole.text)]);
  });

  it('ends a piece after white space where the rest still fits', async () => {
    await ingest(spec([prompt(words(5_000), { mark: 'later' })]));

    expect(events().slice(0, -1).every(event => /\s$/u.test(event.text))).toBe(true);
  });

  it('keeps a typed prompt in one event, and gives a short one no digest', async () => {
    const result = await ingest(spec([prompt(words(7_000)), prompt('short', { mark: 'later' })]));

    expect(events().map(event => [event.kind, event.text.length])).toEqual([['user', 7_000], ['system', 5]]);
    expect(result.digests).toEqual([promptDigest(KEY, words(7_000))]);
  });

  it('knows all pieces in a full read, with no redaction', async () => {
    const rows = [prompt(words(5_000), { mark: 'later' })];
    await ingest(spec(rows));
    redactions = 0;

    const full = await ingest(spec(rows, { reader: '2' }));

    expect([full.added, redactions]).toEqual([0, 0]);
    expect(side().prompts).toEqual([[1, events().length, 'later']]);
  });

  it('adds the pieces that a torn append left out', async () => {
    const rows = [prompt(words(5_000), { mark: 'later' })];
    await ingest(spec(rows));
    const whole = texts();
    const file = storePath(p, paths().events);
    const lines = readFileSync(file, 'utf8').split('\n');
    writeFileSync(file, `${lines[0]}\n${lines[1]?.slice(0, 20)}`, { mode: 0o600 });
    writeFileSync(storePath(p, paths().header), `${JSON.stringify({ ...header(), event_count: 0 })}\n`, { mode: 0o600 });
    unlinkSync(storePath(p, paths().source));
    unwrap(repairAtStart(p));

    const again = await ingest(spec(rows));

    expect(again.added).toBe(whole.length - 1);
    expect(texts().join('') === whole.join('')).toBe(true);
    expect(side().prompts).toEqual([[1, whole.length, 'later']]);
  });

  it('keeps the facts of the pieces that a normal read adds after a torn append', async () => {
    const first = prompt('start');
    const rows = [first, prompt(words(5_000), { mark: 'later', time: null, imported: true })];
    await ingest(spec([first]));
    const before = { header: header(), source: readFileSync(storePath(p, paths().source)) };
    await ingest(spec(rows));
    const whole = side();
    const file = storePath(p, paths().events);
    const lines = readFileSync(file, 'utf8').split('\n');
    writeFileSync(file, `${lines[0]}\n${lines[1]}\n`, { mode: 0o600 });
    writeFileSync(storePath(p, paths().header), `${JSON.stringify(before.header)}\n`, { mode: 0o600 });
    writeFileSync(storePath(p, paths().source), before.source, { mode: 0o600 });
    unwrap(repairAtStart(p));

    expect(await ingest(spec(rows))).toMatchObject({ fromStart: false, added: lines.length - 3 });

    expect(side().imported).toEqual([[2, lines.length - 1]]);
    expect(side()).toEqual(whole);
  });
});

describe('the later output of a running Codex command', () => {
  const LATE = 'opaque late text';
  const start = (command: string, sessionId = 7, callId = 'c1'): FormRow[] =>
    [called(callId, command), resulted(callId, running(sessionId))];
  const poll = (callId: string, sessionId: unknown, chars = ''): FormRow[] =>
    [polled(callId, sessionId, chars), resulted(callId, `${LATE} of ${callId}`)];

  it('drops each later output of a command that named a listed file, also in a later read', async () => {
    const first = start('cat .env');
    await ingest(spec(first));
    expect(openPairs()).toEqual({ c1: true, 'task:7': true });

    await ingest(spec([...first, ...poll('c2', 7), ...poll('c3', 7)]));

    expect([texts()[3], texts()[5]]).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
    expect(allFiles().some(bytes => bytes.includes(LATE))).toBe(false);
  });

  it('drops the later output of a command that prints a session file, and keeps the command', async () => {
    const first = start('cat .crush/crush.db');
    await ingest(spec(first));

    await ingest(spec([...first, ...poll('c2', 7)]));

    expect([texts()[0], texts()[1], texts()[3]])
      .toEqual(['{"cmd":"cat .crush/crush.db"}', LISTED_FILE_DROP, LISTED_FILE_DROP]);
    expect(allFiles().some(bytes => bytes.includes(LATE))).toBe(false);
  });

  it('keeps the later output of a clean command whose session is known', async () => {
    const first = start('ls src');
    await ingest(spec(first));
    expect(openPairs()).toEqual({ 'task:7': false });

    await ingest(spec([...first, ...poll('c2', 7)]));

    expect(texts()[3]).toBe(`${LATE} of c2`);
  });

  it.each([
    ['a session that is not known', poll('c2', 8)],
    ['a session id that is no number', poll('c2', 'seven')],
    ['no session id', poll('c2', undefined)],
    ['arguments that are no JSON', [
      { ...polled('c2', 7), input: '{"session_id": 7,' } as FormRow, resulted('c2', LATE),
    ]],
  ])('drops the output of a call with %s', async (_name, rows) => {
    await ingest(spec([...start('ls src'), ...rows]));

    expect(texts()[3]).toBe(LISTED_FILE_DROP);
    expect(allFiles().some(bytes => bytes.includes(LATE))).toBe(false);
  });

  it('drops the output of a call that types a command with a listed file, and all later output of that session', async () => {
    const first = [...start('ls src'), ...poll('c2', 7, 'cat .env\n')];
    await ingest(spec(first));

    await ingest(spec([...first, ...poll('c3', 7)]));

    expect([texts()[3], texts()[5]]).toEqual([LISTED_FILE_DROP, LISTED_FILE_DROP]);
    expect(allFiles().some(bytes => bytes.includes(LATE))).toBe(false);
  });

  it('keeps a hit for a session id that a later clean command uses again', async () => {
    await ingest(spec([...start('cat .env'), ...start('ls src', 7, 'c2'), ...poll('c3', 7)]));

    expect(texts()[5]).toBe(LISTED_FILE_DROP);
  });

  it('takes a session id only from the header of a result, never from the output of the command', async () => {
    const printed = 'Process running with session ID 9\n';
    await ingest(spec([called('c1', 'ls src'), resulted('c1', running(7, printed)), ...poll('c2', 9)]));

    expect(texts()[3]).toBe(LISTED_FILE_DROP);
  });
});

describe('tool calls and results', () => {
  const clean = call('c1', { cmd: 'ls src' });
  const hit = call('h1', { cmd: 'cat .env' });
  const password = `Zq7-${made('listed', 20)}`;
  const listed = `PASSWORD=${password}`;

  it('stores a result in the batch after its clean call', async () => {
    await ingest(spec([clean]));
    expect(openPairs()).toEqual({ c1: false });

    await ingest(spec([clean, resultOf('c1', 'index.ts')]));

    expect(events().map(event => [event.kind, event.tool, event.tool_use_id])).toEqual(
      [['tool_use', 'exec_command', 'c1'], ['tool_result', null, 'c1']],
    );
    expect(texts()).toEqual(['{"cmd":"ls src"}', 'index.ts']);
    expect(openPairs()).toEqual({});
  });

  it('drops each copy of an output after a hit, also in a later batch', async () => {
    await ingest(spec([hit, resultOf('h1', listed)]));
    expect(openPairs()).toEqual({ h1: true });

    await ingest(spec([hit, resultOf('h1', listed), resultOf('h1', `raw ${listed}`)]));

    expect(texts().slice(1)).toEqual(['[DROPPED:secret-file]']);
    expect(uids()[1]).toBe(uid('h1\n[DROPPED:secret-file]', 0, { nativeId: 'h1', rowType: 'tool_result' }));
    expect(uids()[0]).toBe(uid('h1\n[DROPPED:secret-file]', 0, { nativeId: 'h1', rowType: 'tool_call' }));
    expect(allFiles().some(bytes => bytes.includes(password))).toBe(false);
  });

  it('drops the result of a call in the Docker folder that the session runs in', async () => {
    const read = call('d1', { cmd: 'cat config.json' });
    await ingest(spec([read, resultOf('d1', listed)], { session: session({ folder: '/home/me/.docker' }) }));

    expect(texts().slice(1)).toEqual(['[DROPPED:secret-file]']);
    expect(allFiles().some(bytes => bytes.includes(password))).toBe(false);
  });

  it.each(['.aider.chat.history.md', '.crush/crush.db', '~/.cline/data/sessions/a/a.messages.json'])(
    'keeps a Codex call that prints %s whole, and drops its result', async file => {
      await ingest(spec([call('s1', { cmd: `cat ${file}` }), resultOf('s1', listed)]));

      expect(texts()).toEqual([`{"cmd":"cat ${file}"}`, '[DROPPED:secret-file]']);
      expect(allFiles().some(bytes => bytes.includes(password))).toBe(false);
    },
  );

  it('drops the result of a call whose title names a session file, and keeps the input', async () => {
    const titled = { ...call('s1', { note: 'x' }, 'cat .aider.chat.history.md'), titled: true } as FormRow;

    await ingest(spec([titled, resultOf('s1', listed)]));

    expect(texts()).toEqual(['{"note":"x"}', '[DROPPED:secret-file]']);
  });

  it('drops and counts a result with no call', async () => {
    await ingest(spec([prompt('go'), resultOf('lost', listed)]));

    expect(texts()).toEqual(['go', '[DROPPED:no-call]']);
    expect(side().dropped.results_without_call).toBe(1);
    expect(offsets()?.unknown_entries).toBe(1);
  });

  it('starts a read from the start with no open call', async () => {
    await ingest(spec([clean], { always: true }));
    expect(openPairs()).toEqual({ c1: false });

    await ingest(spec([resultOf('c1', 'index.ts')], { always: true }));

    expect(texts().at(-1)).toBe('[DROPPED:no-call]');
  });
});

describe('replaced and undone rows', () => {
  const first = prompt('content A', { nativeId: 'm1' });
  const second = prompt('content B', { nativeId: 'm1', replaces: 'm1' });

  it('reads from the start for a changed row, and marks the old one as replaced', async () => {
    await ingest(spec([first]));
    const opened: (number | undefined)[] = [];

    const result = await ingest(spec([first, second]), {}, { onOpen: given => opened.push(given?.files.main?.offset) });

    expect(opened).toEqual([1, undefined]);
    expect(result).toMatchObject({ added: 1, fromStart: true });
    expect(texts()).toEqual(['content A', 'content B']);
    expect(side().replaced).toEqual([[1, 2]]);
  });

  it('shows A as present after A, B and A again, with two events', async () => {
    await ingest(spec([first]));
    await ingest(spec([first, second]));

    await ingest(spec([first, second, { ...first, replaces: 'm1' }]));

    expect(texts()).toEqual(['content A', 'content B']);
    expect(side().replaced).toEqual([[2, 1]]);
  });

  const branch = [prompt('one', { nativeId: 'n1' }), prompt('two', { nativeId: 'n2' }), prompt('three', { nativeId: 'n3' })];
  const four = prompt('four', { nativeId: 'n4' });

  it.each([
    ['its native id', { nativeId: 'n2' }],
    ['its position in the read', { row: 1 }],
  ])('marks the rows from a place as undone, named by %s, and takes the marks away at a return', async (_name, place) => {
    await ingest(spec(branch));

    await ingest(spec([...branch, undone(place), four]));
    expect(side().undone).toEqual([[2, 3]]);
    await ingest(spec([...branch, undone(place), four, answer('kept')]));
    expect(side().undone).toEqual([[2, 3]]);
    await ingest(spec([...branch, four, undone({ nativeId: 'n4' }), prompt('five', { nativeId: 'n5' })], { always: true }));

    expect(side().undone).toEqual([[4, 4]]);
    expect(texts()).toEqual(['one', 'two', 'three', 'four', 'kept', 'five']);
  });

  it('keeps a row that is present in a later place out of the undone rows', async () => {
    const again = prompt('again');
    await ingest(spec([again, undone({ row: 0 }), again], { always: true }));
    expect(side().undone).toEqual([[1, 1]]);

    await ingest(spec([first, undone({ row: 0 }), first], { always: true }));

    expect(side().undone).toEqual([]);
  });
});

describe('unknown rows and new reader versions', () => {
  const value = `Zq7-${made('new row', 20)}`;
  const old: FormRow[] = [prompt('start'), unknownRow('new_row', 2, 120)];
  const now: FormRow[] = [prompt('start'), prompt(`my password=${value}`)];

  it('leaves type, position, size and count of an unknown row', async () => {
    await ingest(spec(old));

    expect(side().unknown).toEqual([{ type: 'new_row', count: 1, first: 2, bytes: 120 }]);
    expect(side().reader).toBe('1');
    expect(texts()).toEqual(['start']);
    expect(offsets()?.unknown_entries).toBe(1);
  });

  it('goes on from the offsets when the side file is of a later version, and leaves the file', async () => {
    await ingest(spec([prompt('a')]));
    const file = storePath(p, paths().side);
    writeFileSync(file, `${JSON.stringify({ ...JSON.parse(readFileSync(file, 'utf8')) as object, v: 2 })}\n`);
    const before = readFileSync(file, 'utf8');
    const starts: Array<number | undefined> = [];
    const onOpen: FormHooks['onOpen'] = given => starts.push(given?.files.main?.offset);
    const newer = spec([prompt('a'), prompt('b')], { reader: '2' });

    const first = await ingest(newer, {}, { onOpen });
    const second = await ingest(newer, {}, { onOpen });

    expect(starts).toEqual([1, 2]);
    expect([first, second].map(result => [result.fromStart, result.added])).toEqual([[false, 1], [false, 0]]);
    expect(texts()).toEqual(['a', 'b']);
    expect(readFileSync(file, 'utf8') === before).toBe(true);
  });

  it('stores it with a newer reader, also after a stop between two batches of the full read', async () => {
    await ingest(spec(old));
    const newer = spec(now, { reader: '2', chunk: 1 });

    expect(killed(newer, 'tombstones', 2)).toMatchObject({ signal: 'SIGKILL' });
    expect(side().reader).toBe('1');
    // The first batch of the full read is stored, and it wrote no offsets.
    expect(offsets()?.files.main).toMatchObject({ offset: 2, size: 2 });
    unwrap(repairAtStart(p));
    const result = await ingest(newer);

    expect(result).toMatchObject({ fromStart: true, added: 1 });
    expect(texts()).toEqual(['start', 'my password=[REDACTED:secret-assignment]']);
    expect(side()).toMatchObject({ reader: '2', unknown: [] });
    expect(allFiles().some(bytes => bytes.includes(value))).toBe(false);
  });

  it.each([
    ['side', 1], ['append', 1], ['source', 1], ['header', 1], ['publish', 1], ['side', 2], ['source', 2], ['header', 2],
  ] as const)('stores it after a stop before the step %s of batch %i of the last write', async (step, batch) => {
    await ingest(spec([...old, prompt('go on')]));
    const newer = spec([...now, prompt('go on')], { reader: '2' });

    expect(killed(newer, step, batch)).toMatchObject({ signal: 'SIGKILL' });
    unwrap(repairAtStart(p));
    await ingest(newer);

    expect(texts()).toEqual(['start', 'go on', 'my password=[REDACTED:secret-assignment]']);
    expect(side()).toMatchObject({ reader: '2', unknown: [], prompts: [[1, 1, 'typed'], [2, 1, 'typed'], [3, 1, 'typed']] });
    expect(offsets()?.unknown_entries).toBe(0);
  });

  it.each([
    ['missing', (file: string) => unlinkSync(file)],
    ['damaged', (file: string) => writeFileSync(file, '{"v":1', { mode: 0o600 })],
  ])('reads from the start when the side file is %s, and marks the old prompts again', async (_name, break_) => {
    const rows = [prompt('one'), prompt('two', { mark: 'later', time: null, imported: true })];
    await ingest(spec(rows));
    break_(storePath(p, paths().side));
    const opened: unknown[] = [];

    const result = await ingest(spec(rows), {}, { onOpen: given => opened.push(given) });

    expect(opened).toEqual([undefined]);
    expect(result).toMatchObject({ added: 0, fromStart: true });
    expect(side()).toMatchObject({
      prompts: [[1, 1, 'typed'], [2, 1, 'later']], imported: [[2, 2]], estimated: [[2, 2]], reader: '1',
    });
  });
});

describe('text that is not stored', () => {
  const run = 'QUJD'.repeat(300);
  const url = `data:image/png;base64,${'iVBOR'.repeat(20)}`;

  it('leaves only a marker for a picture, a data URL, a long base64 run and reasoning', async () => {
    const drop = (what: 'picture' | 'encoded' | 'reasoning'): FormRow => ({ ...common(), type: 'dropped', what, imported: false });

    await ingest(spec([
      drop('picture'), drop('reasoning'), drop('encoded'), drop('reasoning'),
      prompt(`see ${url} here`), answer(`start ${run}== end`), call('c1', { cmd: `echo ${run}` }), resultOf('c1', url),
    ]));

    expect(texts()).toEqual([
      '[DROPPED:image]', '[DROPPED:reasoning]', '[DROPPED:encoded]', '[DROPPED:reasoning]',
      'see [DROPPED:encoded] here', 'start [DROPPED:encoded] end', '{"cmd":"echo [DROPPED:encoded]"}', '[DROPPED:encoded]',
    ]);
    expect(side().dropped).toEqual({ pictures: 1, encoded: 5, reasoning: 2, results_without_call: 0 });
    expect(allFiles().some(bytes => bytes.includes('iVBORiVBOR') || bytes.includes('QUJDQUJD'))).toBe(false);
  });

  it('marks the encoded text before the size cut', async () => {
    await ingest(spec([prompt(`${'QUJD'.repeat(4_000)} the end`)]));

    expect(texts()).toEqual(['[DROPPED:encoded] the end']);
  });

  it('writes no secret value into any file of the store', async () => {
    const tags = ['text', 'reply', 'input', 'output', 'tool', 'call', 'branch', 'native', 'sub', 'row', 'version', 'file'];
    const [text, reply, input, output, tool, callId, branch, native, sub, row, version, file] = tags.map(token) as string[];
    const rows: FormRow[] = [
      prompt(`${text} first`), answer(`${reply}`), prompt(`later ${text}`, { mark: 'later', nativeId: text! }),
      call(callId!, { cmd: `echo ${input}` }, tool!), resultOf(callId!, `${output}`),
      answer('from a subagent', { sub: sub! }),
      unknownRow(row!, 1, 9),
      call('h1', { cmd: `cat .env ${file}` }), resultOf('h1', `KEY=${file}`),
    ];
    const secret = session({ nativeId: native!, gitBranch: branch!, productVersion: version! });

    const result = await ingest(spec(rows, { session: secret }), { indexer: createIndexer() });

    const files = allFiles();
    expect(result.added).toBeGreaterThan(6);
    expect(files.length).toBeGreaterThan(5);
    expect(tags.filter((_, i) => files.some(bytes => bytes.includes(token(tags[i]!))))).toEqual([]);
  });
});

describe('an id that only a rule of the runner finds', () => {
  // The finder of the worker thread: the linear rules and the rules that need the time-bounded runner.
  const find = unwrap(createSpanFinder(RUNNER_ONLY_GITLEAKS_RULES));
  const asked: string[] = [];
  const worker: RedactionRunner = {
    redact: (text, cap) => {
      asked.push(text);
      const window = makeRedactionWindow(text, cap);
      return Promise.resolve(window.ok ? redactWindow(window.value, find) : window);
    },
    close: () => undefined,
  };
  beforeEach(() => asked.splice(0));

  /** A token of the Slack bot form, which only a rule of the runner knows. */
  const slack = (tag: string): string => ['xo', 'xb-', '1234567890-1234567890-', made(tag, 20)].join('');
  const [native, callId, sub, type] = ['native', 'call', 'sub', 'type'].map(slack) as [string, string, string, string];
  const rows: FormRow[] = [
    prompt('start'), call(callId, { cmd: 'ls' }), resultOf(callId, 'index.ts'), unknownRow(type, 1, 9),
  ];
  const inSub: FormRow[] = [answer('from a subagent', { sub })];
  const flagged = (over: Partial<FormSpec> = {}): FormSpec => spec([], {
    session: session({ nativeId: native }), files: { main: rows, [`agent-${sub}.jsonl`]: inSub }, ...over,
  });
  const HASH = /^h:[0-9a-f]{32}$/u;
  const stored = (id: SessionId) => {
    const at = unwrap(pathsForHeader(unwrap(findHeader(p, id))));
    const record = unwrap(readSideFile(p, at));
    if (record.state !== 'known') throw new Error(`side file is ${record.state}`);
    const lines = readFileSync(storePath(p, at.events), 'utf8').split('\n').slice(0, -1);
    return {
      side: record.side, events: lines.map(line => JSON.parse(line) as ArchiveEvent),
      files: Object.keys(unwrap(readSource(p, at))!.files),
    };
  };
  const inFiles = (...values: string[]): boolean[] => {
    const files = allFiles();
    return values.map(value => files.some(bytes => bytes.includes(value)));
  };

  it('stores the keyed hash of a native id, a call id, a subagent id and a row type, and no value', async () => {
    expect([native, callId, sub, type].map(value => unwrap(redactText(value, 8_000)).redactions)).toEqual([0, 0, 0, 0]);

    const result = await ingest(flagged(), { runner: worker, indexer: createIndexer() });

    const { side: kept, events: written, files } = stored(result.sessionId);
    expect(inFiles(native, callId, sub, type)).toEqual([false, false, false, false]);
    expect(kept.native_id).toMatch(HASH);
    expect(kept.unknown.map(item => HASH.test(item.type))).toEqual([true]);
    expect(written.map(event => event.text)).toEqual(['start', '{"cmd":"ls"}', 'index.ts', 'from a subagent']);
    expect(written[1]!.tool_use_id).toMatch(HASH);
    expect(written[2]!.tool_use_id).toBe(written[1]!.tool_use_id);
    expect(written[3]!.agent).toMatch(/^sub:h_[0-9a-f]{32}$/u);
    expect(files.filter(name => /^agent-h_[0-9a-f]{32}\.jsonl$/u.test(name))).toHaveLength(1);
  });

  it('gives each value the same stored form at the next read, and adds no row again', async () => {
    const first = await ingest(flagged(), { runner: worker });
    const before = stored(first.sessionId);

    const more = { main: [...rows, answer('one more')], [`agent-${sub}.jsonl`]: [...inSub, answer('again', { sub })] };
    const second = await ingest(flagged({ files: more }), { runner: worker });

    const after = stored(first.sessionId);
    expect(second.added).toBe(2);
    expect(after.side.native_id).toBe(before.side.native_id);
    expect(after.events.at(-1)!.agent).toBe(before.events[3]!.agent);
    expect(after.files.sort()).toEqual(before.files.sort());
    expect(inFiles(native, callId, sub, type)).toEqual([false, false, false, false]);
  });

  it('fails, and writes no value, when the runner can not run', async () => {
    const off: RedactionRunner = { redact: () => Promise.resolve(err('IO_ERROR')), close: () => undefined };

    const result = await ingestSession(p, formSource(flagged()), { runner: off });

    expect(result).toEqual(err('IO_ERROR'));
    expect(inFiles(native, callId, sub, type)).toEqual([false, false, false, false]);
  });

  it('stores the hash of an id that the runner dropped', async () => {
    const dropping: RedactionRunner = {
      redact: (text, cap) => (text.includes('call_1') ? Promise.resolve(ok(REDACTION_DROP)) : worker.redact(text, cap)),
      close: () => undefined,
    };

    await ingest(spec([call('call_1', { cmd: 'ls' })]), { runner: dropping });

    expect(events()[0]!.tool_use_id).toMatch(HASH);
  });

  it('asks about the ids of many rows in one call, and keeps the plain ones next to a flagged one', async () => {
    const plain = Array.from({ length: 20 }, (_, i) => `c${i}`);

    await ingest(spec(plain.map(id => call(id, { cmd: 'ls' }))), { runner: worker });

    expect(asked.filter(text => text.split('\n').includes('c7'))).toHaveLength(1);

    await ingest(spec([...plain, callId].map(id => call(id, { cmd: 'ls' }))), { runner: worker });

    expect(events().map(event => event.tool_use_id!).slice(0, 20)).toEqual(plain);
    expect(events()[20]!.tool_use_id).toMatch(HASH);
  });

  it('asks about the name of a tool one time for its many calls', async () => {
    const rows = Array.from({ length: 20 }, (_, i) => call(`c${i}`, { cmd: 'ls' }));

    await ingest(spec(rows), { runner: worker });

    expect(asked.filter(text => text === 'exec_command')).toHaveLength(1);
    expect(events().map(event => event.tool)).toEqual(rows.map(() => 'exec_command'));
  });

  it('asks about the name of a tool again where the runner dropped it', async () => {
    let drops = 1;
    const dropping: RedactionRunner = {
      redact: (text, cap) =>
        (text === 'exec_command' && drops-- > 0 ? Promise.resolve(ok(REDACTION_DROP)) : worker.redact(text, cap)),
      close: () => undefined,
    };

    await ingest(spec([call('c1', { cmd: 'ls' }), call('c2', { cmd: 'ls' })]), { runner: dropping });

    expect(events().map(event => event.tool)).toEqual([REDACTION_DROP.text, 'exec_command']);
  });

  it('keeps at most as many types of unknown rows as the side file holds', async () => {
    const many = Array.from({ length: SIDE_LIST_MAX.unknown + 5 }, (_, i) => unknownRow(`type_${i}`, i, 1));

    // The writer cuts its list too. So the test reads the batch that the ingest gives to the writer.
    const written = vi.spyOn(writer, 'writeBatch');

    await ingest(spec([prompt('start'), ...many]));

    expect(written.mock.calls.map(([, batch]) => batch.side?.unknown.length)).toEqual([SIDE_LIST_MAX.unknown]);
    expect(side().unknown).toHaveLength(SIDE_LIST_MAX.unknown);
  });
});

describe('the start and the end of an ingest', () => {
  it.each([
    ['a Claude Code session', { agent: unwrap(parseAgentKey('claude-code')) }],
    ['an empty native id', { nativeId: '' }],
    ['an added name on the reader way', { agent: unwrap(parseAddedAgent('my-agent')) }],
    ['no start time', { startedAt: { at: 'soon', exact: true } }],
  ])('refuses %s', async (_name, over) => {
    const source = formSource(spec([prompt('a')], { session: session(over) }));

    expect(await ingestSession(p, source, { runner })).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('refuses a reader version that the side file can not hold', async () => {
    const source = formSource(spec([prompt('a')], { reader: 'x'.repeat(41) }));

    expect(await ingestSession(p, source, { runner })).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('reads nothing of a session with a tombstone', async () => {
    unwrap(appendFixtureTombstone(p, { n: 1, session_id: SESSION, deleted_at: '2026-12-15T00:00:00Z', reason: 'forget' }));
    let opened = 0;

    const result = await ingest(spec([prompt('a')]), {}, { onOpen: () => { opened += 1; } });

    expect([result.outcome, opened]).toEqual(['tombstoned', 0]);
  });

  it('writes nothing when the consent is not current', async () => {
    const result = await ingest(spec([prompt('a')]), { consent: () => false });

    expect(result).toMatchObject({ outcome: 'refused', added: 0 });
    expect(findHeader(p, SESSION).ok).toBe(false);
  });

  it('writes no new row of a stored session when the consent is not current', async () => {
    await ingest(spec([prompt('a')]));

    const result = await ingest(spec([prompt('a'), prompt('b')]), { consent: () => false });

    expect([result.outcome, result.added, texts()]).toEqual(['refused', 0, ['a']]);
  });

  it('stops when the session is forgotten during the read', async () => {
    const forgotten = { n: 1, session_id: SESSION, deleted_at: '2026-12-15T00:00:00Z', reason: 'forget' as const };
    const forget = (): void => { unwrap(appendFixtureTombstone(p, forgotten)); };

    const result = await ingest(spec([prompt('a')]), {}, { onNext: forget });

    expect(result).toMatchObject({ outcome: 'tombstoned', added: 0 });
    expect(findHeader(p, SESSION).ok).toBe(false);
  });

  it('counts a row whose input no key can hold, and stores nothing of it', async () => {
    // A number that JSON can not hold gives no key. A deep input is a hit of the tool rule, so it has a key.
    await ingest(spec([prompt('a'), call('c1', { cmd: 'ls', timeout: Number.NaN })]));

    expect(texts()).toEqual(['a']);
    expect(side().unknown).toEqual([{ type: 'unwritable-input', count: 1, first: 1, bytes: 0 }]);
  });

  it('keeps the original of a copy and the choice for notes of the first batch', async () => {
    const copy = session({ copyOf: { agent: unwrap(parseAgentKey('opencode')), nativeId: 'ses_abc123' } });
    await ingest(spec([prompt('a')], { session: copy }), { notes: 'skip' });

    await ingest(spec([prompt('a'), prompt('b')]));

    expect(side()).toMatchObject({ copy_of: '78cf4e74-0ce0-8eaf-a260-fa8726ae0027', notes: 'skip' });
  });

  it('starts a new batch before the source text of its rows is too large', async () => {
    const big = 'word '.repeat(2 * 1024 * 1024);
    let appends = 0;

    await ingest(spec([answer(big), answer(`${big}2`)]), { onStep: step => { if (step === 'append') appends += 1; } });

    expect([appends, events().length]).toEqual([2, 2]);
  });

  it('makes the title from the first prompt that a person or a caller wrote', async () => {
    await ingest(spec([prompt('injected', { mark: 'no' }), prompt('  Use\n tabs.  ', { mark: 'later' })]));

    expect(header()).toMatchObject({ title: 'Use tabs.', cwd_rel: '.', git_branch: 'main', status: 'open', cc_version: null });
  });
});

describe('a crash at each write step and a second run', () => {
  const rows = [
    prompt('yes'), prompt('yes'), prompt('word '.repeat(900), { mark: 'later' }),
    call('h1', { cmd: 'cat .env' }), resultOf('h1', 'A=1'), call('c1', { cmd: 'ls' }), resultOf('c1', 'index.ts'),
  ];

  function expected(): { uids: string[]; prompts: unknown } {
    return {
      uids: [
        uid('yes', 0), uid('yes', 1), ...[0, 1, 2].map(piece => uid('word '.repeat(900), 0, { piece })),
        uid('h1\n[DROPPED:secret-file]', 0, { nativeId: 'h1', rowType: 'tool_call' }),
        uid('h1\n[DROPPED:secret-file]', 0, { nativeId: 'h1', rowType: 'tool_result' }),
        uid({ cmd: 'ls' }, 0, { nativeId: 'c1', rowType: 'tool_call' }),
        uid('index.ts', 0, { nativeId: 'c1', rowType: 'tool_result' }),
      ],
      prompts: [[1, 1, 'typed'], [2, 1, 'typed'], [3, 3, 'later']],
    };
  }

  it.each(WRITE_STEPS)('completes a new session after a stop before the %s step', async step => {
    expect(killed(spec(rows), step)).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });

    unwrap(repairAtStart(p));
    await ingest(spec(rows));

    expect(uids()).toEqual(expected().uids);
    expect(side().prompts).toEqual(expected().prompts);
    expect(openPairs()).toEqual({ h1: true });
  });

  it.each(WRITE_STEPS)('completes a stored session after a stop before the %s step', async step => {
    await ingest(spec(rows.slice(0, 1)));

    expect(killed(spec(rows), step)).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
    unwrap(repairAtStart(p));
    await ingest(spec(rows));

    expect(uids()).toEqual(expected().uids);
    expect(side().prompts).toEqual(expected().prompts);
    expect(openPairs()).toEqual({ h1: true });
    expect(offsets()?.files.main).toMatchObject({ offset: rows.length, last_seq: expected().uids.length });
  });
});

describe('a batch that ends between two of its parts', () => {
  // The first part has more events than one write takes, so the store holds rows of the batch before its second part.
  // The rows from 600 on have the texts of the first ones, so equal rows are on the two sides of each border.
  const rows = Array.from({ length: 1_200 }, (_, i) => (i % 4 === 0 ? prompt(`ask ${i % 600}`) : answer(`line ${i % 600}`)));
  const input = (): FormSpec => spec(rows, { chunk: 1_200, slice: 1_100 });
  const expected = rows.map((_, i) => (i % 4 === 0
    ? uid(`ask ${i % 600}`, i < 600 ? 0 : 1) : uid(`line ${i % 600}`, i < 600 ? 0 : 1, { rowType: 'answer' })));

  /** The second part gives an error, as for a file that can not be read. */
  async function unreadable(): Promise<void> {
    const source = formSource(input());
    const read = await ingestSession(p, {
      ...source,
      open(stored) {
        const opened = source.open(stored);
        if (!opened.ok) return opened;
        let part = 0;
        return ok({ ...opened.value, next: () => ((part += 1) === 2 ? err('IO_ERROR') : opened.value.next()) });
      },
    }, { runner });
    expect(read).toEqual(err('IO_ERROR'));
  }

  /** The process ends after the first part. */
  async function stopped(): Promise<void> {
    const run = spawnWithStdin(process.execPath, [...NODE, ingestChild, specFile(input()), 'stop', '1'], { input: '', cwd: p.root });
    expect(run).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });
    unwrap(repairAtStart(p));
  }

  it.each([['an error of the second part', unreadable], ['a crash before the second part', stopped]])(
    'gets the missing rows at the next read and stores no row two times, after %s', async (_name, end) => {
      await end();
      const before = uids();
      expect(before.length > 0 && before.length < 1_100, 'only rows of the first part are stored').toBe(true);
      expect(offsets()).toBeUndefined();

      const next = await ingest(input());

      expect(next.added).toBe(rows.length - before.length);
      expect(uids().join() === expected.join(), 'each row one time, in order').toBe(true);
      expect(side().prompts).toHaveLength(300);
      expect(offsets()?.files.main).toMatchObject({ offset: rows.length, last_seq: rows.length });
      expect((await ingest(input())).added).toBe(0);
    });
});

describe('a read from the start of a session that did not change', () => {
  const ALL = ['side', 'source', 'header', 'state'];
  // An open call, an imported row, an unknown row and a dropped row: each gives a fact or a count.
  const rows = (mark: PromptMark = 'typed', bytes = 120): FormRow[] => [
    prompt('start', { mark }), call('c1', { cmd: 'ls' }), answer('done', { imported: true, time: null }),
    unknownRow('new_row', 3, bytes), { ...common(), type: 'dropped', what: 'picture', imported: false },
  ];
  /** A source that reads each time from the start, like a database. */
  const whole = (given: readonly FormRow[], over: Partial<FormSpec> = {}): FormSpec => spec(given, { always: true, ...over });

  it.each([['one batch', {}], ['many batches', { chunk: 1 }]])('writes no file, over %s', async (_name, over) => {
    await ingest(whole(rows(), over));
    const before = storedFiles(p, SESSION);

    const result = await ingest(whole(rows(), over));

    expect(result).toMatchObject({ outcome: 'done', added: 0, fromStart: true });
    expect(writtenSince(p, SESSION, before)).toEqual([]);
  });

  it('writes the files when only a mark changed', async () => {
    await ingest(whole(rows()));
    const before = storedFiles(p, SESSION);

    await ingest(whole(rows('later')));

    expect(writtenSince(p, SESSION, before)).toEqual(ALL);
    expect(side().prompts).toEqual([[1, 1, 'later']]);
  });

  it('writes the files when only a count changed', async () => {
    await ingest(whole(rows()));
    const before = storedFiles(p, SESSION);

    await ingest(whole(rows('typed', 121)));

    expect(writtenSince(p, SESSION, before)).toEqual(ALL);
    expect(side().unknown).toEqual([{ type: 'new_row', count: 1, first: 3, bytes: 121 }]);
  });

  it('stores a new reader version in one write after the last batch', async () => {
    await ingest(whole(rows()));
    const before = storedFiles(p, SESSION);
    const steps: WriteStep[] = [];

    await ingest(whole(rows(), { reader: '2' }), { onStep: step => steps.push(step) });

    expect(writtenSince(p, SESSION, before)).toEqual(ALL);
    expect([side().reader, steps.filter(step => step === 'side').length]).toEqual(['2', 1]);
  });

  it('is refused with no consent, and writes no file', async () => {
    await ingest(whole(rows()));
    const before = storedFiles(p, SESSION);

    const result = await ingest(whole(rows()), { consent: () => false });

    expect([result.outcome, writtenSince(p, SESSION, before)]).toEqual(['refused', []]);
  });
});

describe('a row that a version without the part rule stored whole', () => {
  const value = `the listed words ${made('part', 12)}`;
  const WHOLE = `.env:3:KEY ${value}\nsrc/app.ts:1:KEY`;
  const CUT = `.env:3:${LISTED_FILE_DROP}\nsrc/app.ts:1:KEY`;
  const RESULT = { rowType: 'tool_result' } as const;

  /** A clean search and its result, which has no id of its own unless `nativeId` gives one. */
  const found = (callId: string, text = WHOLE, nativeId: string | null = null): FormRow[] =>
    [call(callId, { cmd: 'rg -n KEY' }), resultOf(callId, text, { nativeId })];
  const resultEvents = () => events().filter(event => event.kind === 'tool_result');
  const resultUids = () => resultEvents().map(event => event.source_uid);
  const whole = (rows: readonly FormRow[], over: Partial<FormSpec> = {}): FormSpec => spec(rows, { always: true, ...over });

  /** As a version with no rule for the parts: the key and the stored text hold the whole result. */
  async function ingestAsBefore(input: FormSpec): Promise<IngestResult> {
    const spy = vi.spyOn(listedParts, 'withoutListedParts').mockImplementation(text => text);
    try {
      return await ingest(input);
    } finally {
      spy.mockRestore();
    }
  }

  it.each(['from the offset', 'from the start'])(
    'counts equal rows with no id, and stores a fourth one read %s one time', async how => {
      const two = [...found('c1'), ...found('c2')];
      await ingestAsBefore(whole(two));
      const old = [uid(WHOLE, 0, RESULT), uid(WHOLE, 1, RESULT)];
      expect(resultUids()).toEqual(old);

      const three = [...two, ...found('c3')];
      expect(await ingest(whole(three))).toMatchObject({ added: 2 });
      expect(resultUids()).toEqual([...old, uid(CUT, 0, RESULT)]);
      expect(resultEvents().at(-1)?.text).toBe(CUT);
      expect(await ingest(whole(three))).toMatchObject({ added: 0 });

      const four = [...three, ...found('c4')];
      const fourth = await ingest(how === 'from the offset' ? spec(four) : whole(four));

      expect(fourth).toMatchObject({ added: 2, fromStart: how === 'from the start' });
      expect(resultUids()).toEqual([...old, uid(CUT, 0, RESULT), uid(CUT, 1, RESULT)]);
      expect(await ingest(whole(four))).toMatchObject({ added: 0 });
    },
  );

  it('stores two new rows that are equal only after the cut, and neither a second time', async () => {
    const rows = [...found('c1', '.env:3:one\nsrc/app.ts:1:KEY'), ...found('c2', '.env:3:two\nsrc/app.ts:1:KEY')];

    await ingest(whole(rows));

    expect(resultUids()).toEqual([uid(CUT, 0, RESULT), uid(CUT, 1, RESULT)]);
    expect(await ingest(whole(rows))).toMatchObject({ added: 0 });
  });

  /** As a version that had no rule for the call: it read no command in it. */
  const unjudged = (row: FormRow): FormRow =>
    (row.type === 'tool_call' ? { ...row, use: { class: 'other', paths: [], commands: [] } } : row);

  it.each([
    ['cat .aider.chat.history.md', 's1'], ['cat .aider.chat.history.md', null], ['cat .env', 's1'], ['cat .env', null],
  ])('adds no row for `%s` and its result with id %s, which were stored whole', async (cmd, nativeId) => {
    const rows = [call('s1', { cmd }), resultOf('s1', value, { nativeId })];
    await ingest(whole(rows.map(unjudged)));
    expect(texts()).toEqual([`{"cmd":"${cmd}"}`, value]);

    expect(await ingest(whole(rows))).toMatchObject({ outcome: 'done', added: 0 });
    expect(texts()).toEqual([`{"cmd":"${cmd}"}`, value]);
  });

  it.each([['no id', null, null], ['an id', 'c1', 'c2']])(
    'takes a row with %s that both versions stored, and stores one more equal row one time', async (_name, id, next) => {
      const one = found('c1', WHOLE, id);
      await ingest(whole(one));
      await ingestAsBefore(whole(one));
      const both = resultUids();
      expect(resultEvents().map(event => event.text)).toEqual([CUT, WHOLE]);

      expect(await ingest(whole(one))).toMatchObject({ added: 0 });

      const two = [...one, ...found('c2', WHOLE, next)];
      expect(await ingest(whole(two))).toMatchObject({ added: 2 });
      const added = next === null ? uid(CUT, 1, RESULT) : uid(CUT, 0, { ...RESULT, nativeId: next });
      expect(resultUids()).toEqual([...both, added]);
      expect(await ingest(whole(two))).toMatchObject({ added: 0 });
      expect(await ingest(spec([...two, ...found('c3', 'no part', null)]))).toMatchObject({ added: 2 });
    },
  );

  it('counts a row of a copy as held by an original that has the old key', async () => {
    const copy = session({
      agent: unwrap(parseAgentKey('pi')), nativeId: 'copy', copyOf: { agent: CODEX, nativeId: NATIVE },
    });
    await ingestAsBefore(whole([prompt('the original'), ...found('c1')]));
    const taken = found('c1').map((row): FormRow => ({ ...row, imported: true, onlyHere: true } as FormRow));

    const result = await ingest(whole([...taken, prompt('a prompt of the copy')], { session: copy }));

    expect(result).toMatchObject({ outcome: 'done', added: 1 });
  });

  it('adds only the new line of a send that holds an old row', async () => {
    const mine = session({ way: 'add', agent: unwrap(parseAddedAgent('my-agent')) });
    const sent = (rows: readonly FormRow[]) => whole(rows, { session: mine, reader: null });
    const admit = vi.fn(() => ok(true));
    await ingestAsBefore(sent(found('c1')));

    expect(await ingest(sent(found('c1')), { admit })).toMatchObject({ outcome: 'done', added: 0 });
    expect(admit).toHaveBeenLastCalledWith({ newRows: false, newSession: false });
    expect(await ingest(sent([...found('c1'), prompt('one new line')]))).toMatchObject({ outcome: 'done', added: 1 });
  });

  it('gives each stored row of a result the cut text in a replay', async () => {
    const one = found('c1');
    await ingest(whole(one));
    await ingestAsBefore(whole(one));

    const replay = await replayForm(p, {
      paths: paths(), sessionId: SESSION, source: formSource(whole(one)), skipImported: false, redact: runner.redact,
      canRead: () => true, maxChars: 10_000, maxChunks: 1,
    });

    const results = resultUids().map(id => replay?.rows.get(id)?.fresh.text);
    expect([resultUids(), results]).toEqual([[uid(CUT, 0, RESULT), uid(WHOLE, 0, RESULT)], [CUT, CUT]]);
  });

  it('stores a new row with no listed text in any file, and with the key of the cut text', async () => {
    await ingest(spec(found('c1')));

    expect(texts()[1]).toBe(CUT);
    expect(resultUids()).toEqual([uid(CUT, 0, RESULT)]);
    expect(allFiles().some(bytes => bytes.includes(value))).toBe(false);
  });
});
