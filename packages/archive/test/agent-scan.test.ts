import { createHash } from 'node:crypto';
import {
  appendFileSync, chmodSync, existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, truncateSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { NAMES, err, ok, parseAgentKey } from '@internal/contract';
import type { AgentKey, ErrorCode, ProjectRef, Result, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSession, linearRunner, said } from '../../../tests/helpers/agent-session.js';
import { CLAUDE_ONLY, fixedTable as activeIn } from '../../../tests/helpers/agent-table.js';
import { addSession } from '../src/agents/add.js';
import { agentSessionCounts } from '../src/agents/counts.js';
import type { AgentSessionCounts } from '../src/agents/counts.js';
import type { RedactionRunner } from '../src/redact/runner.js';
import { PROJECT_ID, initializedRoot, installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  rolloutLine as line, rolloutName as fileName, rolloutText as textOf, thread, writeRollout,
} from '../../../tests/helpers/codex-rollout.js';
import type { Rollout } from '../../../tests/helpers/codex-rollout.js';
import { formSource } from '../../../tests/helpers/form-source.js';
import { initGitRepo, runGit } from '../../../tests/helpers/git.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import * as fsx from '../src/fsx.js';
import {
  MAX_CACHE_BYTES, MAX_CACHE_FOLDERS, MAX_CACHE_SESSIONS, readCache, updateCache, writeCache,
} from '../src/agents/cache.js';
import type { AgentsCache, CacheChange, CacheEntry, SessionState } from '../src/agents/cache.js';
import { coverAllAgents, coverNewAgents } from '../src/agents/decision.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { CODEX_READER } from '../src/agents/codex.js';
import { readSideJson } from '../src/agents/files.js';
import { KIMI_READER } from '../src/agents/kimi.js';
import { GEMINI_READER } from '../src/agents/gemini.js';
import { AIDER_READER } from '../src/agents/aider.js';
import { CLINE_READER } from '../src/agents/cline.js';
import { CRUSH_READER } from '../src/agents/crush.js';
import { GOOSE_READER } from '../src/agents/goose.js';
import { OPENCODE_READER } from '../src/agents/opencode.js';
import { QWEN_READER } from '../src/agents/qwen.js';
import { PI_READER } from '../src/agents/pi.js';
import type { FormRow } from '../src/agents/form.js';
import { MAX_PLAIN_BYTES } from '../src/agents/lines.js';
import { AGENT_READERS, LIST_LIMITS, listFiles } from '../src/agents/readers.js';
import type { AgentReader, ListLimits, ListedSession } from '../src/agents/readers.js';
import { MAX_GIT_TRIES, scanAgents } from '../src/agents/scan.js';
import type { ScanOptions, ScanReport } from '../src/agents/scan.js';
import type { AgentTable } from '../src/agents/table.js';
import { forgetSessions } from '../src/forget.js';
import { guardPath, storePath } from '../src/guards.js';
import { writeProjectMode } from '../src/install/project-mode.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { readSideFile } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { appendHeld } from '../src/store/held.js';
import { createWorkerPid } from '../src/capture/pid.js';
import { searchAfterWait } from '../src/recall/engine.js';
import { AGENTS_CACHE_PATH, AGENTS_PATH, HELD_PATH, pathsForHeader } from '../src/store/paths.js';
import { SESSION as CLAUDE_SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { repairAtStart } from '../src/store/repair.js';

/** Each path that was opened. */
const opened = vi.hoisted(() => [] as string[]);
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const openSync: typeof actual.openSync = (path, flags, mode) => {
    opened.push(String(path));
    return actual.openSync(path, flags, mode);
  };
  return { ...actual, default: { ...actual, openSync }, openSync };
});

const codex = AGENT_READERS.find(reader => reader.agent === 'codex') as AgentReader;
const KEY = Buffer.alloc(32, 7);
const AT = '2026-12-29T09:00:00.000Z';

