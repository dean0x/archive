import { execFile } from 'node:child_process';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough, Readable } from 'node:stream';
import { ADD_MAX_INPUT_BYTES, ERROR_MESSAGES, NAMES } from '@internal/contract';
import type { ErrorCode, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_ID, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { builtBin, recordWorkersUrl, workersEnded } from '../../../tests/helpers/built-bin.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { sessionIdFor } from '../../archive/src/agents/identity.js';
import { forgetSessions } from '../../archive/src/forget.js';
import { storePath } from '../../archive/src/guards.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { findHeader } from '../../archive/src/store/headers.js';
import { AGENTS_CACHE_PATH, HELD_PATH, pathsForHeader } from '../../archive/src/store/paths.js';
import { appendTombstone } from '../../archive/src/store/tombstones.js';
import { readInput, runAdd } from '../src/commands/add.js';
import { helpFor } from '../src/usage.js';

// Each command runs the built bin: run `npm run build` first.
const AT = '2026-12-29T09:00:00Z';

let root: string;
let p: ProjectRef;
const others: string[] = [];
beforeEach(() => {
  root = initializedRoot(false);
  p = unwrap(checkActiveProject(root));
});
afterEach(async () => {
  // `add` starts a worker that it does not wait for.
  await workersEnded();
  rmSync(root, { recursive: true, force: true });
  for (const dir of others.splice(0)) rmSync(dir, { recursive: true, force: true });
});

interface Run {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** A command of the built bin with this input. The command can close its input before the end of it. */
function cli(args: readonly string[], input: Buffer | string = '', env: NodeJS.ProcessEnv = {}): Promise<Run> {
  return new Promise(resolve => {
    const child = execFile(process.execPath, ['--import', recordWorkersUrl(), builtBin, ...args],
      { cwd: root, env: { ...process.env, ...env }, timeout: 60_000, killSignal: 'SIGKILL' },
      (failure, stdout, stderr) => resolve({
        status: failure === null ? 0 : typeof failure.code === 'number' ? failure.code : null, stdout, stderr,
      }));
    child.stdin!.on('error', () => undefined);
    child.stdin!.end(input);
  });
}

type Line = Readonly<Record<string, unknown>>;
const prompt = (text: string, more: Line = {}): Line => ({ kind: 'prompt', text, ...more });
const form = (rows: readonly Line[], head: Line = {}): string =>
  [{ archive: 1, agent: 'my-agent', session: 'run-42', folder: root, ...head }, ...rows]
    .map(row => `${JSON.stringify(row)}\n`).join('');
const add = (rows: readonly Line[], head: Line = {}, env: NodeJS.ProcessEnv = {}): Promise<Run> =>
  cli(['add'], form(rows, head), env);

const printed = (added: number, known: number): Run =>
  ({ status: 0, stdout: `added ${added} events, ${known} were there already\n`, stderr: '' });
const no = (code: ErrorCode, detail: string): Run =>
  ({ status: 1, stdout: '', stderr: `${code}: ${ERROR_MESSAGES[code]}\n${detail}\n` });

const idOf = (session = 'run-42'): SessionId =>
  unwrap(sessionIdFor('add', 'my-agent' as Parameters<typeof sessionIdFor>[1], session));
function texts(session = 'run-42'): string[] {
  const header = unwrap(findHeader(p, idOf(session)));
  const file = storePath(p, unwrap(pathsForHeader(header)).events);
  return readFileSync(file, 'utf8').trimEnd().split('\n').map(line => (JSON.parse(line) as { text: string }).text);
}
const everything = (): Record<string, string> => snapshot(root);
const seed = (sessions: number, bytes: number): void => {
  writeFileSync(storePath(p, AGENTS_CACHE_PATH), `${JSON.stringify({
    v: 1, stamp: null, folders: [], sessions: {}, held: [],
    add: { day: new Date().toISOString().slice(0, 10), sessions, bytes },
  })}\n`, { mode: 0o600 });
};
const managed = (): void => writeFileSync(join(root, NAMES.dataDir, NAMES.project), `${JSON.stringify({
  schema: 1, project_id: PROJECT_ID, created_at: '2026-12-14T00:00:00Z', remote: null, managed: true,
})}\n`, { mode: 0o600 });

/** The full example of the design, with the folder of the test. */
const EXAMPLE: readonly Line[] = [
  prompt('Use tabs in this project.', { id: 'm1', time: AT, typed: true }),
  { kind: 'tool_call', tool: 'shell', call: 'c1', input: { command: 'ls src' }, time: '2026-12-29T09:00:04Z' },
  { kind: 'tool_result', call: 'c1', text: 'index.ts\nserver.ts' },
  { kind: 'answer', text: 'I changed the two files to tabs.', id: 'm2', time: '2026-12-29T09:00:20Z' },
];

describe('add', () => {
  it('stores the example, and a second send of it adds nothing', async () => {
    expect(await add(EXAMPLE)).toEqual(printed(4, 0));
    expect(await add(EXAMPLE)).toEqual(printed(0, 4));
  }, 60_000);

  it('gives new events to recall search directly', async () => {
    await add(EXAMPLE);

    const found = await cli(['recall', 'search', 'tabs']);

    expect([found.status, found.stdout.includes('I changed the two files to tabs.')]).toEqual([0, true]);
  }, 60_000);

  it('refuses a second send of new lines with no id before a write, and stores them with ids', async () => {
    await add(EXAMPLE);
    const before = everything();

    const bare = await add([prompt('and keep the line short')]);

    expect(bare).toEqual(no('BAD_INPUT', 'new lines, a line with no id and no call, and another first line than the stored ' +
      'one: send the session from its first line, or give each line an id'));
    expect(everything()).toEqual(before);
    expect(await add([prompt('and keep the line short', { id: 'm3' })])).toEqual(printed(1, 0));
  }, 60_000);

  it('names a cut last line on stderr and exits zero', async () => {
    const run = await cli(['add'], `${form([prompt('first words')])}{"kind":"ans`);

    expect(run).toEqual({ ...printed(1, 0), stderr: 'line 3 is cut and was left out\n' });
  }, 60_000);

  it.each([
    ['a built-in name', { agent: 'codex' }, 'line 1, field "agent": a built-in or reserved agent name'],
    ['a reserved name', { agent: 'cursor' }, 'line 1, field "agent": a built-in or reserved agent name'],
    ['a foreign folder', { folder: '/' }, 'line 1, field "folder": not a folder of this project'],
  ])('refuses %s before a write', async (_name, head, detail) => {
    const before = everything();

    expect(await add(EXAMPLE, head)).toEqual(no('BAD_INPUT', detail));
    expect(everything()).toEqual(before);
  });

  it('refuses a repeated id with other text before a write', async () => {
    const before = everything();

    const run = await add([prompt('one', { id: 'm1' }), prompt('two', { id: 'm1' })]);

    expect(run).toEqual(no('BAD_INPUT', 'line 3, field "id": the same id and kind as an earlier line'));
    expect(everything()).toEqual(before);
  });

  it('takes a line of 256 KiB and refuses one byte more, before a write', async () => {
    const sized = (bytes: number): Line => prompt('x'.repeat(bytes - JSON.stringify(prompt('')).length));
    const before = everything();

    expect(await add([sized(256 * 1024 + 1)])).toEqual(no('INPUT_TOO_LARGE', 'line 2: the line is over 256 KiB'));
    expect(everything()).toEqual(before);
    expect(await add([sized(256 * 1024)])).toEqual(printed(1, 0));
  }, 60_000);

  it('takes 5,000 lines and refuses one more, before a write', async () => {
    const rows = (count: number): Line[] => Array.from({ length: count }, (_, i) => prompt(`word ${i}`));
    const before = everything();

    expect(await add(rows(5_000))).toEqual(no('INPUT_TOO_LARGE', 'line 5001: the input has over 5,000 lines'));
    expect(everything()).toEqual(before);
    expect(await add(rows(4_999))).toEqual(printed(4_999, 0));
  }, 120_000);

  it('takes 16 MiB and refuses one byte more, before a write', async () => {
    const line = `${JSON.stringify(prompt('x'.repeat(250_000)))}\n`;
    const head = form([]);
    const count = Math.floor((ADD_MAX_INPUT_BYTES - head.length) / line.length);
    const empty = `${JSON.stringify(prompt(''))}\n`;
    const rest = ADD_MAX_INPUT_BYTES - head.length - count * line.length - empty.length;
    const exact = Buffer.from(`${head}${line.repeat(count)}${JSON.stringify(prompt('y'.repeat(rest)))}\n`);
    expect(exact.length).toBe(ADD_MAX_INPUT_BYTES);
    const before = everything();

    const over = await cli(['add'], Buffer.concat([exact, Buffer.from('x')]));

    expect(over).toEqual(no('INPUT_TOO_LARGE', `line ${count + 3}: the input is over 16 MiB`));
    expect(everything()).toEqual(before);
    expect(await cli(['add'], exact)).toEqual(printed(count + 1, 0));
  }, 120_000);

  it('refuses the 201st session and the byte over 64 MiB of a day, before a write', async () => {
    const limit = no('INPUT_TOO_LARGE', 'the limit of add for one day is reached: 200 sessions and 64 MiB');
    const size = Buffer.byteLength(form(EXAMPLE));
    seed(200, 0);
    let before = everything();
    expect(await add(EXAMPLE)).toEqual(limit);
    expect(everything()).toEqual(before);

    seed(0, 64 * 1024 * 1024 - size + 1);
    before = everything();
    expect(await add(EXAMPLE)).toEqual(limit);
    expect(everything()).toEqual(before);

    seed(199, 64 * 1024 * 1024 - size);
    expect(await add(EXAMPLE)).toEqual(printed(4, 0));
  }, 60_000);

  it('refuses a managed project and a call inside the archive', async () => {
    expect(await add(EXAMPLE, {}, { [NAMES.internalEnv]: '1' }))
      .toEqual(no('NOT_ACTIVE', 'a call inside the archive takes no add'));
    managed();

    expect(await add(EXAMPLE)).toEqual(no('NOT_ACTIVE', 'a managed project takes no add'));
    expect(findHeader(p, idOf()).ok).toBe(false);
  }, 60_000);

  it.each([[['extra']], [['--held']], [['--held', 'a', 'b']], [['--verbose']]])('refuses the arguments %j', async args => {
    const run = await cli(['add', ...args], form(EXAMPLE));

    expect(run).toEqual({ status: 1, stdout: '', stderr: `BAD_INPUT: ${ERROR_MESSAGES.BAD_INPUT}\n` });
    expect(findHeader(p, idOf()).ok).toBe(false);
  });

  it('prints its usage on stderr when stdin is a terminal', async () => {
    const input = Object.assign(new PassThrough(), { isTTY: true });

    const run = await runAdd([], { cwd: root, env: {}, entry: builtBin, input });

    expect(run).toEqual({ exitCode: 1, stdout: [], stderr: helpFor(['add', '--help']) });
  });

  it('names the two forms, the fields and the limits in its help', async () => {
    const help = await cli(['add', '--help']);

    expect(help.status).toBe(0);
    for (const word of [
      'archive add\n', 'archive add --held <session id>', 'archive', 'agent', 'session', 'folder', 'prompt', 'tool_call',
      'tool_result', 'input', '16 MiB', '5,000', '256 KiB', '200 sessions', '64 MiB',
    ]) expect(help.stdout).toContain(word);
  });
});

describe('two sends at the same time', () => {
  it('add one new line one time', async () => {
    await add(EXAMPLE);
    const rows = [...EXAMPLE, prompt('and keep the line short', { id: 'm3' })];

    const runs = await Promise.all([add(rows), add(rows)]);

    expect(runs.map(run => run.stdout).sort()).toEqual([printed(0, 5).stdout, printed(1, 4).stdout]);
    expect(texts()).toHaveLength(5);
  }, 60_000);
});

describe('add --held', () => {
  const OLD: readonly Line[] = [
    prompt('please never deploy on a friday evening'), prompt('and keep the two release notes short'),
  ];
  const HELD = (): Run => ({
    status: 1, stdout: '',
    stderr: `held: the session is like a forgotten one. To store it, run: archive add --held ${idOf()}\n`,
  });

  async function hold(): Promise<void> {
    await add(OLD, { session: 'old-run' });
    unwrap(forgetSessions(p, [idOf('old-run')]));
    expect(await add(OLD)).toEqual(HELD());
  }

  it('lets a held session in, and the next send stores it', async () => {
    await hold();

    const run = await cli(['add', '--held', idOf()], 'no input is read');

    expect(run).toEqual({ status: 0, stdout: 'the session is let in. Send it again to store it.\n', stderr: '' });
    expect(await add(OLD)).toEqual(printed(2, 0));
  }, 60_000);

  it('refuses an id that is not held, an id with a tombstone and a managed project', async () => {
    await hold();
    const lines = (): boolean => existsSync(storePath(p, HELD_PATH)) &&
      readFileSync(storePath(p, HELD_PATH), 'utf8').includes('let_in');

    expect(await cli(['add', '--held', idOf('unknown-run')])).toEqual(no('NOT_FOUND', 'the session is not held'));
    unwrap(appendTombstone(p, { sessionId: idOf(), reason: 'forget', deletedAt: AT }));
    expect(await cli(['add', '--held', idOf()])).toEqual(no('BAD_INPUT', 'the session was forgotten'));
    managed();
    expect(await cli(['add', '--held', idOf()])).toEqual(no('NOT_ACTIVE', 'a managed project takes no add'));
    expect(lines()).toBe(false);
  }, 60_000);
});

describe('the reader of the input of add', () => {
  it('stops at the first byte over its limit', async () => {
    let pulled = 0;
    const source = new Readable({
      read() {
        pulled += 1;
        this.push(Buffer.alloc(4));
      },
    });

    const read = unwrap(await readInput(source, 10));

    expect(read.length).toBeGreaterThan(10);
    expect(read.length).toBeLessThanOrEqual(14);
    expect(source.destroyed).toBe(true);
    expect(pulled).toBeLessThan(100);
  });

  it('waits for a slow writer to the end of the input', async () => {
    const source = new PassThrough();
    const read = readInput(source, 10);
    source.write('ab');
    await new Promise(resolve => setTimeout(resolve, 1_200));
    source.end('cd');

    expect(unwrap(await read).toString()).toBe('abcd');
  });

  it('gives an error for an input that fails', async () => {
    const source = new PassThrough();
    const read = readInput(source, 10);
    source.destroy(new Error('gone'));

    expect(await read).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
  });
});

describe('the report of add', () => {
  it('says that a part is stored and that the full send can run again', async () => {
    const { reportLines } = await import('../src/commands/add.js');

    expect(reportLines({ outcome: 'refused', code: 'IO_ERROR', detail: null, partial: true })).toEqual({
      exitCode: 1, stdout: [],
      stderr: [`IO_ERROR: ${ERROR_MESSAGES.IO_ERROR}`, 'A part of the session is stored. Send the same full session again.'],
    });
  });
});
