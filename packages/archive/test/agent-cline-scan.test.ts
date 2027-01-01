import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err, parseAgentKey } from '@internal/contract';
import type { ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CLINE_SESSION, age, clineAnswer, clineCall, clinePrompt, clineResult, clineText, documentPath, documentText,
  sessionFolder, writeCline, writeDocument,
} from '../../../tests/helpers/agent-cline.js';
import type { ClineSpec, Raw } from '../../../tests/helpers/agent-cline.js';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText, storedEvents } from '../../../tests/helpers/session-capture.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { coverAllAgents, coverNewAgents } from '../src/agents/decision.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader } from '../src/agents/readers.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanOptions, ScanReport } from '../src/agents/scan.js';
import { forgetSessions } from '../src/forget.js';
import { checkActiveProject } from '../src/project.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

const CLINE = unwrap(parseAgentKey('cline'));
const TABLE = fixedTable('cline');
const SINCE = '2026-12-29T08:00:00.000Z';
const BEFORE = '2026-12-29T07:00:00.000Z';
/** Invented values. No redaction rule masks their line. */
const VALUE = '4821-0093';
const CONTROL = '7350-6612';
const line = (value: string): string => `the gate opens at ${value}`;

let p: ProjectRef;
/** A folder outside the project: the sessions of Cline, and another project. */
let outside: string;
let sessions: string;
let clock: number;
/** The sessions whose rows the reader was asked for, in their order. */
let asked: string[];