let codexHome: string;
let outside: string;
beforeEach(() => {
  codexHome = realpathSync(mkdtempSync(join(homedir(), 'codex-home-')));
  outside = realpathSync(mkdtempSync(join(homedir(), 'codex-outside-')));
});
afterEach(() => {
  rmSync(codexHome, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const rollout = (id: string, spec: Rollout = {}): string => writeRollout(codexHome, id, spec);

const places = (): readonly string[] => [join(codexHome, 'sessions'), join(codexHome, 'archived_sessions')];
const listed = (limits: ListLimits = LIST_LIMITS) => unwrap(codex.list(places(), limits));
const ids = (sessions: readonly ListedSession[]): readonly string[] => sessions.map(session => session.id).toSorted();
const sessionOf = (id: string): ListedSession => listed().sessions.find(session => session.id === id) as ListedSession;

describe('the cache of the scan', () => {
  const HASH = 'a'.repeat(32);
  const OTHER_HASH = 'b'.repeat(32);
  const SESSION = unwrap(sessionIdFor('reader', unwrap(parseAgentKey('codex')), thread(1)));
  let p: ProjectRef;
  let path: string;
  beforeEach(() => {
    p = unwrap(checkActiveProject(initializedRoot(true)));
    unwrap(repairAtStart(p));
    path = storePath(p, AGENTS_CACHE_PATH);
  });
  afterEach(() => {
    rmSync(p.root, { recursive: true, force: true });
  });

  const ours = (state: SessionState): CacheEntry =>
    ({ kind: 'ours', id: SESSION, start: AT, from: [OTHER_HASH], state, sig: HASH, cover: '', pass: '' });
  const change = (over: Partial<CacheChange> = {}): CacheChange =>
    ({ sessions: new Map(), folders: [], stamp: null, listed: new Set(), ...over });
  const put = (content: unknown): void => writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
  const stored = (): AgentsCache => unwrap(readCache(p));
  const EMPTY = { sessions: new Map(), folders: [], stamp: null };

  it('is empty when there is no file', () => {
    expect(stored()).toEqual(EMPTY);
  });

  it('keeps each kind of entry', () => {
    const entries = new Map<string, CacheEntry>([
      [HASH, ours('held')],
      [OTHER_HASH, { kind: 'other' }],
      ['c'.repeat(32), { kind: 'gone', day: '2026-12-29', folders: 2 }],
      ['d'.repeat(32), { kind: 'open', tries: 3, pass: AT }],
      ['1'.repeat(32), { kind: 'open', tries: MAX_GIT_TRIES, pass: AT, beside: HASH }],
      ['e'.repeat(32), { kind: 'bad', sig: HASH }],
      ['f'.repeat(32), { kind: 'large', sig: HASH, name: 'rollout-invented.jsonl.zst' }],
      ['0'.repeat(32), { kind: 'large', sig: HASH }],
    ]);

    unwrap(writeCache(p, change({ sessions: entries, folders: ['/invented/work'], stamp: AT })));

    expect(stored()).toEqual({ sessions: entries, folders: ['/invented/work'], stamp: AT });
    expect(JSON.parse(readFileSync(path, 'utf8'))).toEqual(expect.objectContaining({ held: [SESSION] }));
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  const good = { v: 1, stamp: null, folders: [], sessions: {}, held: [] };

  it('keeps the count of the sessions that wait until a writer gives a new one', () => {
    unwrap(writeCache(p, change({ unread: 3 })));

    unwrap(writeCache(p, change({ folders: ['/invented/one'] })));
    unwrap(updateCache(p, present => ({ cache: { ...present, tried: 1 }, value: undefined })));
    expect(stored().unread).toBe(3);

    unwrap(writeCache(p, change({ unread: 0 })));
    expect(stored().unread).toBe(0);
  });

  it.each([
    ['a count of waiting sessions that is no count', { ...good, unread: -1 }],
    ['bytes that are not JSON', '{'],
    ['another version', { ...good, v: 2 }],
    ['a field that it does not know', { ...good, more: 1 }],
    ['a missing field', { v: 1, stamp: null, folders: [], sessions: {} }],
    ['a folder that is not absolute', { ...good, folders: ['work'] }],
    ['a key that is no hash', { ...good, sessions: { __proto__x: { kind: 'other' } } }],
    ['an entry of an unknown kind', { ...good, sessions: { [HASH]: { kind: 'new' } } }],
    ['an entry of another project with a field more', { ...good, sessions: { [HASH]: { kind: 'other', name: 'x' } } }],
    ['an entry with a wrong value', { ...good, sessions: { [HASH]: { ...ours('done'), state: 'gone' } } }],
    ['a signature of the files beside a session that is no digest',
      { ...good, sessions: { [HASH]: { kind: 'open', tries: 1, pass: '', beside: 'x' } } }],
    ['more bytes than the limit', `${JSON.stringify(good)}${' '.repeat(MAX_CACHE_BYTES)}`],
  ])('counts a file with %s as empty, and writes over it', (_name, content) => {
    put(content);

    expect(stored()).toEqual(EMPTY);
    unwrap(writeCache(p, change({ stamp: AT })));

    expect(stored().stamp).toBe(AT);
  });

  it('keeps what another writer added, and only adds folders', () => {
    unwrap(writeCache(p, change({ sessions: new Map([[HASH, ours('done')]]), folders: ['/invented/one'], stamp: AT })));

    unwrap(writeCache(p, change({ sessions: new Map([[OTHER_HASH, { kind: 'other' }]]), folders: ['/invented/two'] })));

    expect(stored()).toEqual({
      sessions: new Map<string, CacheEntry>([[HASH, ours('done')], [OTHER_HASH, { kind: 'other' }]]),
      folders: ['/invented/one', '/invented/two'], stamp: AT,
    });
  });

  const COUNTS = {
    cover: '', stored: 1, waiting: 0, folderGone: 0, noAnswer: 0, held: 0, overLimit: 0, tooLarge: 0, unknownRows: 0,
  };

  it('keeps the counts of the agents until a change gives new ones', () => {
    unwrap(writeCache(p, change({ counts: { codex: COUNTS } })));

    unwrap(writeCache(p, change({ unread: 2 })));
    unwrap(updateCache(p, present => ({ cache: { ...present, tried: 1 }, value: undefined })));
    expect(stored().counts).toEqual({ codex: COUNTS });

    unwrap(writeCache(p, change({ counts: { opencode: COUNTS } })));
    expect(stored().counts).toEqual({ opencode: COUNTS });
  });

  it('keeps the count of the sessions that began in another folder, which can be left out', () => {
    const counts = { goose: { ...COUNTS, startedElsewhere: 2 }, codex: COUNTS };

    unwrap(writeCache(p, change({ counts })));

    expect(stored().counts).toEqual(counts);
  });

  it.each([
    ['a count of sessions begun elsewhere that is no count', { codex: { ...COUNTS, startedElsewhere: -1 } }],
    ['a count that is below 0', { codex: { ...COUNTS, stored: -1 } }],
    ['a count that is no whole number', { codex: { ...COUNTS, unknownRows: 1.5 } }],
    ['a count that is missing', { codex: { cover: '', stored: 1 } }],
    ['a field that it does not know', { codex: { ...COUNTS, names: [] } }],
    ['a name that is no agent', { 'No Agent': COUNTS }],
    ['a list of counts', [COUNTS]],
    ['an entry with a bad count of unknown rows', undefined],
  ])('counts a file with %s of an agent as empty', (_name, counts) => {
    put(counts === undefined
      ? { ...good, sessions: { [HASH]: { ...ours('done'), unknownRows: -1 } } }
      : { ...good, counts });

    expect(stored()).toEqual(EMPTY);
  });

  it('keeps at most the limit of folders, the earlier ones first, and says so', () => {
    const many = Array.from({ length: MAX_CACHE_FOLDERS + 1 }, (_value, at) => `/invented/${at}`);

    const written = unwrap(writeCache(p, change({ folders: many })));

    expect(written.limited).toBe(true);
    expect([stored().folders.length, stored().folders[0]]).toEqual([MAX_CACHE_FOLDERS, '/invented/0']);
  });

  it('keeps the listed sessions when there are more than the limit', () => {
    const many = new Map<string, CacheEntry>(Array.from({ length: MAX_CACHE_SESSIONS }, (_value, at) =>
      [at.toString(16).padStart(32, '0'), { kind: 'other' }] as const));
    unwrap(writeCache(p, change({ sessions: many })));

    const written = unwrap(writeCache(p, change({ sessions: new Map([[HASH, { kind: 'other' }]]), listed: new Set([HASH]) })));

    expect(written.limited).toBe(true);
    expect([stored().sessions.size, stored().sessions.has(HASH)]).toEqual([MAX_CACHE_SESSIONS, true]);
  });

  it('is written under the main lock', () => {
    const inside = unwrap(withLock(p, 100, 5_000, () => ok(writeCache(p, change({ stamp: AT }), { waitMs: 0 }))));

    expect(inside).toEqual({ ok: false, error: expect.objectContaining({ code: 'LOCK_BUSY' }) });
    expect(stored()).toEqual(EMPTY);
  });

  it('is a file that the store guards know, and a link in its place is refused', () => {
    put(good);
    expect(guardPath(p, AGENTS_CACHE_PATH, 'read').ok).toBe(true);
    rmSync(path);
    symlinkSync(join(outside, 'target'), path);

    expect(readCache(p)).toEqual({ ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) });
    expect(writeCache(p, change())).toEqual({ ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) });
  });
});

const CODEX = unwrap(parseAgentKey('codex'));
const TABLE = activeIn('codex');
const SINCE = '2026-12-20T00:00:00.000Z';
const BEFORE = '2026-12-19T09:00:00.000Z';
const AFTER = '2026-12-21T09:00:00.000Z';
const day = (n: number): string => `2026-12-${String(n).padStart(2, '0')}T09:00:00.000Z`;

/** Two messages that are long enough to give a digest each. */
const LONG = [
  'Invented request about the parser of the order file. '.repeat(100),
  'Invented request about the tests of the order file. '.repeat(100),
];

describe('the scan', () => {
  let p: ProjectRef;
  let clock: number;
  beforeEach(() => {
    p = unwrap(checkActiveProject(installedRoot(true)));
    unwrap(repairAtStart(p));
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    clock = Date.parse('2026-12-29T12:00:00.000Z');
    opened.length = 0;
  });
  afterEach(() => {
    rmSync(p.root, { recursive: true, force: true });
  });

  const env = (): NodeJS.ProcessEnv => ({ HOME: homedir(), CODEX_HOME: codexHome });
  const scanned = (over: Partial<ScanOptions> = {}): ReturnType<typeof scanAgents> => scanAgents(p, {
    env: env(), runner: () => linearRunner, table: TABLE, now: () => (clock += 1_000), ...over,
  });
  const run = async (over: Partial<ScanOptions> = {}): Promise<ScanReport> => unwrap(await scanned(over));
  const firstWorker = (table: AgentTable = TABLE): void => {
    unwrap(coverNewAgents(p, 'hook', { table, clock: () => Date.parse(SINCE) }));
  };
  const init = (table: AgentTable = TABLE): void => {
    unwrap(coverAllAgents(p, { table, clock: () => Date.parse(SINCE) }));
  };
  const mine = (n: number, spec: Rollout = {}): string => rollout(thread(n), { cwd: p.root, at: AFTER, ...spec });
  const say = (path: string, message: string): void =>
    appendFileSync(path, line(AFTER, 'event_msg', { type: 'user_message', message }));
  const idOf = (nativeId: string, agent: AgentKey = CODEX): SessionId => unwrap(sessionIdFor('reader', agent, nativeId));
  const header = (n: number) => findHeader(p, idOf(thread(n)));
  const stored = (...numbers: readonly number[]): boolean[] => numbers.map(n => header(n).ok);
  const notesOf = (n: number): string | undefined => {
    const record = unwrap(readSideFile(p, unwrap(pathsForHeader(unwrap(header(n))))));
    return record.state === 'known' ? record.side.notes : undefined;
  };
  const cache = (): AgentsCache => unwrap(readCache(p));
  const entries = (): readonly CacheEntry[] => [...cache().sessions.values()];
  const counts = (report: ScanReport, agent = 'codex') => report.agents[agent];
  const log = (): string => {
    const path = join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog);
    return existsSync(path) ? readFileSync(path, 'utf8') : '';
  };
  /** Every name and byte of the data folder. */
  const everything = (): string => Object.entries(snapshot(join(p.root, NAMES.dataDir)))
    .map(([name, value]) => `${name}\n${value.startsWith('file ')
      ? Buffer.from(value.split(' ')[2] as string, 'base64').toString('latin1') : value}`)
    .join('\n');

  /** A reader that records each call. */
  function spied(reader: AgentReader = codex) {
    const calls = { list: 0, head: [] as string[], source: [] as string[] };
    const spy: AgentReader = {
      agent: reader.agent,
      version: reader.version,
      list: (places, limits) => {
        calls.list += 1;
        return reader.list(places, limits);
      },
      head: (session, key) => {
        calls.head.push(session.id);
        return reader.head(session, key);
      },
      source: (session, key) => {
        calls.source.push(session.id);
        return reader.source(session, key);
      },
      tooLarge: (session, key) => reader.tooLarge(session, key),
    };
    return { calls, readers: [spy] };
  }

  interface Invented {
    readonly id: string;
    readonly start: string;
    readonly folder?: string;
    readonly parent?: string;
    /** The rows of this session, before those of its reader. */
    readonly rows?: readonly FormRow[];
  }

  /** A reader of invented sessions for an agent that has none. Each session has one prompt, or the `rows`. */
  function invented(
    name: string, sessions: readonly Invented[], events: string[] = [],
    { version = '1', rows }: { readonly version?: string; readonly rows?: readonly FormRow[] } = {},
  ): AgentReader {
    const agent = unwrap(parseAgentKey(name));
    const of = (id: string): Invented => sessions.find(session => session.id === id) as Invented;
    return {
      agent,
      version,
      list: () => ok({
        sessions: sessions.map(({ id }) => {
          const path = join(outside, `${name}-${id}`);
          // Written one time, as the file of a session that does not change.
          if (!existsSync(path)) writeFileSync(path, id);
          return { id, files: [{ path, place: outside, name: id, size: 1, mtimeMs: 1 }] };
        }),
        limited: false,
      }),
      head: ({ id }) => {
        const { start, folder = p.root, parent } = of(id);
        return ok({ nativeId: id, folder, startedAt: start, parents: parent === undefined ? [] : [parent] });
      },
      source: ({ id }) => {
        const { start, folder = p.root, parent = null } = of(id);
        events.push(`make ${id}`);
        return ok(formSource({
          session: {
            agent, way: 'reader', nativeId: id, folder, startedAt: { at: start, exact: true }, productVersion: null,
            gitBranch: null, copyOf: null, parent,
          },
          reader: version, files: { main: of(id).rows ?? rows ?? [said(`Invented request of ${name} ${id}.`)] },
        }, { onNext: () => events.push(`read ${id}`) }));
      },
      tooLarge: () => undefined,
    };
  }

  describe('who is read', () => {
    it.each([['before', false], ['after', true]])(
      'lists, opens and writes nothing in a managed project, %s consent', async (_name, consent) => {
        mine(1);
        firstWorker();
        writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), `${JSON.stringify({
          schema: 1, project_id: PROJECT_ID, created_at: '2026-12-14T00:00:00Z', remote: null, managed: true,
        })}\n`);
        const { calls, readers } = spied();
        const before = everything();
        opened.length = 0;

        const report = await run({ readers, consent: () => consent });

        expect([report.outcome, calls.list, opened.filter(path => path.startsWith(codexHome)).length]).toEqual(['managed', 0, 0]);
        expect(everything() === before).toBe(true);
      });

    it.each([
      ['no decision file', () => undefined],
      ['a damaged decision file', () => writeFileSync(storePath(p, AGENTS_PATH), '{', { mode: 0o600 })],
    ])('reads nothing with %s', async (_name, arrange) => {
      mine(1);
      arrange();
      const { calls, readers } = spied();

      const report = await run({ readers });

      expect([report.outcome, calls.list, existsSync(storePath(p, AGENTS_CACHE_PATH))]).toEqual(['no-decision', 0, false]);
    });

    it.each([
      ['off', () => writeFileSync(storePath(p, AGENTS_PATH), JSON.stringify({
        v: 1, agents: { codex: { since: SINCE, scope: 'all' } }, off: ['codex'],
      }), { mode: 0o600 }), TABLE],
      ['not named by the file', () => init(activeIn('gemini-cli')), TABLE],
      ['not active', () => init(), CLAUDE_ONLY],
    ])('does not read an agent that is %s', async (_name, arrange, table) => {
      mine(1);
      arrange();
      const { calls, readers } = spied();

      const report = await run({ readers, table });

      expect([report.outcome, calls.list, stored(1)]).toEqual(['no-agent', 0, [false]]);
    });

    it('never reads Claude Code', async () => {
      init();
      const { calls, readers } = spied(invented('claude-code', [{ id: thread(1), start: AFTER }]));

      await run({ readers });

      expect(calls.list).toBe(0);
    });

    it('reads with the readers of the product when the caller gives none', async () => {
      mine(1);
      init();

      const report = await run();

      expect([Object.keys(report.agents), stored(1)]).toEqual([['codex'], [true]]);
    });

    const both = activeIn('codex', 'gemini-cli');
    it.each([
      ['a home variable that is not absolute', { CODEX_HOME: 'codex' }, both],
      ['a place that the table does not have', {},
        both.map(row => (row.key === 'codex' ? { ...row, variables: [], place: null } : row))],
    ])('does not read an agent with %s, and reads the others', async (_name, over, table) => {
      mine(1);
      init(both);
      const gemini = invented('gemini-cli', [{ id: 'g1', start: AFTER }]);

      const report = await run({ env: { ...env(), ...over }, table, readers: [codex, gemini] });

      expect(Object.keys(report.agents)).toEqual(['gemini-cli']);
      expect(stored(1)).toEqual([false]);
      expect(report.added).toBeGreaterThan(0);
    });

    it('asks the caller for the runner, and stops when the consent is not current', async () => {
      mine(1);
      init();
      let asked = 0;

      expect(await scanned({ consent: () => false })).toEqual({ ok: false, error: expect.objectContaining({ code: 'NOT_ACTIVE' }) });
      expect([stored(1), existsSync(storePath(p, AGENTS_CACHE_PATH))]).toEqual([[false], false]);
      await run({ runner: () => { asked += 1; return linearRunner; }, consent: () => true });

      expect([asked, stored(1)]).toEqual([1, [true]]);
    });
  });

  describe('the project of a session', () => {
    let second: string;
    beforeEach(() => {
      second = join(outside, 'zebraquartz-second');
      mkdirSync(second);
      initGitRepo(second);
    });

    it('keeps nothing of a session of another project but a keyed digest', async () => {
      mine(1);
      const otherStart = '2026-12-27T03:14:15.926Z';
      rollout(thread(2), { cwd: second, at: otherStart, prompts: ['Invented marmalade request.'] });
      init();
      const { calls, readers } = spied();

      const report = await run({ readers });

      expect([stored(1, 2), calls.source]).toEqual([[true, false], [thread(1)]]);
      const seen = `${everything()}\n${log()}\n${JSON.stringify(report)}`;
      for (const part of ['zebraquartz', second, thread(2), idOf(thread(2)), otherStart, 'marmalade', outside]) {
        expect([part, seen.includes(part)]).toEqual([part, false]);
      }
      expect(entries().filter(entry => entry.kind === 'other')).toEqual([{ kind: 'other' }]);
    });

    it.each([['a fork', { fork: thread(2) }], ['a subagent', { parent: thread(2) }]])(
      'names no session of another project as the origin of %s', async (_name, origin) => {
        mine(1, origin);
        rollout(thread(2), { cwd: second, at: AFTER });
        init();

        await run();

        expect(stored(1)).toEqual([true]);
        const seen = everything();
        expect([seen.includes(thread(2)), seen.includes(idOf(thread(2)))]).toEqual([false, false]);
      });

    it('takes the first folder of a session, also when it moves later', async () => {
      const moved = (path: string, cwd: string): void => appendFileSync(path, line(AFTER, 'turn_context', { cwd }));
      moved(mine(1), second);
      moved(rollout(thread(2), { cwd: second, at: AFTER }), p.root);
      init();

      await run();

      expect(stored(1, 2)).toEqual([true, false]);
    });

    it('leaves a session with no answer of Git open, and stops after 20 tries', async () => {
      const slow = join(outside, 'slow');
      mkdirSync(slow);
      rollout(thread(1), { cwd: slow, at: AFTER });
      init();
      const { calls, readers } = spied();
      const results: ScanReport[] = [];

      for (let pass = 0; pass < MAX_GIT_TRIES + 3; pass += 1) {
        results.push(await run({ readers, roots: new Map([[slow, err('GIT_FAILED')]]) }));
      }

      expect([calls.head.length, calls.source.length]).toEqual([MAX_GIT_TRIES, 0]);
      expect([counts(results[0] as ScanReport)?.noAnswer, counts(results.at(-1) as ScanReport)?.noAnswer]).toEqual([1, 1]);
    });

    it('reads a session of a removed worktree of the project, and counts another missing folder', async () => {
      const worktree = join(outside, 'worktree');
      runGit(p.root, ['worktree', 'add', worktree, '-b', 'feature']);
      mine(1);
      init();
      await run();
      expect(cache().folders).toContain(worktree);
      rmSync(worktree, { recursive: true });
      runGit(p.root, ['worktree', 'prune']);
      mine(2, { cwd: worktree });
      mine(3, { cwd: join(worktree, 'below') });
      mine(4, { cwd: join(outside, 'never-known') });
      mine(5, { cwd: `${worktree}-next` });

      const report = await run();

      expect(stored(2, 3, 4, 5)).toEqual([true, true, false, false]);
      expect(counts(report)?.folderGone).toBe(2);
      expect(cache().folders).toEqual([p.root, worktree]);
    });

    it('counts a missing folder below the project root, which can have been its own repository', async () => {
      const client = join(p.root, 'client');
      mkdirSync(client);
      initGitRepo(client);
      rmSync(client, { recursive: true });
      mine(1, { cwd: client });
      mine(2, { cwd: join(p.root, 'removed', 'deeper') });
      init();

      const report = await run();

      expect([stored(1, 2), counts(report)?.folderGone]).toEqual([[false, false], 2]);
    });

    it('reads a session of a removed worktree inside the project root, and counts a missing folder of one that is there',
      async () => {
        const removed = join(p.root, 'inside-removed');
        const kept = join(p.root, 'inside-kept');
        runGit(p.root, ['worktree', 'add', removed, '-b', 'inside-removed']);
        runGit(p.root, ['worktree', 'add', kept, '-b', 'inside-kept']);
        mine(1);
        init();
        await run();
        rmSync(removed, { recursive: true });
        runGit(p.root, ['worktree', 'prune']);
        mine(2, { cwd: removed });
        mine(3, { cwd: join(removed, 'below') });
        mine(4, { cwd: join(kept, 'missing') });

        const report = await run();

        expect([stored(2, 3, 4), counts(report)?.folderGone]).toEqual([[true, true, false], 1]);
      });

    it('stores a session with a gone folder the day after the folder is made again', async () => {
      const folder = join(p.root, 'later');
      mine(1, { cwd: folder });
      init();
      await run();
      expect(stored(1)).toEqual([false]);
      mkdirSync(folder);
      await run();
      expect(stored(1)).toEqual([false]);
      clock += 24 * 60 * 60 * 1_000;

      await run();

      expect(stored(1)).toEqual([true]);
    });

    it('stores the new lines of a stored session whose folder is gone later', async () => {
      const folder = join(p.root, 'later');
      mkdirSync(folder);
      const path = mine(1, { cwd: folder });
      init();
      await run();
      expect(stored(1)).toEqual([true]);
      rmSync(folder, { recursive: true });
      appendFileSync(path, line(AFTER, 'event_msg', { type: 'user_message', message: 'Invented next request.' }));
      clock += 24 * 60 * 60 * 1_000;

      const report = await run();

      expect([report.added, counts(report)?.folderGone, counts(report)?.stored]).toEqual([1, 0, 1]);
    });

    it('counts a missing folder in another project inside the project as another project', async () => {
      const nested = join(p.root, 'nested');
      mkdirSync(nested);
      initGitRepo(nested);
      mine(1, { cwd: join(nested, 'removed') });
      init();

      await run();

      expect([stored(1), entries().map(entry => entry.kind)]).toEqual([[false], ['other']]);
    });

    it('counts a missing folder below the root of a project with no Git', async () => {
      rmSync(p.root, { recursive: true, force: true });
      p = unwrap(checkActiveProject(installedRoot()));
      unwrap(repairAtStart(p));
      const nested = join(p.root, 'nested');
      mkdirSync(nested);
      initGitRepo(nested);
      mine(1, { cwd: join(p.root, 'removed', 'deeper') });
      mine(2, { cwd: join(nested, 'removed') });
      mine(3, { cwd: join(outside, 'never-known') });
      mine(4, { cwd: `${p.root}-next` });
      init();

      const report = await run();

      expect([stored(1, 2, 3, 4), counts(report)?.folderGone]).toEqual([[false, false, false, false], 3]);
    });

    it('tries a session with a gone folder again when the list grew, or one time a day', async () => {
      const worktree = join(outside, 'later-worktree');
      mine(1, { cwd: worktree });
      init();
      const { calls, readers } = spied();
      await run({ readers });
      await run({ readers });
      expect(calls.head.length).toBe(1);
      clock += 24 * 60 * 60 * 1_000;
      await run({ readers });
      expect(calls.head.length).toBe(2);

      runGit(p.root, ['worktree', 'add', worktree, '-b', 'feature']);
      rmSync(worktree, { recursive: true });
      await run({ readers });

      expect([calls.head.length, stored(1)]).toEqual([3, [true]]);
    });

    it('keeps at most the limit of work folders, and says so', async () => {
      mine(1);
      init();
      const many = Array.from({ length: MAX_CACHE_FOLDERS + 1 }, (_value, at) => `/invented/${at}`);

      const report = await run({ worktrees: () => ok(many) });

      expect([cache().folders.length, report.limits.includes('folders')]).toEqual([MAX_CACHE_FOLDERS, true]);
    });

    it('reads a file inside the project only if Git says that it is not tracked', async () => {
      codexHome = join(p.root, 'agent-home');
      const tracked = mine(1);
      mine(2);
      runGit(p.root, ['add', '--', tracked]);
      init();
      const { calls, readers } = spied();

      await run({ readers });

      expect([stored(1, 2), calls.head]).toEqual([[false, true], [thread(2)]]);
    });

    it('reads no file that a repository inside the project tracks, and starts no program of that repository', async () => {
      const nested = join(p.root, 'vendor');
      mkdirSync(nested);
      initGitRepo(nested);
      codexHome = join(nested, 'agent-home');
      const tracked = mine(1);
      mine(2);
      runGit(nested, ['add', '--', tracked]);
      const marker = join(outside, 'started');
      const monitor = join(outside, 'monitor');
      writeFileSync(monitor, `#!/bin/sh\ntouch '${marker}'\n`, { mode: 0o700 });
      runGit(nested, ['config', 'core.fsmonitor', monitor]);
      init();
      const { calls, readers } = spied();

      await run({ readers });

      expect([stored(1, 2), calls.head, existsSync(marker)]).toEqual([[false, true], [thread(2)], false]);
    });

    it('reads no file inside a project where Git gives no answer, and keeps that it had none', async () => {
      const root = p.root;
      p = unwrap(checkActiveProject(installedRoot()));
      unwrap(repairAtStart(p));
      codexHome = join(p.root, 'agent-home');
      mine(1);
      init();

      const report = await run();

      expect([stored(1), entries(), counts(report)?.noAnswer, report.nextWake])
        .toEqual([[false], [{ kind: 'open', tries: 1, pass: '', beside: expect.any(String) }], 1, false]);
      rmSync(root, { recursive: true });
    });

    it('keeps that a file whose path can not be resolved had no answer', async () => {
      mine(1);
      init();
      const gone: AgentReader = {
        ...codex,
        list: (at, limits) => {
          const listing = codex.list(at, limits);
          for (const file of listing.ok ? listing.value.sessions.flatMap(session => session.files) : []) rmSync(file.path);
          return listing;
        },
      };

      await run({ readers: [gone] });

      expect(entries().map(entry => entry.kind)).toEqual(['open']);
    });

    it('marks tracked files, so that they do not stay in front of a session that may be read', async () => {
      codexHome = join(p.root, 'agent-home');
      const tracked = [1, 2, 3].map(n => mine(n));
      runGit(p.root, ['add', '--', ...tracked]);
      codexHome = outside;
      mine(4);
      codexHome = join(p.root, 'agent-home');
      const both: AgentReader = {
        ...codex,
        list: (at, limits) => {
          const inside = unwrap(codex.list(at, limits));
          const free = unwrap(codex.list([join(outside, 'sessions')], limits));
          return ok({ sessions: [...inside.sessions, ...free.sessions], limited: false });
        },
      };
      init();
      const scan = () => run({ readers: [both], limits: { checks: 3 } });

      await scan();
      expect([stored(4), entries().map(entry => entry.kind)]).toEqual([[false], ['bad', 'bad', 'bad']]);
      await scan();

      expect(stored(1, 4)).toEqual([false, true]);
    });

    it('asks at each check whether to stop', async () => {
      for (const n of [1, 2, 3]) mine(n);
      init();
      let asked = 0;
      const askedAt: number[] = [];
      const readers: readonly AgentReader[] = [{
        ...codex,
        head: (session, key) => {
          askedAt.push(asked);
          return codex.head(session, key);
        },
      }];

      await run({ readers, interrupted: () => { asked += 1; return false; } });

      expect(askedAt).toEqual([1, 2, 3]);
    });
  });

  describe('who joins', () => {
    it('stores a new session after an update, lets an older one wait, and init adds it', async () => {
      mine(1, { at: AFTER });
      mine(2, { at: BEFORE });
      firstWorker();

      const first = await run();
      expect([stored(1, 2), counts(first)?.waiting, counts(first)?.stored]).toEqual([[true, false], 1, 1]);
      init();
      const second = await run();

      expect([stored(1, 2), counts(second)?.waiting, counts(second)?.stored]).toEqual([[true, true], 0, 2]);
    });

    it('lets a fork of today wait for init with a parent of last month or an unknown one', async () => {
      mine(1, { at: '2026-11-20T09:00:00.000Z' });
      mine(2, { fork: thread(1) });
      mine(3, { fork: thread(99) });
      mine(4, { parent: thread(1) });
      mine(5, { at: AFTER });
      mine(6, { parent: thread(5) });
      firstWorker();

      const report = await run();

      expect([stored(2, 3, 4, 5, 6), counts(report)?.waiting]).toEqual([[false, false, false, true, true], 4]);
      init();
      await run();
      expect(stored(1, 2, 3, 4)).toEqual([true, true, true, true]);
    });

    it('lets a fork of a fork wait while an older origin waits', async () => {
      mine(1, { at: BEFORE });
      mine(2, { fork: thread(1) });
      mine(3, { fork: thread(2) });
      mine(4, { parent: thread(3) });
      firstWorker();

      const report = await run();

      expect([stored(2, 3, 4), counts(report)?.waiting]).toEqual([[false, false, false], 4]);
    });

    it('lets a line of 16 origins join, and lets a longer one wait', async () => {
      for (let n = 1; n <= 18; n += 1) mine(n, n === 1 ? {} : { fork: thread(n - 1) });
      firstWorker();

      const report = await run({ limits: { files: 100 } });

      expect([stored(17, 18), counts(report)?.waiting]).toEqual([[true, false], 1]);
    });

    it('lets a circle of origins wait after an update', async () => {
      mine(1, { fork: thread(2) });
      mine(2, { fork: thread(1) });
      mine(3, { fork: thread(1) });
      firstWorker();

      const report = await run();

      expect([stored(1, 2, 3), counts(report)?.waiting]).toEqual([[false, false, false], 3]);
    });

    const jsonLines = (rows: readonly unknown[]): string => rows.map(row => `${JSON.stringify(row)}\n`).join('');

    /** A session file of Pi. `parent` is the path of the file that the header names as its parent. */
    function piSession(home: string, id: string, parent?: string): void {
      const folder = join(home, 'sessions');
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, `2026-12-21T09-00-00-000Z_${id}.jsonl`), jsonLines([
        { type: 'session', version: 3, id, timestamp: AFTER, cwd: p.root, ...(parent === undefined ? {} : { parentSession: parent }) },
        { type: 'message', id: 'a1', parentId: null, timestamp: AFTER, message: { role: 'user', content: `Invented ${id}.` } },
      ]));
    }

    /** A session folder of Kimi Code with its line in the index. `parent` is the text of `forkedFrom`. */
    function kimiSession(home: string, id: string, parent?: string): void {
      const session = join(home, 'sessions', 'wd_work_6eda004cb6f1', id);
      const time = Date.parse(AFTER);
      mkdirSync(join(session, 'agents', 'main'), { recursive: true });
      writeFileSync(join(session, 'state.json'), JSON.stringify(
        { id, version: 2, cwd: p.root, createdAt: time, ...(parent === undefined ? {} : { forkedFrom: parent }) }));
      writeFileSync(join(session, 'agents', 'main', 'wire.jsonl'), jsonLines([
        { type: 'metadata', protocol_version: '1.5', created_at: time },
        {
          type: 'context.append_message', agentId: 'main', time,
          message: { role: 'user', content: [{ type: 'text', text: `Invented ${id}.` }], origin: { kind: 'user' } },
        },
      ]));
      appendFileSync(join(home, 'session_index.jsonl'), jsonLines([{ sessionId: id, sessionDir: session, workDir: p.root }]));
    }

    const piFile = (id: string): string => `/invented/2026-12-21T09-00-00-000Z_${id}.jsonl`;

    it.each([
      ['pi', 'PI_CODING_AGENT_DIR', piSession, '/invented/notes.jsonl', piFile],
      ['kimi-code', 'KIMI_CODE_HOME', kimiSession, 'no such/id', (id: string) => id],
    ] as const)('lets a %s fork wait for init if its parent gives no id, and a fork of that fork', async (
      name, variable, session, noId, naming,
    ) => {
      const home = join(outside, name);
      const agent = unwrap(parseAgentKey(name));
      session(home, 'one');
      session(home, 'two', noId);
      session(home, 'three', naming('two'));
      session(home, 'four', naming('one'));
      session(home, 'five', naming('five'));
      const table = activeIn(name);
      const own = { table, env: { ...env(), [variable]: home } };
      const held = (): boolean[] => ['one', 'two', 'three', 'four', 'five'].map(id => findHeader(p, idOf(id, agent)).ok);
      firstWorker(table);

      const report = await run(own);

      expect([held(), counts(report, name)?.waiting]).toEqual([[true, false, false, true, false], 3]);
      init(table);
      await run(own);
      expect(held()).toEqual([true, true, true, true, true]);
    });

    it('takes a stored origin as joined, with no look at what it comes from', async () => {
      await agentSession(p, { agent: 'codex', nativeId: thread(2), rows: [said('Invented request.')], startedAt: BEFORE });
      mine(1, { at: BEFORE });
      mine(2, { at: BEFORE, fork: thread(1) });
      mine(3, { fork: thread(2) });
      firstWorker();

      await run();

      expect(stored(1, 3)).toEqual([false, true]);
    });

    it('takes the start of a parent from the store when its file is gone', async () => {
      const parent = mine(1);
      firstWorker();
      await run();
      rmSync(parent);
      mine(2, { fork: thread(1) });

      await run();

      expect(stored(2)).toEqual([true]);
    });

    it('decides about a waiting session again only when the entry of its agent changed', async () => {
      const path = mine(1, { at: BEFORE });
      firstWorker();
      const { calls, readers } = spied();
      await run({ readers });
      appendFileSync(path, line(BEFORE, 'event_msg', { type: 'user_message', message: 'Invented next request.' }));
      await run({ readers });
      expect(calls.head.length).toBe(1);

      init();
      await run({ readers });

      expect([calls.head.length, stored(1)]).toEqual([2, [true]]);
    });
  });

  describe('order and notes', () => {
    it('takes Gemini CLI first, then the newest sessions, and each parent before its subagents', async () => {
      const table = activeIn('codex', 'gemini-cli', 'opencode');
      init(table);
      const events: string[] = [];
      const sessions = (prefix: string, days: readonly number[]): Invented[] =>
        days.map(n => ({ id: `${prefix}${n}`, start: day(n) }));
      const gemini = sessions('g', [1, 4, 7, 10, 13, 16, 19]);
      const other = sessions('o', [2, 5, 8, 11, 14, 17, 20]);
      // A subagent that is newer than its parent, and one below it.
      other.push({ id: 'o21', start: day(21), parent: 'o2' }, { id: 'o22', start: day(22), parent: 'o21' });
      const third = [3, 6, 9, 12].map(n => ({ id: thread(n), start: day(n) }));

      await run({
        table, readers: [invented('codex', third, events), invented('opencode', other, events), invented('gemini-cli', gemini, events)],
        limits: { files: 100 },
      });

      expect(events.filter(event => event.startsWith('make ')).map(event => event.slice(5))).toEqual([
        'g19', 'g16', 'g13', 'g10', 'g7', 'g4', 'g1',
        'o2', 'o21', 'o22', 'o20', 'o17', 'o14', thread(12), 'o11', thread(9), 'o8', thread(6), 'o5', thread(3),
      ]);
      // One source is made and read before the next one.
      expect(events.every((event, at) => at % 2 === 0
        ? event.startsWith('make ') : event === `read ${(events[at - 1] as string).slice(5)}`)).toBe(true);
    });

    it('ends with a circle of parents', async () => {
      init(activeIn('codex'));
      const reader = invented('codex', [
        { id: thread(1), start: day(1), parent: thread(2) }, { id: thread(2), start: day(2), parent: thread(1) },
      ]);

      await run({ readers: [reader] });

      expect(stored(1, 2)).toEqual([true, true]);
    });

    it('gives notes to the new sessions and to the ten newest older ones, over many rounds and with no cache', async () => {
      const older = Array.from({ length: 12 }, (_value, at) => at + 1);
      for (const n of older) mine(n, { at: day(n) });
      mine(21, { at: day(21) });
      mine(22, { at: day(22) });
      init();

      await run({ limits: { files: 5 } });
      rmSync(storePath(p, AGENTS_CACHE_PATH));
      let more = true;
      for (let round = 0; round < 10 && more; round += 1) more = (await run({ limits: { files: 5 } })).more;

      expect(more).toBe(false);
      expect([21, 22, ...older].map(notesOf)).toEqual(['yes', 'yes', 'skip', 'skip', ...Array<string>(10).fill('yes')]);
    });
  });

  describe('rounds', () => {
    it('goes on where the last round stopped, and changes the stamp only at the end of a pass', async () => {
      for (const n of [1, 2, 3, 4, 5]) mine(n, { at: day(20 + n) });
      init();
      const { calls, readers } = spied();

      const first = await run({ readers, limits: { files: 2 } });
      expect([first.more, first.stamp, cache().stamp]).toEqual([true, null, null]);
      const second = await run({ readers, limits: { files: 2 } });
      const third = await run({ readers, limits: { files: 2 } });

      expect([second.more, third.more, first.limits]).toEqual([true, false, ['round']]);
      expect(third.stamp).toBe(new Date(clock).toISOString());
      expect(cache().stamp).toBe(third.stamp);
      expect(calls.source).toEqual([5, 4, 3, 2, 1].map(thread));
    });

    it('stops at the limit of plain bytes, and takes at least one session', async () => {
      for (const n of [1, 2, 3]) mine(n);
      init();

      const report = await run({ limits: { bytes: 1 } });

      expect([report.more, stored(1, 2, 3).filter(Boolean).length]).toEqual([true, 1]);
    });

    it('counts the plain bytes of a compressed file', async () => {
      for (const n of [1, 2, 3]) mine(n, { zst: true, prompts: ['Invented line. '.repeat(2_000)] });
      init();

      const report = await run({ limits: { bytes: 20_000 } });

      expect([report.more, stored(1, 2, 3).filter(Boolean).length]).toEqual([true, 1]);
    });

    it('stores nothing while the sessions are not all checked, and says so', async () => {
      for (const n of [1, 2, 3]) mine(n);
      init();

      const first = await run({ limits: { checks: 2 } });
      expect([first.more, first.limits, first.added]).toEqual([true, ['checks'], 0]);
      const second = await run({ limits: { checks: 2 } });

      expect([second.more, stored(1, 2, 3)]).toEqual([false, [true, true, true]]);
    });

    it('says that the listing stopped at a limit', async () => {
      mine(1);
      mine(2);
      init();

      const report = await run({ limits: { list: { ...LIST_LIMITS, files: 1 } } });

      expect(report.limits).toEqual(['listing']);
    });
  });

  describe('a list of sessions that fails', () => {
    const both = activeIn('codex', 'pi');
    const failing: AgentReader = { ...codex, list: () => err('IO_ERROR') };
    const kept = (): Readonly<Record<string, AgentSessionCounts>> => unwrap(agentSessionCounts(p));

    it.each([false, true])('leaves the counts of that agent out, until a good scan, with knownOnly %s', async knownOnly => {
      const pi = invented('pi', [{ id: 'one', start: AFTER }]);
      mine(1);
      init(both);
      await run({ table: both, readers: [codex, pi] });
      expect([kept()['codex']?.stored, kept()['pi']?.stored]).toEqual([1, 1]);

      const report = await run({ table: both, readers: [failing, pi], knownOnly });

      expect([Object.keys(kept()), kept()['pi']?.stored, Object.keys(report.agents)]).toEqual([['pi'], 1, ['pi']]);
      await run({ table: both, readers: [codex, pi] });
      expect([kept()['codex']?.stored, kept()['pi']?.stored]).toEqual([1, 1]);
    });
  });

  describe('a folder that can not be read', () => {
    const LATER = 'sessions/2026/12/30';
    const closed = (): string => join(codexHome, LATER);
    const whileClosed = async <T>(folder: string, work: () => Promise<T>): Promise<T> => {
      chmodSync(folder, 0o000);
      try {
        return await work();
      } finally {
        chmodSync(folder, 0o700);
      }
    };
    const textsOf = (n: number): string[] => storedEvents(p, idOf(thread(n))).map(event => event.text);
    const undoneOf = (n: number): unknown => {
      const record = unwrap(readSideFile(p, unwrap(pathsForHeader(unwrap(header(n))))));
      return record.state === 'known' ? record.side.undone : record.state;
    };
    const lines = (): number => log().split('\n').length - 1;

    it('gives no counts of that agent, stores what it can read and gives the counts back', async () => {
      mine(1);
      mine(2, { below: LATER });
      init();
      expect(counts(await run())?.stored).toBe(2);
      const before = cache().sessions.size;
      mine(3);
      const logged = lines();

      const report = await whileClosed(closed(), () => run());

      expect([counts(report), stored(3), lines() - logged, cache().sessions.size]).toEqual([undefined, [true], 1, before + 1]);
      expect([textsOf(2), undoneOf(2)]).toEqual([['Invented request.'], []]);
      const after = await run();
      expect([counts(after)?.stored, textsOf(1), textsOf(2), textsOf(3)])
        .toEqual([3, ['Invented request.'], ['Invented request.'], ['Invented request.']]);
    });

    // A reader of files never says that a read is whole, so a list with a part missing marks nothing. A thread that
    // lost a file of the list has a new digest of its files, so it needs no other reason to be read again.
    it('reads again only the Codex thread that lost a file of its list, and marks nothing', async () => {
      const path = mine(1, { prompts: ['Invented request.', 'Invented old wish.'] });
      mine(1, { below: LATER, revert: thread(9), prompts: ['Invented new wish.'] });
      mine(2);
      mine(3, { below: LATER });
      init();
      const { calls, readers } = spied();
      await run({ readers });
      const first = textsOf(1);
      expect(first).toContain('Invented new wish.');
      say(path, 'Invented late wish.');
      calls.source.length = 0;

      const report = await whileClosed(closed(), () => run({ readers }));

      expect([counts(report), calls.source, undoneOf(1)]).toEqual([undefined, [thread(1)], []]);
      calls.source.length = 0;
      expect(counts(await run({ readers }))?.stored).toBe(3);
      expect(calls.source).toEqual([thread(1)]);
      expect(textsOf(1).slice(0, first.length)).toEqual(first);
      expect(textsOf(1).filter(text => text === 'Invented new wish.')).toHaveLength(1);
    });

    it('stores nothing two times when the first file of a Codex thread is in that folder', async () => {
      mine(1, { below: LATER });
      mine(1, { revert: thread(9), prompts: ['Invented new wish.'] });
      init();
      await run();
      const first = textsOf(1);

      const report = await whileClosed(closed(), () => run());

      expect([counts(report), textsOf(1), undoneOf(1)]).toEqual([undefined, first, []]);
      expect(counts(await run())?.stored).toBe(1);
      expect([textsOf(1), undoneOf(1)]).toEqual([first, []]);
    });

    it('does not read a Pi session again, which has one file', async () => {
      const home = join(outside, 'pi');
      const both = activeIn('pi');
      const piFile = (folder: string, id: string): void => {
        mkdirSync(join(home, 'sessions', folder), { recursive: true });
        writeFileSync(join(home, 'sessions', folder, `2026-12-21T09-00-00-000Z_${id}.jsonl`), [
          { type: 'session', version: 3, id, timestamp: AFTER, cwd: p.root },
          { type: 'message', id: 'a1', parentId: null, timestamp: AFTER, message: { role: 'user', content: `Invented ${id}.` } },
        ].map(row => `${JSON.stringify(row)}\n`).join(''));
      };
      piFile('open', 'one');
      piFile('shut', 'two');
      const { calls, readers } = spied(AGENT_READERS.find(reader => reader.agent === 'pi') as AgentReader);
      const over = { table: both, readers, env: { HOME: homedir(), PI_CODING_AGENT_DIR: home } };
      init(both);
      expect(counts(await run(over), 'pi')?.stored).toBe(2);
      calls.source.length = 0;

      const report = await whileClosed(join(home, 'sessions', 'shut'), () => run(over));

      expect([counts(report, 'pi'), calls.source]).toEqual([undefined, []]);
      expect([counts(await run(over), 'pi')?.stored, calls.source]).toEqual([2, []]);
    });

    it('keeps the counts of a folder with too many entries', async () => {
      mine(1);
      mine(2, { below: LATER });
      init();
      const list = fsx.listSourceDir;
      vi.spyOn(fsx, 'listSourceDir').mockImplementation((path, most) =>
        (path.endsWith('30') ? err('INPUT_TOO_LARGE') : list(path, most)));

      const report = await run();
      vi.restoreAllMocks();

      expect([counts(report)?.stored, report.limits]).toEqual([1, ['listing']]);
    });
  });

  describe('the count of the sessions that wait', () => {
    const unread = (): number => cache().unread ?? 0;
    /** A reader that calls `before` at each check of a new session and `during` at each read of one. */
    function hooked(during: () => void, before: () => void = () => undefined) {
      const { readers: [spy] } = spied();
      return [{
        ...spy!,
        head: (...args: Parameters<AgentReader['head']>) => {
          before();
          return spy!.head(...args);
        },
        source: (...args: Parameters<AgentReader['source']>) => {
          during();
          return spy!.source(...args);
        },
      }];
    }
    const five = (): void => {
      for (const n of [1, 2, 3, 4, 5]) mine(n, { at: day(20 + n) });
      init();
    };

    it('holds what a round left, and 0 after a full pass with nothing left', async () => {
      five();

      const counted: number[] = [];
      for (let round = 0; round < 3; round += 1) {
        await run({ limits: { files: 2 } });
        counted.push(unread());
      }

      expect(counted).toEqual([3, 1, 0]);
    });

    it('is written with the checks before the first read, with no new stamp', async () => {
      five();
      const seen: unknown[] = [];

      await run({ readers: hooked(() => seen.push([unread(), entries().length, cache().stamp])) });

      expect([seen[0], seen.length, unread()]).toEqual([[5, 5, null], 5, 0]);
    });

    it('leaves out other projects, sessions that wait for init, held ones with their subagents, and forgotten ones', async () => {
      const original = await agentSession(p, { agent: 'pi', nativeId: 'original', rows: LONG.map(message => said(message)) });
      unwrap(forgetSessions(p, [original.sessionId]));
      mine(1, { prompts: LONG });
      mine(2, { parent: thread(1) });
      rollout(thread(3), { cwd: outside, at: AFTER });
      mine(4, { at: BEFORE });
      const changed = mine(5);
      firstWorker();
      const first = await run();
      unwrap(forgetSessions(p, [idOf(thread(5))]));
      say(changed, 'Invented next request.');
      const seen: number[] = [];

      await run({ readers: hooked(() => seen.push(unread())) });

      expect([unread(), seen, stored(1, 2, 3, 4, 5), first.nextWake]).toEqual([0, [], [false, false, false, false, false], false]);
    });

    it('reports a session that waits for the next wake only in a full scan', async () => {
      mine(1);
      init();
      const readers: readonly AgentReader[] = [{ ...codex, source: () => err('LOCK_BUSY') }];

      const busy = await run({ readers });
      const known = await run({ knownOnly: true });
      const storedNow = await run();

      expect([busy.nextWake, known.nextWake, storedNow.nextWake, stored(1)]).toEqual([true, false, false, [true]]);
    });

    it.each([
      ['an incomplete list', undefined, 'IO_ERROR', true],
      ['incomplete project places', 'CONCURRENT_CHANGE', undefined, true],
      ['an incomplete list after a permanent place error', 'BAD_INPUT', 'LOCK_BUSY', true],
      ['a permanent error in both results', 'BAD_INPUT', 'BAD_INPUT', false],
    ] as const)('reports another wake for %s only if the error can pass', async (_name, placeError, listError, nextWake) => {
      init();
      const readers: readonly AgentReader[] = [{
        ...codex,
        projectPlaces: places => ok({ places, refused: [], ...(placeError === undefined ? {} : { unread: placeError }) }),
        list: () => ok({ sessions: [], limited: true, ...(listError === undefined ? {} : { unread: listError }) }),
      }];

      const full = await run({ readers });
      const known = await run({ readers, knownOnly: true });

      expect([full.nextWake, known.nextWake]).toEqual([nextWake, false]);
    });

    it('keeps only the release cache fields when a session start is busy', async () => {
      mine(1);
      init();
      const readers: readonly AgentReader[] = [{ ...codex, head: () => err('LOCK_BUSY') }];

      await run({ readers });

      const { sessions } = JSON.parse(readFileSync(storePath(p, AGENTS_CACHE_PATH), 'utf8'));
      expect(Object.values(sessions)).toEqual([{ kind: 'open', tries: 1, pass: '', beside: expect.any(String) }]);
    });

    it.each(['head', 'source'] as const)('reports a busy %s only in the round that tried it', async where => {
      init();
      mine(1);
      mine(2);
      const attempts: string[] = [];
      const busy = (id: string): boolean => attempts.push(id) === 1;
      const reader: AgentReader = {
        ...codex,
        ...(where === 'head' ? { head: (session, key) => busy(session.id) ? err('LOCK_BUSY') : codex.head(session, key) }
          : { source: (session, key) => busy(session.id) ? err('LOCK_BUSY') : codex.source(session, key) }),
      };
      const limits = where === 'head' ? { checks: 1 } : { files: 1 };

      const first = await run({ readers: [reader], limits });
      const second = await run({ readers: [reader], limits });

      expect([first.more, first.nextWake, second.more, second.nextWake, new Set(attempts).size, attempts.length])
        .toEqual([true, true, false, false, 2, 2]);
      await run({ readers: [reader] });
      expect([attempts.at(-1), stored(1, 2)]).toEqual([attempts[0], [true, true]]);
    });

    it('counts a session whose read has to be tried again', async () => {
      writeFileSync(storePath(p, HELD_PATH), 'damaged\n', { mode: 0o600 });
      mine(1);
      init();

      await run();

      expect([stored(1), unread()]).toEqual([[false], 1]);
    });

    it('is set by a look at the known sessions, and holds the sessions that no round has read yet', async () => {
      const path = mine(9, { at: day(29) });
      five();
      await run({ limits: { files: 1 } });
      expect(unread()).toBe(5);
      say(path, 'Invented next request.');
      const seen: number[] = [];

      const look = await run({ readers: hooked(() => seen.push(unread())), knownOnly: true });

      expect([look.added > 0, seen, unread()]).toEqual([true, [6], 5]);
    });

    it('gives a search the count while a read does not end', async () => {
      captureIndexed(p, CLAUDE_SESSION, ['harbor of Claude Code']);
      for (const n of [1, 2]) mine(n);
      init();
      let reading = (): void => undefined;
      const started = new Promise<void>(resolve => { reading = resolve; });
      const endless = () => new Promise<never>(() => undefined);
      void scanned({ runner: () => ({ redact: () => { reading(); return endless(); }, close: () => undefined }) });
      await started;
      unwrap(createWorkerPid(p));
      const start = clock;
      let at = start;

      const text = unwrap(await searchAfterWait(p, { query: 'harbor' }, {
        table: TABLE, now: () => at, sleep: ms => { at += ms; return Promise.resolve(); },
      }));

      expect([at - start, text.split('\n').at(-1)]).toEqual([500, '2 sessions wait to be read.']);
    });

    it('does not read when the early write fails', async () => {
      mine(1);
      init();
      await run();
      mine(2);
      const calls: string[] = [];

      const result = await scanned({
        readers: hooked(() => calls.push('read'), () => chmodSync(storePath(p, AGENTS_CACHE_PATH), 0o644)),
      });

      expect([result.ok ? 'ran' : result.error.code, calls]).toEqual(['UNTRUSTED_FILE', []]);
    });

    it('writes nothing when the consent is taken away during the checks', async () => {
      mine(1);
      init();
      let consent = true;

      const result = await scanned({ readers: hooked(() => undefined, () => { consent = false; }), consent: () => consent });

      expect([result.ok ? 'ran' : result.error.code, existsSync(storePath(p, AGENTS_CACHE_PATH))]).toEqual(['NOT_ACTIVE', false]);
    });
  });

  describe('a second scan', () => {
    it('opens no session file and writes nothing but the stamp', async () => {
      mine(1);
      mine(2, { zst: true });
      mine(3, { at: BEFORE });
      rollout(thread(4), { cwd: outside, at: AFTER });
      firstWorker();
      const first = await run();
      // The time of each file but the lock and the cache.
      const written = (): Record<string, number> => Object.fromEntries(Object.entries(snapshot(join(p.root, NAMES.dataDir)))
        .filter(([name, value]) => value.startsWith('file ') && !name.endsWith(NAMES.lock) && !name.endsWith(NAMES.agentsCache))
        .map(([name]) => [name, statSync(join(p.root, NAMES.dataDir, name)).mtimeMs]));
      const [times, bytes, cached] = [written(), snapshot(join(p.root, NAMES.dataDir)), cache()];
      opened.length = 0;

      const second = await run();

      expect(opened.filter(path => path.startsWith(codexHome))).toEqual([]);
      expect(written()).toEqual(times);
      const after = snapshot(join(p.root, NAMES.dataDir));
      const cacheName = join(NAMES.archiveDir, NAMES.agentsCache);
      expect(Object.keys(after)).toEqual(Object.keys(bytes));
      expect(Object.keys(after).filter(name => after[name] !== bytes[name])).toEqual([cacheName]);
      expect(cache()).toEqual({ ...cached, stamp: second.stamp });
      expect([first.stamp === second.stamp, second.added, second.more]).toEqual([false, 0, false]);
    });

    it('reads a session again only when a file of it changed, came or went', async () => {
      const path = mine(1);
      mine(2, { zst: true });
      init();
      const { calls, readers } = spied();
      const sources = async (): Promise<number> => {
        calls.source.length = 0;
        await run({ readers });
        return calls.source.length;
      };
      expect([await sources(), await sources()]).toEqual([2, 0]);

      appendFileSync(path, line(AFTER, 'event_msg', { type: 'user_message', message: 'Invented next request.' }));
      expect([await sources(), calls.source]).toEqual([1, [thread(1)]]);
      const revert = mine(1, { revert: thread(9) });
      expect(await sources()).toBe(1);
      rmSync(revert);

      expect([await sources(), await sources()]).toEqual([1, 0]);
    });

    it('stores no row two times when the cache was deleted', async () => {
      for (const n of [1, 2, 3]) mine(n, { at: day(20 + n) });
      init();
      const first = await run({ limits: { files: 2 } });
      rmSync(storePath(p, AGENTS_CACHE_PATH));

      const second = await run();

      expect([first.added > 0, second.added, stored(1, 2, 3)]).toEqual([true, first.added / 2, [true, true, true]]);
    });
  });

  describe('a look at the known sessions', () => {
    it('reads a session that changed, checks no new one and keeps the stamp', async () => {
      const path = mine(1);
      init();
      const first = await run();
      say(path, 'Invented next request.');
      mine(2);
      const { calls, readers } = spied();

      const look = await run({ readers, knownOnly: true });

      expect([look.added > 0, calls.head, calls.source]).toEqual([true, [], [thread(1)]]);
      expect([look.stamp, cache().stamp, stored(2)]).toEqual([first.stamp, first.stamp, [false]]);
    });

    it.each([
      ['a busy source', 'source', 'ours', 0],
      ['a busy side file', 'beside', 'open', 0],
      ['four read conflicts', 'conflict', 'ours', 4],
    ] as const)('leaves the next full pass free to read after %s', async (_name, failure, kind, opens) => {
      const path = mine(1);
      init();
      await run();
      say(path, 'An invented later request.');
      let opened = 0;
      const reader: AgentReader = {
        ...codex,
        ...(failure === 'beside' ? { besideFiles: () => [] } : {}),
        source: (session, key) => {
          if (failure !== 'conflict') return err('LOCK_BUSY');
          const form = unwrap(codex.source(session, key));
          return ok({ ...form, open: () => {
            opened += 1;
            return ok({ fromStart: true, next: () => err('CONCURRENT_CHANGE') });
          } });
        },
      };

      const look = await run({ readers: [reader], knownOnly: true });
      expect([look.nextWake, entries().map(entry => entry.kind), opened]).toEqual([false, [kind], opens]);

      expect((await run()).added).toBe(1);
    });

    it('writes nothing when no known session changed', async () => {
      mine(1);
      init();
      await run();
      const before = statSync(storePath(p, AGENTS_CACHE_PATH)).ino;

      const look = await run({ knownOnly: true });

      expect([look.progress, statSync(storePath(p, AGENTS_CACHE_PATH)).ino]).toEqual([false, before]);
    });
  });

  describe('an add during a scan', () => {
    const send = (session: string, texts: readonly string[]) => addSession(p, Buffer.from([
      { archive: 1, agent: 'my-agent', session, folder: p.root }, ...texts.map(text => ({ kind: 'prompt', text })),
    ].map(line => `${JSON.stringify(line)}\n`).join('')), {
      env: {}, clock: () => clock, makeRunner: () => ({ ...linearRunner, spent: () => false }),
    });

    it('keeps the count of the day and the held session, and counts neither', async () => {
      const old = ['please never deploy on a friday evening', 'and keep the two release notes short'];
      await send('old-run', old);
      unwrap(forgetSessions(p, [unwrap(sessionIdFor('add', 'my-agent' as AgentKey, 'old-run'))]));
      mine(1);
      init();
      const sent: string[] = [];
      const runner: RedactionRunner = {
        redact: async (text, cap) => {
          if (sent.length === 0) {
            sent.push('');
            sent.push((await send('held-run', old)).outcome, (await send('new-run', ['a new word'])).outcome);
          }
          return linearRunner.redact(text, cap);
        },
        close: () => undefined,
      };

      const report = await run({ runner: () => runner });

      expect(sent.slice(1)).toEqual(['held', 'stored']);
      expect(cache().add).toMatchObject({ sessions: 2 });
      expect(JSON.parse(readFileSync(storePath(p, AGENTS_CACHE_PATH), 'utf8')).held)
        .toEqual([unwrap(sessionIdFor('add', 'my-agent' as AgentKey, 'held-run'))]);
      expect([counts(report)?.stored, counts(report)?.held]).toEqual([1, 0]);
    });
  });

  describe('a change of the decision during a round', () => {
    const table = activeIn('codex', 'opencode');
    const decisionText = (): string => readFileSync(storePath(p, AGENTS_PATH), 'utf8');
    const putDecision = (text: string): void => writeFileSync(storePath(p, AGENTS_PATH), text, { mode: 0o600 });
    const edited = (change: (file: { agents: Record<string, object>; off: string[] }) => void): void => {
      const file = JSON.parse(decisionText()) as { agents: Record<string, object>; off: string[] };
      change(file);
      putDecision(JSON.stringify(file));
    };

    /** A reader that runs `change` when the rows of its first read are asked for. */
    function changing(reader: AgentReader, change: () => void): AgentReader {
      let changed = false;
      return {
        ...reader,
        source: (session, key) => {
          const made = reader.source(session, key);
          if (!made.ok) return made;
          return ok({
            ...made.value,
            open: offsets => {
              const read = made.value.open(offsets);
              if (!read.ok) return read;
              return ok({
                ...read.value,
                next: () => {
                  if (!changed) change();
                  changed = true;
                  return read.value.next();
                },
              });
            },
          });
        },
      };
    }

    /** Two new sessions of Codex, and an older one of a second agent. */
    function twoAgents(change: () => void) {
      for (const n of [1, 2]) mine(n, { at: day(25 + n) });
      init(table);
      const { calls, readers } = spied();
      const second = invented('opencode', [{ id: 'o1', start: day(22) }]);
      const reader = changing(readers[0] as AgentReader, change);
      const secondStored = (): boolean => findHeader(p, idOf('o1', unwrap(parseAgentKey('opencode')))).ok;
      return { calls, readers: [reader, second], secondStored };
    }

    it.each([
      ['off names the agent', () => edited(file => { file.off = ['codex']; })],
      ['the entry of the agent is another one', () => edited(file => {
        file.agents['codex'] = { since: day(28), scope: 'from-update' };
      })],
    ])('stores nothing more of an agent once %s, and goes on with another agent', async (_name, change) => {
      const { calls, readers, secondStored } = twoAgents(change);

      const report = await run({ table, readers });

      expect([report.added > 0, stored(1, 2), secondStored(), calls.source.length]).toEqual([true, [false, false], true, 1]);
      expect(entries().filter(entry => entry.kind === 'ours').map(entry => entry.state).toSorted())
        .toEqual(['done', 'todo', 'todo']);
      expect(log()).toBe('');
    });

    it('stores the sessions when the agent comes back', async () => {
      const { readers } = twoAgents(() => edited(file => { file.off = ['codex']; }));
      await run({ table, readers });
      edited(file => { file.off = []; });

      await run({ table, readers });

      expect(stored(1, 2)).toEqual([true, true]);
    });

    it('stores nothing more with a damaged file, and gives no error', async () => {
      const { calls, readers, secondStored } = twoAgents(() => putDecision('{'));

      const report = await run({ table, readers });

      expect([report.added, stored(1, 2), secondStored(), calls.source.length]).toEqual([0, [false, false], false, 1]);
      expect(entries().filter(entry => entry.kind === 'ours').map(entry => entry.state)).toEqual(['todo', 'todo', 'todo']);
    });

    it('ends with NOT_ACTIVE when the project turned managed', async () => {
      const { readers } = twoAgents(() => unwrap(withLock(p, 0, 2_000, () => writeProjectMode(p, true))));

      expect(await scanned({ table, readers })).toEqual({ ok: false, error: expect.objectContaining({ code: 'NOT_ACTIVE' }) });
    });
  });

  describe('a queue item during a scan', () => {
    it('ends the round between two sessions, and the next round reads the rest', async () => {
      for (const n of [1, 2, 3]) mine(n);
      init();
      const { calls, readers } = spied();

      const first = await run({ readers, interrupted: () => true });
      expect([first.more, first.progress, calls.source.length]).toEqual([true, true, 0]);
      const second = await run({ readers, interrupted: () => true });
      expect([second.more, calls.source.length]).toEqual([true, 0]);
      const rest = await run({ readers, interrupted: () => calls.source.length === 1 });

      expect([rest.more, calls.source.length, rest.stamp]).toEqual([true, 1, null]);
    });
  });

  describe('sessions that are not done', () => {
    const forgotten = async (...messages: readonly string[]): Promise<void> => {
      const spec = { agent: 'pi', nativeId: 'original', rows: messages.map(message => said(message)) };
      const original = await agentSession(p, spec);
      unwrap(forgetSessions(p, [original.sessionId]));
    };

    it('holds back a copy of a forgotten session until it is let in', async () => {
      await forgotten(...LONG);
      const path = mine(1, { prompts: LONG });
      init();
      const { calls, readers } = spied();

      const first = await run({ readers });
      expect([stored(1), counts(first)?.held, counts(first)?.stored]).toEqual([[false], 1, 0]);
      expect(JSON.parse(readFileSync(storePath(p, AGENTS_CACHE_PATH), 'utf8'))).toEqual(
        expect.objectContaining({ held: [idOf(thread(1))] }));
      appendFileSync(path, line(AFTER, 'event_msg', { type: 'user_message', message: 'Invented next request.' }));
      await run({ readers });
      expect(calls.source.length).toBe(1);

      unwrap(appendHeld(p, [{ v: 1, let_in: idOf(thread(1)) }]));
      const last = await run({ readers });

      expect([calls.source.length, stored(1), counts(last)?.held]).toEqual([2, [true], 0]);
    });

    it('keeps a held session held when the version of its reader changes', async () => {
      await forgotten(...LONG);
      mine(1, { prompts: LONG });
      init();
      const { calls, readers } = spied();

      await run({ readers });
      const report = await run({ readers: readers.map(reader => ({ ...reader, version: 'newer' })) });

      expect([calls.source.length, stored(1), counts(report)?.held]).toEqual([1, [false], 1]);
    });

    it.each([
      ['two short messages', ['Do it.', 'Go on.'], ['Do it.', 'Go on.']],
    ])('does not hold back a copy with %s', async (_name, original, copy) => {
      await forgotten(...original);
      mine(1, { prompts: copy });
      init();

      await run();

      expect(stored(1)).toEqual([true]);
    });

    it('does not hold back a session that has stored events', async () => {
      const path = mine(1, { prompts: LONG });
      init();
      await run();
      await forgotten(...LONG);
      appendFileSync(path, line(AFTER, 'event_msg', { type: 'user_message', message: 'Invented next request.' }));

      const report = await run();

      expect([report.added, counts(report)?.held]).toEqual([1, 0]);
    });

    it('lets no new session in with a damaged held list, and reads it when the list is whole', async () => {
      const list = storePath(p, HELD_PATH);
      writeFileSync(list, 'damaged\n', { mode: 0o600 });
      mine(1);
      init();

      await run();
      expect([stored(1), entries().map(entry => entry.kind === 'ours' && entry.state)]).toEqual([[false], ['next-wake']]);
      rmSync(list);
      await run();

      expect(stored(1)).toEqual([true]);
    });

    it('does not read a subagent of a held session', async () => {
      await forgotten(...LONG);
      mine(1, { prompts: LONG });
      mine(2, { parent: thread(1) });
      init();
      const { calls, readers } = spied();

      const report = await run({ readers });

      expect([stored(1, 2), calls.source, counts(report)?.held]).toEqual([[false, false], [thread(1)], 2]);
    });

    it('does not store a new subagent of a forgotten session', async () => {
      mine(1);
      init();
      await run();
      unwrap(forgetSessions(p, [idOf(thread(1))]));
      mine(2, { parent: thread(1) });

      const report = await run();

      expect([stored(1, 2), report.added, counts(report)?.stored]).toEqual([[false, false], 0, 0]);
    });

    it('does not read a forgotten session again', async () => {
      const path = mine(1);
      init();
      await run();
      unwrap(forgetSessions(p, [idOf(thread(1))]));
      appendFileSync(path, line(AFTER, 'event_msg', { type: 'user_message', message: 'Invented next request.' }));
      const { calls, readers } = spied();

      await run({ readers });

      expect([calls.source.length, stored(1)]).toEqual([0, [false]]);
    });

    it('takes an old session with a limit of days, as the backfill does', async () => {
      writeFileSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.config), '{"retention_days":1}', { mode: 0o600 });
      mine(1, { at: '2025-01-01T09:00:00.000Z' });
      init();

      await run();

      expect(stored(1)).toEqual([true]);
    });

    it('reads a session that changed at each read in the next pass', async () => {
      init();
      const reader = invented('codex', [{ id: thread(1), start: AFTER }]);
      let reads = 0;
      const changing: AgentReader = {
        ...reader,
        source: (session, key) => {
          reads += 1;
          const made = unwrap(reader.source(session, key));
          return ok({ ...made, open: () => ok({ fromStart: true, next: () => err('CONCURRENT_CHANGE') }) });
        },
      };

      await run({ readers: [changing] });
      await run({ readers: [changing] });

      expect([reads, entries().map(entry => entry.kind === 'ours' && entry.state)]).toEqual([2, ['next-wake']]);
    });

    it('keeps the count of a session with too many events, and reads it again only after a change', async () => {
      const path = mine(1, { prompts: ['Invented one.', 'Invented two.', 'Invented three.'] });
      init();
      const { calls, readers } = spied();

      const first = await run({ readers, maxKeys: 2 });
      const second = await run({ readers, maxKeys: 2 });
      expect([counts(first)?.overLimit, counts(second)?.overLimit, counts(second)?.stored, calls.source.length]).toEqual([1, 1, 0, 1]);
      appendFileSync(path, line(AFTER, 'event_msg', { type: 'user_message', message: 'Invented next request.' }));
      await run({ readers, maxKeys: 2 });

      expect(calls.source.length).toBe(2);
    });
  });

  /** A row of a type that no reader of these tests knows. */
  const notKnown: FormRow = {
    nativeId: null, part: 0, time: null, sub: null, replaces: null,
    type: 'unknown', name: 'invented_row', position: 1, bytes: 12,
  };
  const zero: AgentSessionCounts = {
    stored: 0, waiting: 0, folderGone: 0, noAnswer: 0, held: 0, overLimit: 0, tooLarge: 0, unknownRows: 0,
  };
  const kept = (): Readonly<Record<string, AgentSessionCounts>> => unwrap(agentSessionCounts(p));
  const putDecision = (text: string): void => writeFileSync(storePath(p, AGENTS_PATH), text, { mode: 0o600 });

  describe('the counts that the scan keeps', () => {
    const LARGE = 'rollout-invented-large.jsonl.zst';
    const both = activeIn('codex', 'opencode');

    /** Seven sessions of Codex, one of each sort, and one session of another agent. */
    const sorts = async (): Promise<readonly AgentReader[]> => {
      const original = await agentSession(p, {
        agent: 'pi', nativeId: 'original', rows: LONG.map(message => said(message)),
      });
      unwrap(forgetSessions(p, [original.sessionId]));
      const slow = join(outside, 'slow');
      mkdirSync(slow);
      const codexSessions = invented('codex', [
        { id: thread(1), start: AFTER, rows: [said('Invented stored request.'), notKnown, notKnown] },
        { id: thread(2), start: BEFORE },
        { id: thread(3), start: AFTER, folder: join(outside, 'gone') },
        { id: thread(4), start: AFTER, folder: slow },
        { id: thread(5), start: AFTER, rows: LONG.map(message => said(message)) },
        { id: thread(6), start: AFTER, rows: ['One.', 'Two.', 'Three.'].map(message => said(message)) },
        { id: thread(7), start: AFTER },
      ]);
      const large: AgentReader = {
        ...codexSessions,
        head: (session, key) => session.id === thread(7) ? err('INPUT_TOO_LARGE') : codexSessions.head(session, key),
        tooLarge: session => session.id === thread(7) ? LARGE : undefined,
      };
      return [large, invented('opencode', [{ id: 'o1', start: AFTER }])];
    };
    const scanSorts = async (readers: readonly AgentReader[]): Promise<ScanReport> =>
      run({ table: both, readers, maxKeys: 2, roots: new Map([[join(outside, 'slow'), err('GIT_FAILED')]]) });

    it('keeps each count of each agent, and no file name', async () => {
      firstWorker(both);
      const readers = await sorts();

      await scanSorts(readers);

      expect(kept()).toEqual({
        codex: {
          stored: 1, waiting: 1, folderGone: 1, noAnswer: 1, held: 1, overLimit: 1, tooLarge: 1, unknownRows: 2,
        },
        opencode: { ...zero, stored: 1 },
      });
      expect(JSON.stringify(cache().counts)).not.toContain('rollout');
    });

    it('keeps the unknown rows of a session in its entry, only when there are some', async () => {
      init();
      const reader = invented('codex', [
        { id: thread(1), start: AFTER, rows: [said('Invented request.'), notKnown] },
        { id: thread(2), start: AFTER },
      ]);

      await run({ readers: [reader] });

      expect(entries().map(entry => (entry.kind === 'ours' ? entry.unknownRows ?? 'none' : entry.kind)).toSorted())
        .toEqual([1, 'none']);
    });

    /**
     * A reader that reads a file beside each session too. The file starts half written. `write` changes it, and `repair`
     * makes it whole.
     */
    function beside(version = '1', folder?: string) {
      const session = { id: thread(1), start: AFTER, ...(folder === undefined ? {} : { folder }) };
      const reader = invented('codex', [session], [], { version });
      const file = join(outside, 'beside.json');
      const write = (content: string): void => writeFileSync(file, content);
      write('{');
      const state = { heads: 0, sources: 0 };
      const whole = <T>(then: () => Result<T>): Result<T> => {
        const side = readSideJson(file, 1_000);
        return side.ok ? then() : side;
      };
      const made: AgentReader = {
        ...reader, besideFiles: () => [file],
        head: (session, key) => {
          state.heads += 1;
          return whole(() => reader.head(session, key));
        },
        source: (session, key) => {
          state.sources += 1;
          return whole(() => reader.source(session, key));
        },
      };
      return { state, readers: [made], file, write, repair: () => write('{"whole":true}') };
    }

    const passes = async (count: number, readers: readonly AgentReader[]): Promise<void> => {
      for (let pass = 0; pass < count; pass += 1) await run({ readers });
    };

    it('takes a new session after the file beside it was broken in one pass', async () => {
      init();
      const { readers, repair } = beside();

      await run({ readers });
      repair();
      await run({ readers });

      expect(stored(1)).toEqual([true]);
    });

    it('stops after 20 tries for a new session whose file beside it stays broken', async () => {
      init();
      const { state, readers } = beside();

      await passes(MAX_GIT_TRIES + 3, readers);

      expect([state.heads, state.sources]).toEqual([MAX_GIT_TRIES, 0]);
    });

    it('reads a session at the next pass after its file beside it was repaired, also after 20 tries', async () => {
      init();
      const { state, readers, repair } = beside();
      await passes(MAX_GIT_TRIES + 3, readers);

      repair();
      await run({ readers });

      expect([state.heads, stored(1)]).toEqual([MAX_GIT_TRIES + 1, [true]]);
    });

    it.each([
      ['changes and stays broken', (file: string) => writeFileSync(file, '{"cut":')],
      ['is taken away', (file: string) => rmSync(file)],
    ])('starts the 20 tries again when the broken file beside a session %s', async (_name, change) => {
      init();
      const { state, readers, file } = beside();
      await passes(MAX_GIT_TRIES + 3, readers);

      change(file);
      await passes(MAX_GIT_TRIES + 3, readers);

      expect([state.heads, state.sources]).toEqual([2 * MAX_GIT_TRIES, 0]);
    });

    it('tries no session again whose older entry holds no signature of the files beside it', async () => {
      init();
      const { state, readers, repair } = beside();
      await passes(MAX_GIT_TRIES, readers);
      const sessions = new Map([...cache().sessions].map(([key, entry]) =>
        [key, entry.kind === 'open' ? { kind: entry.kind, tries: entry.tries, pass: entry.pass } : entry]));
      unwrap(writeCache(p, { sessions, folders: [], stamp: null, listed: new Set() }));

      repair();
      await run({ readers });

      expect([state.heads, stored(1)]).toEqual([MAX_GIT_TRIES, [false]]);
    });

    it('takes no try in a look when the Gemini CLI project map is busy', async () => {
      const table = activeIn('gemini-cli');
      const options = { table, env: { ...env(), GEMINI_CLI_HOME: outside } };
      const chats = join(outside, '.gemini', 'tmp', 'work', 'chats');
      const map = join(outside, '.gemini', 'projects.json');
      const source = join(chats, 'session-invented.jsonl');
      const hash = createHash('sha256').update(p.root).digest('hex');
      const prompt = (id: string): string => JSON.stringify({ id, type: 'user', timestamp: AFTER, content: [{ text: id }] });
      mkdirSync(chats, { recursive: true });
      writeFileSync(map, JSON.stringify({ projects: { [p.root]: 'work' } }));
      writeFileSync(source, `${JSON.stringify({ sessionId: thread(1), projectHash: hash, startTime: AFTER })}\n${prompt('first')}\n`);
      init(table);
      await run(options);
      writeFileSync(map, '{');
      appendFileSync(source, `${prompt('second')}\n`);
      const tries = () => entries().map(entry => entry.kind === 'open' ? entry.tries : entry.kind);

      const look = await run({ ...options, knownOnly: true });
      const afterLook = tries();
      const full = await run(options);

      expect([look.nextWake, afterLook, full.nextWake, tries()]).toEqual([false, [0], true, [1]]);
    });

    it('reads a stored session again after the file beside it was broken, and stops after 20 tries', async () => {
      init();
      const first = beside();
      first.repair();
      await run({ readers: first.readers });
      const { readers, repair } = beside('2');

      await run({ readers });
      await run({ readers });
      repair();
      await run({ readers });
      expect(entries().map(entry => entry.kind === 'ours' && entry.state)).toEqual(['done']);
      const next = beside('3');
      await passes(MAX_GIT_TRIES + 3, next.readers);
      expect(next.state.sources + next.state.heads).toBe(MAX_GIT_TRIES);

      next.repair();
      await run({ readers: next.readers });

      expect(entries().map(entry => entry.kind === 'ours' && entry.state)).toEqual(['done']);
    });

    it('stops after 20 tries, as before, for a session with a file beside it and no answer of Git', async () => {
      const slow = join(outside, 'slow');
      mkdirSync(slow);
      init();
      const { state, readers, repair } = beside('1', slow);
      repair();
      const roots = new Map([[slow, err('GIT_FAILED')]]);

      for (let pass = 0; pass < MAX_GIT_TRIES + 3; pass += 1) await run({ readers, roots });

      expect([state.heads, state.sources]).toEqual([MAX_GIT_TRIES, 0]);
    });

    it('keeps the unknown rows of a session after a read that failed', async () => {
      init();
      const session = [{ id: thread(1), start: AFTER, rows: [said('Invented request.'), notKnown] }];
      await run({ readers: [invented('codex', session)] });
      expect(kept()['codex']?.unknownRows).toBe(1);
      const reader = invented('codex', session, [], { version: '2' });

      await run({ readers: [{ ...reader, source: () => err('IO_ERROR') }] });

      expect(entries().map(entry => entry.kind === 'ours' && entry.state)).toEqual(['next-wake']);
      expect(kept()['codex']?.unknownRows).toBe(1);
    });

    it('does not count a session whose file is gone', async () => {
      const path = mine(1);
      mine(2);
      init();
      await run();
      expect(kept()['codex']).toEqual({ ...zero, stored: 2 });
      rmSync(path);

      await run();

      expect([entries().length, kept()['codex']]).toEqual([2, { ...zero, stored: 1 }]);
    });

    it('leaves the counts as they are in the write in the middle of a scan', async () => {
      mine(1);
      init();
      await run();
      mine(2);
      const seen: unknown[] = [];

      const looking: AgentReader = {
        ...codex,
        source: (session, key) => {
          seen.push(cache().counts?.['codex']?.stored, cache().unread);
          return codex.source(session, key);
        },
      };

      await run({ readers: [looking] });

      expect([seen, cache().counts?.['codex']?.stored]).toEqual([[1, 1], 2]);
    });

    it('stores the older session after init, and drops it from the count of waiting sessions at once', async () => {
      mine(1, { at: AFTER });
      mine(2, { at: BEFORE });
      firstWorker();

      await run();
      expect([stored(1, 2), kept()['codex']]).toEqual([[true, false], { ...zero, stored: 1, waiting: 1 }]);
      init();
      expect(kept()['codex']).toEqual({ ...zero, stored: 1 });
      await run();

      expect([stored(1, 2), kept()['codex']]).toEqual([[true, true], { ...zero, stored: 2 }]);
    });

    it('counts a session over the limit of keys one time, and adds no row to it', async () => {
      const path = mine(1, { prompts: ['Invented one.'] });
      init();
      await run({ maxKeys: 2 });
      const events = unwrap(header(1)).event_count;
      say(path, 'Invented two.');
      say(path, 'Invented three.');

      await run({ maxKeys: 2 });
      say(path, 'Invented four.');
      await run({ maxKeys: 2 });
      await run({ maxKeys: 2 });

      expect(kept()['codex']).toEqual({ ...zero, overLimit: 1 });
      expect([events, unwrap(header(1)).event_count]).toEqual([1, 1]);
    });
  });

  describe('the read of the kept counts', () => {
    const stored1 = async (): Promise<void> => {
      mine(1);
      init();
      await run();
      expect(kept()['codex']).toEqual({ ...zero, stored: 1 });
    };
    const openedStore = (): readonly string[] =>
      opened.filter(path => path.endsWith('agents.json') || path.endsWith('agents-cache.json'));

    it('is empty in a managed project, and opens neither the decision file nor the cache', async () => {
      await stored1();
      unwrap(writeProjectMode(p, true));
      opened.length = 0;

      expect(kept()).toEqual({});
      expect(openedStore()).toEqual([]);
    });

    it('is empty with no decision file and with a damaged one, and opens no cache', async () => {
      await stored1();
      putDecision('{');
      opened.length = 0;
      expect(kept()).toEqual({});
      rmSync(storePath(p, AGENTS_PATH));
      expect(kept()).toEqual({});

      expect(openedStore().filter(path => path.endsWith('agents-cache.json'))).toEqual([]);
    });

    it('is empty with no cache', () => {
      init();

      expect(kept()).toEqual({});
    });

    it('gives the error of a cache that is refused', async () => {
      await stored1();
      rmSync(storePath(p, AGENTS_CACHE_PATH));
      symlinkSync(join(outside, 'target'), storePath(p, AGENTS_CACHE_PATH));

      expect(agentSessionCounts(p)).toEqual({ ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) });
    });

    it('leaves out an agent that is turned off and one that the decision file does not name', async () => {
      await stored1();
      const file = JSON.parse(readFileSync(storePath(p, AGENTS_PATH), 'utf8')) as { agents: object; off: string[] };

      putDecision(JSON.stringify({ ...file, off: ['codex'] }));
      expect(kept()).toEqual({});
      putDecision(JSON.stringify({ ...file, agents: {} }));
      expect(kept()).toEqual({});
    });

    it('does not count waiting sessions of an entry that changed since the scan', async () => {
      mine(1, { at: BEFORE });
      firstWorker();
      await run();
      expect(kept()['codex']).toEqual({ ...zero, waiting: 1 });
      const file = JSON.parse(readFileSync(storePath(p, AGENTS_PATH), 'utf8')) as { agents: { codex: object } };

      putDecision(JSON.stringify({ ...file, agents: { codex: { ...file.agents.codex, since: BEFORE } } }));

      expect(kept()['codex']).toEqual(zero);
    });
  });

  describe('a newer reader', () => {
    const session = [{ id: thread(1), start: AFTER }];
    const older = (events: string[]): readonly AgentReader[] =>
      [invented('codex', session, events, { rows: [said('Invented first request.'), notKnown] })];
    const newer = (events: string[]): readonly AgentReader[] => [invented('codex', session, events, {
      version: '2', rows: [said('Invented first request.'), said('Invented second request.')],
    })];
    const unknownRows = (): number => {
      const record = unwrap(readSideFile(p, unwrap(pathsForHeader(unwrap(header(1))))));
      return record.state === 'known' ? record.side.unknown.reduce((sum, rows) => sum + rows.count, 0) : -1;
    };

    it('reads a stored session again with no change of its files, and stores each row one time', async () => {
      init();
      const events: string[] = [];

      await run({ readers: older(events) });
      expect([unwrap(header(1)).event_count, unknownRows()]).toEqual([1, 1]);
      const second = await run({ readers: newer(events) });
      const third = await run({ readers: newer(events) });

      expect([second.added, third.added, unwrap(header(1)).event_count, unknownRows()]).toEqual([1, 0, 2, 0]);
      expect(events.filter(event => event.startsWith('make '))).toEqual([`make ${thread(1)}`, `make ${thread(1)}`]);
    });

    it('holds the version of each reader that is in the list', () => {
      expect(AGENT_READERS.map(reader => [reader.agent, reader.version]))
        .toEqual([
          ['codex', CODEX_READER], ['pi', PI_READER], ['kimi-code', KIMI_READER], ['qwen-code', QWEN_READER],
          ['gemini-cli', GEMINI_READER], ['goose', GOOSE_READER], ['opencode', OPENCODE_READER], ['crush', CRUSH_READER],
          ['cline', CLINE_READER], ['aider', AIDER_READER],
        ]);
    });
  });

  describe('a session that failed before an update', () => {
    /** Codex, where the source of each session gives `code`. It records each try. */
    const failing = (code: ErrorCode, tries: string[]): readonly AgentReader[] => [{
      ...codex,
      source: session => {
        tries.push(session.id);
        return err(code);
      },
    }];
    /** Session 1, with one row that is not stored, and the entry that an older version left of it. Gives its file. */
    async function failedBefore(): Promise<string> {
      const path = mine(1);
      init();
      await run();
      say(path, 'Invented next request.');
      // This code leaves the plain digest of the files, which is what an older version kept for a failed session.
      await run({ readers: failing('IO_ERROR', []) });
      const sessions = new Map([...cache().sessions].map(([key, entry]) =>
        [key, entry.kind === 'ours' ? { ...entry, state: 'failed' as const } : entry]));
      unwrap(writeCache(p, { sessions, folders: [], stamp: null, listed: new Set(sessions.keys()) }));
      return path;
    }

    it('stores what is not stored yet, with no change of its file, and no event two times', async () => {
      await failedBefore();
      const before = unwrap(header(1)).event_count;

      const second = await run();
      const third = await run();

      expect([second.added, third.added, unwrap(header(1)).event_count]).toEqual([1, 0, before + 1]);
      expect(entries()).toEqual([expect.objectContaining({ state: 'done' })]);
    });

    it('is tried one time only when it fails again, until its file changes', async () => {
      const path = await failedBefore();
      const tries: string[] = [];
      const readers = failing('BAD_INPUT', tries);

      for (let pass = 0; pass < 3; pass += 1) await run({ readers });
      expect([tries.length, entries()]).toEqual([1, [expect.objectContaining({ state: 'failed' })]]);

      say(path, 'Invented last request.');
      for (let pass = 0; pass < 3; pass += 1) await run({ readers });
      expect(tries.length).toBe(2);
    });
  });

  describe('a bad or large file', () => {
    /** A compressed file of more bytes than the limit, with no bytes on the disk. */
    const tooLarge = (path: string): void => truncateSync(path, MAX_PLAIN_BYTES + 1);

    it('keeps the name of a large file of a session of this project', async () => {
      mine(1);
      tooLarge(mine(1, { revert: thread(9), zst: true }));
      init();
      const { calls, readers } = spied();

      const first = await run({ readers });
      const second = await run({ readers });

      const name = fileName(thread(1), { revert: thread(9), zst: true });
      expect([counts(first)?.tooLarge, counts(second)?.tooLarge]).toEqual([
        { count: 1, names: [name] }, { count: 1, names: [name] },
      ]);
      expect([calls.source.length, stored(1)]).toEqual([1, [false]]);
    });

    it('keeps the name when the first file of a waiting session got too large', async () => {
      const path = mine(1, { at: BEFORE, zst: true });
      firstWorker();
      await run();
      tooLarge(path);
      init();

      const report = await run();

      expect(counts(report)?.tooLarge).toEqual({ count: 1, names: [fileName(thread(1), { zst: true })] });
    });

    it('keeps only a digest and a count of a large file of an unknown project', async () => {
      tooLarge(mine(1, { zst: true }));
      init();

      const report = await run();

      expect(counts(report)?.tooLarge).toEqual({ count: 1, names: [] });
      const seen = `${everything()}\n${log()}\n${JSON.stringify(report)}`;
      expect([seen.includes(thread(1)), seen.includes('rollout-'), log().includes('INPUT_TOO_LARGE')]).toEqual([false, false, true]);
    });

    it('logs the code of a bad session with no text, and reads the next one', async () => {
      const bad = join(codexHome, 'sessions', fileName(thread(1), {}));
      mkdirSync(dirname(bad), { recursive: true });
      writeFileSync(bad, 'invented marmalade, not a row\n');
      const linked = mine(2);
      linkSync(linked, join(outside, 'second-name'));
      mine(3, { at: BEFORE });
      init();

      await run();
      const length = log().length;
      await run();

      expect(stored(2, 3)).toEqual([false, true]);
      expect([log().includes('BAD_INPUT'), log().includes('UNTRUSTED_FILE')]).toEqual([true, true]);
      expect([log().includes('marmalade'), log().includes(thread(1)), log().includes(codexHome)]).toEqual([false, false, false]);
      expect(log().length).toBe(length);
    });

    it('ends the round at a fault of the whole store', async () => {
      for (const n of [1, 2, 3]) mine(n);
      const sessions = join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.sessionsDir);
      mkdirSync(sessions, { recursive: true, mode: 0o700 });
      symlinkSync(outside, join(sessions, '2026'));
      init();

      expect(await scanned()).toEqual({ ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) });
    });
  });

  describe('a session whose stored file can not be trusted', () => {
    const storedFile = (n: number, kind: 'events' | 'header'): string =>
      storePath(p, unwrap(pathsForHeader(unwrap(header(n))))[kind]);
    const UNTRUSTED = { ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) };

    /** Four stored sessions whose events file has a wrong mode and whose source grew, and an older new one. */
    async function fourBad() {
      const paths = [1, 2, 3, 4].map(n => mine(n, { at: day(22 + n) }));
      init();
      await run();
      const files = [1, 2, 3, 4].map(n => storedFile(n, 'events'));
      for (const file of files) chmodSync(file, 0o644);
      for (const path of paths) say(path, 'Invented next request.');
      mine(5);
      return files;
    }

    it('marks each one and logs its id, ends the round at the third, and lets a later worker pass them', async () => {
      await fourBad();

      const first = await scanned();

      expect([first, stored(5)]).toEqual([UNTRUSTED, [false]]);
      expect([4, 3, 2, 1].map(n => log().includes(idOf(thread(n))))).toEqual([true, true, true, false]);
      const second = await run();
      expect([second.added > 0, stored(5), log().includes(idOf(thread(1)))]).toEqual([true, [true], true]);
    });

    it('requests no extra scan for a damaged stored file and reads it again after repair', async () => {
      const source = mine(1);
      init();
      await run();
      const file = storedFile(1, 'events');
      chmodSync(file, 0o644);
      say(source, 'Invented next request.');

      const damaged = await run();
      const states = entries().map(entry => entry.kind === 'ours' && entry.state);
      chmodSync(file, 0o600);
      const repaired = await run();

      expect([damaged.nextWake, states, repaired.added]).toEqual([false, ['next-wake'], 1]);
    });

    it('reads it again in a later pass after the mode is repaired, with no change of its source', async () => {
      const files = await fourBad();
      await scanned();
      await run();
      for (const file of files) chmodSync(file, 0o600);
      const { calls, readers } = spied();

      const later = await run({ readers });

      expect([later.added, calls.source.toSorted()]).toEqual([4, [1, 2, 3, 4].map(n => thread(n))]);
    });

    it('marks only the session whose origin has such a header, and decides about it after the repair', async () => {
      mine(1);
      firstWorker();
      await run();
      expect(stored(1)).toEqual([true]);
      const file = storedFile(1, 'header');
      chmodSync(file, 0o644);
      mine(2, { fork: thread(1) });
      mine(3);

      await run();

      chmodSync(file, 0o600);
      expect([stored(2, 3), log().includes(idOf(thread(1))), log().includes(idOf(thread(2)))])
        .toEqual([[false, true], true, true]);
      await run();
      expect(stored(2)).toEqual([true]);
    });

    /** Codex, with a throw at the start of the sessions of `heads` and at the source of those of `sources`. */
    const throwing = (heads: readonly number[], sources: readonly number[] = []): readonly AgentReader[] => {
      const bad = (numbers: readonly number[], id: string): void => {
        if (numbers.some(n => thread(n) === id)) throw new Error('invented');
      };
      return [{
        ...codex,
        head: (session, key) => {
          bad(heads, session.id);
          return codex.head(session, key);
        },
        source: (session, key) => {
          bad(sources, session.id);
          return codex.source(session, key);
        },
      }];
    };

    it('counts a throw in the check or in the read of one session as a fault of that session', async () => {
      for (const n of [1, 2, 3]) mine(n);
      init();

      await run({ readers: throwing([1], [2]) });

      expect([stored(1, 2, 3), log().includes('INTERNAL'), log().includes(idOf(thread(2)))])
        .toEqual([[false, false, true], true, true]);
      expect(entries().map(entry => (entry.kind === 'ours' ? entry.state : entry.kind)).toSorted())
        .toEqual(['bad', 'done', 'failed']);
    });

    it.each([
      ['checks', [1, 2, 3, 4], [], ['bad', 'bad', 'bad']],
      ['checks and reads', [1], [2, 3], ['bad', 'failed', 'failed', 'todo']],
    ])('ends the round at the third throw of %s, with the marks written and no stamp', async (_name, heads, sources, kept) => {
      for (const n of [1, 2, 3, 4]) mine(n, { at: day(27 - n) });
      init();

      expect(await scanned({ readers: throwing(heads, sources) })).toEqual(UNTRUSTED);

      expect([entries().map(entry => (entry.kind === 'ours' ? entry.state : entry.kind)).toSorted(), cache().stamp])
        .toEqual([kept, null]);
    });
  });
});