beforeEach(() => {
  p = unwrap(checkActiveProject(installedRoot(true)));
  unwrap(repairAtStart(p));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
  outside = realpathSync(mkdtempSync(join(homedir(), 'cline-outside-')));
  sessions = join(outside, 'sessions');
  mkdirSync(sessions);
  clock = Date.parse('2026-12-29T12:00:00.000Z');
  asked = [];
  unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
});
afterEach(() => {
  rmSync(p.root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === CLINE) as AgentReader;
const watched = (): AgentReader => ({
  ...reader(),
  source: (session, key, owner) => {
    asked.push(session.id);
    return reader().source(session, key, owner);
  },
});
const env = (): NodeJS.ProcessEnv => ({ HOME: homedir(), CLINE_SESSION_DATA_DIR: sessions });
const run = async (more: Partial<ScanOptions> = {}): Promise<ScanReport> => unwrap(await scanAgents(p, {
  env: env(), runner: () => linearRunner, table: TABLE, readers: [watched()], now: () => (clock += 1_000), ...more,
}));

const save = (messages: readonly Raw[], over: Partial<ClineSpec> = {}): string =>
  writeCline(sessions, { cwd: p.root, messages, ...over });
const idOf = (native = CLINE_SESSION): SessionId => unwrap(sessionIdFor('reader', CLINE, native));
const stored = (native = CLINE_SESSION): boolean => findHeader(p, idOf(native)).ok;
const texts = (native = CLINE_SESSION): string[] => storedEvents(p, idOf(native)).map(event => event.text);
function side(native = CLINE_SESSION): SideFile {
  const found = unwrap(readSideFile(p, unwrap(pathsForHeader(unwrap(findHeader(p, idOf(native)))))));
  if (found.state !== 'known') throw new Error(found.state);
  return found.side;
}
/** Every name and byte of the data folder. */
const everything = (): string => Object.entries(snapshot(join(p.root, NAMES.dataDir)))
  .map(([name, value]) => `${name}\n${value.startsWith('file ')
    ? Buffer.from(value.split(' ')[2] as string, 'base64').toString('latin1') : value}`)
  .join('\n');

const request = clinePrompt('m01', 'Invented request.');
const answer = clineAnswer('m02', [clineText('Invented answer.'), clineCall('c1', 'run_commands', { commands: ['ls'] })]);
const result = { id: 'm03', role: 'user', ts: Date.parse(SINCE) + 7_200_000, content: [clineResult('c1', 'parser.ts\n')] };

describe('the scan of the Cline sessions', () => {
  it('waits to store an imported session until the project covers all sessions', async () => {
    save([request], { metadata: {
      sessionHistoryOrigin: { mode: 'import' },
      importedFrom: { tool: 'codex', sourceSessionId: 'invented-source', importedAt: new Date(clock).toISOString() },
    } });

    const first = await run();
    expect([first.agents['cline']?.waiting, stored()]).toEqual([1, false]);

    unwrap(coverAllAgents(p, { table: TABLE, clock: () => clock }));
    const second = await run();
    expect([second.agents['cline']?.waiting, texts()]).toEqual([0, ['Invented request.']]);
  });

  it('stores a session once, and reads it again only after its document changed', async () => {
    save([request, answer, result]);

    const first = await run();
    const second = await run();

    expect([first.added, second.added, asked]).toEqual([4, 0, [CLINE_SESSION]]);
    expect(texts()).toEqual(['Invented request.', 'Invented answer.', '{"commands":["ls"]}', 'parser.ts\n']);
    expect([first.agents['cline']?.stored, side().undone]).toEqual([1, []]);
  });

  it('does not read a changed document between the full scans', async () => {
    save([request]);
    await run();
    save([request, answer]);

    const look = await run({ knownOnly: true });
    const full = await run();

    expect([look.added, full.added, asked.length]).toEqual([0, 2, 2]);
  });

  it('reads an empty list of messages one time, and marks nothing', async () => {
    save([request]);
    await run();
    save([]);

    await run();
    await run();

    expect([asked.length, texts(), side().undone]).toEqual([2, ['Invented request.'], []]);
  });

  it('keeps the events and the count of a session whose document was left cut, and reads it again after a change', async () => {
    const path = save([request, clineAnswer('m02', [clineText('Invented answer.')])]);
    await run();
    const before = eventsFileText(p, idOf());
    writeFileSync(path, readFileSync(path).subarray(0, 500));
    age(path);

    const first = await run();
    const second = await run();

    expect([first.agents['cline']?.stored, second.agents['cline']?.stored]).toEqual([1, 1]);
    expect([eventsFileText(p, idOf()), side().undone, asked.length]).toEqual([before, [], 2]);

    save([request, clineAnswer('m02', [clineText('Invented answer.')]), clinePrompt('m03', 'Invented next.')]);

    expect((await run()).added).toBe(1);
    expect(side().undone).toEqual([]);
  });

  it('never gives a wrong row while a second program writes the document in place', { timeout: 60_000 }, async () => {
    const messages = [
      request,
      ...Array.from({ length: 8 }, (_, n) => clineAnswer(`a${n}`, [clineText(`Invented answer ${n}.`)])),
    ];
    const whole = messages.map((_, n) => (n === 0 ? 'Invented request.' : `Invented answer ${n - 1}.`));
    const path = save([request]);
    const versions = join(outside, 'versions.json');
    writeFileSync(versions, JSON.stringify(messages.map((_, n) => documentText({ messages: messages.slice(0, n + 1) }))));
    const writer = fileURLToPath(new URL('../../../tests/helpers/document-writer.ts', import.meta.url));
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', writer, path, versions],
      { stdio: 'pipe', timeout: 40_000, killSignal: 'SIGKILL' });
    const closed = once(child, 'close');
    /** The counts of events that were seen while the program wrote. */
    const seen = new Set<number>();
    try {
      await once(child.stdout, 'data');
      for (let tries = 0; tries < 60; tries += 1) {
        await new Promise(resolve => setTimeout(resolve, 20));
        await run();
        if (!stored()) continue;
        seen.add(texts().length);
        expect(texts()).toEqual(whole.slice(0, texts().length));
        expect(side().undone).toEqual([]);
      }
    } finally {
      child.stdin.end();
      await closed;
    }

    await run();

    expect([seen.size > 0, texts(), side().undone]).toEqual([true, whole, []]);
  });

  const lines = (): number => {
    const path = join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog);
    return existsSync(path) ? readFileSync(path, 'utf8').split('\n').length - 1 : 0;
  };
  const whileClosed = async (folder: string): Promise<ScanReport> => {
    chmodSync(folder, 0o000);
    try {
      return await run();
    } finally {
      chmodSync(folder, 0o700);
    }
  };

  it('gives no count of 0 when the folder of the sessions can not be read', async () => {
    save([request]);
    expect((await run()).agents['cline']?.stored).toBe(1);
    const logged = lines();

    const report = await whileClosed(sessions);

    expect([report.agents['cline'], lines() - logged]).toEqual([undefined, 1]);
    const after = await run();
    expect([after.agents['cline']?.stored, after.added, asked.length, texts()]).toEqual([1, 0, 1, ['Invented request.']]);
  });

  it('gives no lower count when the folder of one session can not be read, and reads the others', async () => {
    const other = '1798534860000_bbbbb';
    save([request]);
    await run();
    save([clinePrompt('m01', 'Invented other request.')], { id: other });

    const report = await whileClosed(sessionFolder(sessions, CLINE_SESSION));

    expect([report.agents['cline'], stored(other), side().undone]).toEqual([undefined, true, []]);
    const after = await run();
    // A session of Cline has one document, so neither one is read again.
    expect([after.agents['cline']?.stored, asked, texts()])
      .toEqual([2, [CLINE_SESSION, other], ['Invented request.']]);
  });

  it('stores no value of the env file from any place of a session', async () => {
    const env = `KEY=${VALUE}`;
    save([
      clinePrompt('m01', `${line(CONTROL)}\n\n<file_content path=".env">\n${env}\n</file_content>`),
      clineAnswer('m02', [clineCall('c1', 'read_files', { files: [{ path: 'a.ts' }, { path: '.env' }] })]),
      { id: 'm03', role: 'user', content: [clineResult('c1', [{ result: env }])] },
      { id: 'm04', role: 'user', content: [{ type: 'file', path: '.env', content: env }] },
    ], { document: { system_prompt: env } });

    await run();

    expect([everything().includes(CONTROL), everything().includes(VALUE)]).toEqual([true, false]);
  });
});