describe('a place with `*`', () => {
  const jsonl = (name: string) => name.endsWith('.jsonl');
  const file = (path: string) => {
    mkdirSync(dirname(join(codexHome, path)), { recursive: true });
    writeFileSync(join(codexHome, path), '{}\n');
  };
  const found = (place: string, limits: ListLimits = LIST_LIMITS) => {
    const listed = listFiles([join(codexHome, place)], jsonl, limits);
    return { paths: listed.files.map(one => one.path.slice(codexHome.length + 1)).toSorted(), limited: listed.limited };
  };

  it('takes each folder name there, and only the folders that the place names', () => {
    file('projects/one/chats/a.jsonl');
    file('projects/one/chats/older/b.jsonl');
    file('projects/two/chats/c.jsonl');
    file('projects/two/notes/d.jsonl');
    file('projects/e.jsonl');
    file('projects/two/f.jsonl');

    expect(found('projects/*/chats')).toEqual({
      paths: ['projects/one/chats/a.jsonl', 'projects/one/chats/older/b.jsonl', 'projects/two/chats/c.jsonl'],
      limited: false,
    });
  });

  it('follows no link below the part before the first `*`, and that part may be a link', () => {
    file('projects/one/chats/a.jsonl');
    mkdirSync(join(outside, 'away/chats'), { recursive: true });
    writeFileSync(join(outside, 'away/chats/x.jsonl'), '{}\n');
    symlinkSync(join(outside, 'away'), join(codexHome, 'projects/linked-project'));
    mkdirSync(join(codexHome, 'projects/two'));
    symlinkSync(join(outside, 'away/chats'), join(codexHome, 'projects/two/chats'));
    symlinkSync(join(codexHome, 'projects'), join(codexHome, 'by-link'));

    expect(found('projects/*/chats')).toEqual({ paths: ['projects/one/chats/a.jsonl'], limited: false });
    expect(listFiles([join(codexHome, 'by-link/*/chats')], jsonl, LIST_LIMITS).files.map(one => one.name))
      .toEqual(['a.jsonl']);
  });

  it.each([
    ['the depth', { ...LIST_LIMITS, depth: 2 }, 0],
    ['the folders', { ...LIST_LIMITS, folders: 3 }, 1],
    ['the files', { ...LIST_LIMITS, files: 1 }, 1],
  ])('stops at the limit of %s and says so', (_name, limits, count) => {
    file('projects/one/chats/a.jsonl');
    file('projects/two/chats/c.jsonl');

    const listed = found('projects/*/chats', limits);

    expect([listed.paths.length, listed.limited]).toEqual([count, true]);
  });

  it('gives nothing, and no limit, when the part before the first `*` is not there', () => {
    expect(found('projects/*/chats')).toEqual({ paths: [], limited: false });
  });
});