describe('the helpers of a Cline session', () => {
  const helper = (over: Partial<ClineSpec> = {}): void => {
    writeDocument(sessions, {
      messages: [clinePrompt('h1', line(VALUE)), clineAnswer('h2', [clineText('Invented helper answer.')])], ...over,
    }, 'agent_1');
  };
  const HELPER = `${CLINE_SESSION}__agent_1`;

  it('links a helper to its session', async () => {
    save([request]);
    helper();

    await run();

    expect([stored(HELPER), side(HELPER).parent]).toEqual([true, idOf()]);
  });

  it('stores nothing of a session of another project, and nothing of its helper', async () => {
    const other = join(outside, 'other');
    mkdirSync(other);
    runGit(other, ['init', '-q']);
    save([clinePrompt('m01', line(VALUE))], { cwd: other });
    helper();

    await run();

    expect([stored(), stored(HELPER), everything().includes(VALUE)]).toEqual([false, false, false]);
  });

  it.each<readonly [string, Partial<ClineSpec>]>([
    ['began before the consent', { startedAt: BEFORE }],
    ['has a manifest that can not be taken', { manifest: { version: 2 } }],
  ])('stores nothing of the helper of a session that %s', async (_name, over) => {
    save([clinePrompt('m01', line(VALUE))], over);
    helper();

    await run();
    await run();

    expect([stored(), stored(HELPER), everything().includes(VALUE)]).toEqual([false, false, false]);
  });

  it('stores nothing more of the helper of a forgotten session', async () => {
    save([request]);
    await run();
    unwrap(forgetSessions(p, [idOf()]));
    helper();

    await run();

    expect([stored(HELPER), everything().includes(VALUE)]).toEqual([false, false]);
  });
});

describe('a copy of a Cline session', () => {
  const ORIGINAL = '1798534800000_orig1';
  const COPY = '1798534860000_copyA';
  const original = (): void => {
    save([clinePrompt('m01', line(VALUE)), clineAnswer('m02', [clineText('Invented first answer.')])], { id: ORIGINAL });
  };
  const copy = (): void => {
    save([
      clinePrompt('m01', line(VALUE)), clineAnswer('m02', [clineText('Invented first answer.')]),
      clinePrompt('m05', 'Invented prompt after the undo.', { ts: Date.parse('2026-12-29T09:05:00.000Z') }),
    ], { id: COPY, startedAt: '2026-12-29T09:01:00.000Z' });
  };

  it('stores each row one time', async () => {
    original();
    copy();

    await run();
    await run();

    expect([texts(ORIGINAL).length, texts(COPY)]).toEqual([2, ['Invented prompt after the undo.']]);
  });

  it('does not bring back the text of a forgotten original', async () => {
    original();
    await run();
    unwrap(forgetSessions(p, [idOf(ORIGINAL)]));
    copy();

    await run();

    expect([texts(COPY), everything().includes(VALUE)]).toEqual([['Invented prompt after the undo.'], false]);
  });

  const forkOf = (name: string): Partial<ClineSpec> => ({ metadata: { fork: { forkedFromSessionId: name } } });

  it.each<readonly [string, Partial<ClineSpec>]>([['with no mark', {}], ['with the mark of a fork', forkOf(ORIGINAL)]])(
    'does not bring the text of a forgotten and deleted original back through a stored copy %s', async (_name, mark) => {
      const old = [clinePrompt('m01', line(VALUE)), clineAnswer('m02', [clineText('Invented first answer.')])];
      const fresh = clinePrompt('m05', 'Invented new wish.', { ts: Date.parse('2026-12-29T09:05:00.000Z') });
      const later = clineAnswer('m06', [clineText('Invented later answer.')], { ts: Date.parse('2026-12-29T09:06:00.000Z') });
      const write = (messages: readonly Raw[]): void => {
        save(messages, { id: COPY, startedAt: '2026-12-29T09:01:00.000Z', ...mark });
      };
      original();
      write([...old, fresh]);
      await run();
      unwrap(forgetSessions(p, [idOf(ORIGINAL)]));
      rmSync(join(sessions, ORIGINAL), { recursive: true });
      write([...old, fresh, later]);

      await run();

      expect([texts(COPY), everything().includes(VALUE)])
        .toEqual([['Invented new wish.', 'Invented later answer.'], false]);
    });

  it.each<readonly [string, boolean]>([['is stored', false], ['is forgotten', true]])(
    'stores each text one time for a fork of a fork with no message of its own, when the first one %s',
    async (_name, forgotten) => {
      const MIDDLE = '1798534860000_middl';
      const LAST = '1798534920000_lastf';
      const old = [clinePrompt('m01', line(VALUE)), clineAnswer('m02', [clineText('Invented first answer.')])];
      const fresh = clinePrompt('m05', 'Invented new wish.', { ts: Date.parse('2026-12-29T09:05:00.000Z') });
      original();
      if (forgotten) {
        await run();
        unwrap(forgetSessions(p, [idOf(ORIGINAL)]));
      }
      save(old, { id: MIDDLE, startedAt: '2026-12-29T09:01:00.000Z', ...forkOf(ORIGINAL) });
      save([...old, fresh], { id: LAST, startedAt: '2026-12-29T09:02:00.000Z', ...forkOf(MIDDLE) });

      await run();
      await run();

      expect([stored(MIDDLE), texts(LAST)]).toEqual([false, ['Invented new wish.']]);
      expect(everything().includes(VALUE)).toBe(!forgotten);
    });

  it.each<readonly [string, 'source' | 'rows']>([['source', 'source'], ['rows', 'rows']])(
    'reads a copy after its original, also when the %s of the original have to be read again', async (_name, fails) => {
      original();
      copy();
      let failures = 1;
      const failingOnce: AgentReader = {
        ...reader(),
        source: (session, key, owner) => {
          const made = reader().source(session, key, owner);
          if (session.id !== ORIGINAL || failures === 0 || !made.ok) return made;
          failures -= 1;
          return fails === 'source' ? err('CONCURRENT_CHANGE')
            : { ...made, value: { ...made.value, open: () => err('CONCURRENT_CHANGE') } };
        },
      };

      await run({ readers: [failingOnce] });
      const early = stored(COPY);
      await run({ readers: [failingOnce] });
      await run({ readers: [failingOnce] });

      expect([early, texts(ORIGINAL).length, texts(COPY)])
        .toEqual([false, 2, ['Invented prompt after the undo.']]);
    });

  it('loses no row when the original is read after the copy', async () => {
    copy();
    await run();
    original();
    await run();
    await run();

    expect([texts(COPY).length, texts(ORIGINAL).length]).toEqual([3, 2]);
    expect(side(COPY).undone).toEqual([]);
  });
});

it('lists the sessions of the scan one time each', () => {
  save([request]);
  writeFileSync(documentPath(sessions), documentText({ messages: [request] }));

  expect(unwrap(reader().list([sessions, sessions], LIST_LIMITS)).sessions.map(one => one.id)).toEqual([CLINE_SESSION]);
});