describe('the list of a reader of files with a folder that it can not read', () => {
  const jsonl = (name: string) => name.endsWith('.jsonl');
  const shut = <T>(folder: string, mode: number, work: () => T): T => {
    chmodSync(folder, mode);
    try {
      return work();
    } finally {
      chmodSync(folder, 0o700);
    }
  };
  /** A folder `place/shut` with one file, beside a file that can be read. */
  const filled = (): string => {
    const place = join(outside, 'place');
    mkdirSync(join(place, 'shut'), { recursive: true });
    writeFileSync(join(place, 'a.jsonl'), '{}\n');
    writeFileSync(join(place, 'shut', 'b.jsonl'), '{}\n');
    return place;
  };

  it.each([
    ['a folder that can not be listed', 'shut', 0o000],
    ['a name with no status, in a folder with no search permission', 'shut', 0o600],
  ])('gives the code of %s, and the files that it read', (_name, below, mode) => {
    const place = filled();

    const found = shut(join(place, below), mode, () => listFiles([place], jsonl, LIST_LIMITS));

    expect([found.files.map(one => one.name), found.limited, found.unread === undefined]).toEqual([['a.jsonl'], true, false]);
  });

  it('gives the code of a place whose real path can not be read', () => {
    const place = filled();

    const found = shut(place, 0o000, () => listFiles([join(place, 'shut')], jsonl, LIST_LIMITS));

    expect([found.files, found.limited, found.unread]).toEqual([[], true, 'IO_ERROR']);
  });

  it('gives no code for a place that is not there, also below a file', () => {
    const place = filled();

    const found = listFiles([join(place, 'none'), join(place, 'a.jsonl', 'below')], jsonl, LIST_LIMITS);

    expect([found.files, found.limited, found.unread]).toEqual([[], false, undefined]);
  });

  it('gives no code for a name that no status is asked for', () => {
    const place = filled();
    writeFileSync(join(place, 'c\u0001.jsonl'), '{}\n');

    expect(listFiles([place], jsonl, LIST_LIMITS).unread).toBeUndefined();
  });

  it.each(['codex', 'pi', 'kimi-code', 'qwen-code', 'gemini-cli', 'cline'])('is handed on by the reader of %s', name => {
    const place = filled();
    const reader = AGENT_READERS.find(one => one.agent === name) as AgentReader;

    const listing = unwrap(shut(join(place, 'shut'), 0o000, () => reader.list([place], LIST_LIMITS)));

    expect([listing.unread, listing.limited, listing.partial]).toEqual(['IO_ERROR', true, undefined]);
  });
});

describe('the list of the readers', () => {
  it('holds one reader for each agent that has one', () => {
    expect(AGENT_READERS.map(reader => reader.agent))
      .toEqual(['codex', 'pi', 'kimi-code', 'qwen-code', 'gemini-cli', 'goose', 'opencode', 'crush', 'cline', 'aider']);
  });

  it('is not loaded by the modules that start the worker', () => {
    const src = resolve(import.meta.dirname, '../src');
    const seen = new Set<string>();
    const queue = ['handlers.ts', 'capture/spawn.ts', 'agents/table.ts'].map(file => join(src, file));
    for (let at = 0; at < queue.length && at < 500; at += 1) {
      const file = queue[at] as string;
      // A type import loads nothing.
      for (const [, from] of readFileSync(file, 'utf8').matchAll(/^(?:import|export) (?!type )[^;]*?'(\.[^']*)\.js';/gmu)) {
        const next = `${resolve(dirname(file), from as string)}.ts`;
        if (!seen.has(next)) {
          seen.add(next);
          queue.push(next);
        }
      }
    }
    expect(seen.size).toBeGreaterThan(3);
    expect([...seen].filter(file => /agents\/(?:readers|scan|codex|pi|kimi|qwen|gemini|tree)\.ts$/u.test(file))).toEqual([]);
  });

  it('lists the rollout files of both folders, and a revert file with its thread', () => {
    rollout(thread(1), { revert: thread(9) });
    rollout(thread(1));
    rollout(thread(2), { zst: true, below: 'archived_sessions' });
    writeFileSync(join(codexHome, 'sessions', 'history.jsonl'), '{}\n');
    writeFileSync(join(codexHome, 'sessions', 'rollout-notes.txt'), 'x');

    const found = listed();

    expect(found.limited).toBe(false);
    expect(ids(found.sessions)).toEqual([thread(1), thread(2)]);
    expect(sessionOf(thread(1)).files.map(file => file.name)).toEqual([
      fileName(thread(1), {}), fileName(thread(1), { revert: thread(9) }),
    ]);
    expect(sessionOf(thread(2)).files.map(file => [file.name, file.size > 0, file.mtimeMs > 0]))
      .toEqual([[fileName(thread(2), { zst: true }), true, true]]);
  });

  it('takes one file of a thread that is there plain and compressed', () => {
    rollout(thread(1));
    rollout(thread(1), { zst: true });
    rollout(thread(1), { below: 'archived_sessions' });

    expect(sessionOf(thread(1)).files.map(file => file.path))
      .toEqual([join(codexHome, 'sessions/2026/12/29', fileName(thread(1), {}))]);
  });

  it('does not follow a link out of the place of the agent', () => {
    rollout(thread(1));
    const real = join(outside, fileName(thread(2), {}));
    writeFileSync(real, textOf(thread(2), {}));
    symlinkSync(outside, join(codexHome, 'sessions', 'linked-folder'));
    symlinkSync(real, join(codexHome, 'sessions', fileName(thread(2), {})));

    expect(ids(listed().sessions)).toEqual([thread(1)]);
  });

  it('gives nothing for a place that is not there', () => {
    expect(listed()).toEqual({ sessions: [], limited: false });
  });

  it.each([
    ['the depth', { ...LIST_LIMITS, depth: 2 }, 0],
    ['the folders', { ...LIST_LIMITS, folders: 2 }, 0],
    ['the files', { ...LIST_LIMITS, files: 1 }, 1],
  ])('stops at the limit of %s and says so', (_name, limits, count) => {
    rollout(thread(1));
    rollout(thread(2));

    const found = listed(limits);

    expect([found.sessions.length, found.limited]).toEqual([count, true]);
  });

  it('reads the first facts of a thread from its first row', () => {
    rollout(thread(1), { cwd: '/invented/work', parent: thread(5), fork: thread(6) });

    expect(codex.head(sessionOf(thread(1)), KEY)).toEqual({
      ok: true,
      value: { nativeId: thread(1), folder: '/invented/work', startedAt: AT, parents: [thread(5), thread(6)] },
    });
  });

  it('gives no facts for a thread with no first file', () => {
    rollout(thread(1), { revert: thread(9) });

    expect(codex.head(sessionOf(thread(1)), KEY)).toEqual(expect.objectContaining({ ok: false }));
  });

  it('makes the source of all files of a thread', () => {
    rollout(thread(1));
    rollout(thread(1), { revert: thread(9) });

    expect(unwrap(codex.source(sessionOf(thread(1)), KEY)).session).toEqual(expect.objectContaining({
      nativeId: thread(1), agent: 'codex',
    }));
  });

  it('names the compressed file that is over the limit', () => {
    rollout(thread(1));
    const large = rollout(thread(1), { revert: thread(9), zst: true });
    truncateSync(large, MAX_PLAIN_BYTES + 1);
    const session = sessionOf(thread(1));

    expect(codex.source(session, KEY)).toEqual(expect.objectContaining({ ok: false }));
    expect(codex.tooLarge(session, KEY)).toBe(fileName(thread(1), { revert: thread(9), zst: true }));
  });
});
