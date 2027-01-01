import {
  chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, SessionHeader, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { consumedEntries, fixtureBatch } from '../../../tests/helpers/capture-batch.js';
import { listSessions, readEvents } from '../src/api.js';
import { CAPTURE_HOLD_MS, Deadline } from '../src/deadline.js';
import { phaseSync } from '../src/fsx.js';
import { openCurrentIndex } from '../src/index/db.js';
import { createIndexer } from '../src/index/writer.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { SESSIONS_PATH, STATE_PATH, pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { refuseSession, writeBatch, writeGroup } from '../src/store/writer.js';
import type { CaptureBatch, GroupMember, GroupOptions, Indexer, WriteStep } from '../src/store/writer.js';

/**
 * The calls of the file system that matter for the order of the writes, and a failure of a call to come. `before` and
 * `after` see each change of a store file, for a test of a power loss.
 */
const disk = vi.hoisted(() => ({
  calls: [] as string[], names: new Map<number, string>(), paths: new Map<number, string>(), through: new Set<number>(),
  /** The call to fail: `any` or a kind for a flush, `write <kind>` or `rename <kind>`. */
  failNext: undefined as string | undefined,
  /** How many calls that fit `failNext` pass before the failure. */
  skip: 0, commits: 0, noFlush: false,
  before: undefined as ((name: string) => void) | undefined,
  after: undefined as ((op: 'create' | 'through' | 'fsync' | 'rename', path: string, to?: string) => void) | undefined,
}));

/** The kind of a store file, from its path. A temp file counts as the file that it becomes. */
const kindOf = vi.hoisted(() => (path: string): string => {
  if (/state\.json/u.test(path)) return 'state';
  if (/\.src\.json/u.test(path)) return 'source';
  if (/\.agent\.json/u.test(path)) return 'side';
  if (/\.jsonl/u.test(path)) return 'events';
  if (/sessions\/\d{4}\/\d{2}$/u.test(path)) return 'folder';
  return /sessions\/.*\.json/u.test(path) ? 'header' : 'other';
});

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const inStore = (path: string): boolean => /\/sessions\/|state\.json/u.test(path);
  const trips = (matches: boolean): void => {
    if (!matches) return;
    if (disk.skip > 0) {
      disk.skip -= 1;
      return;
    }
    disk.failNext = undefined;
    throw new Error('invented failure');
  };
  const openSync: typeof actual.openSync = (path, flags, mode) => {
    const at = String(path);
    const writes = typeof flags === 'number' && (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) !== 0;
    if (writes && inStore(at)) disk.before?.(`open ${at}`);
    const made = writes && !actual.existsSync(at);
    const fd = actual.openSync(path, flags, mode);
    const kind = kindOf(at);
    disk.names.set(fd, kind);
    disk.paths.set(fd, at);
    disk.through.delete(fd);
    const sync = writes && (flags & actual.constants.O_SYNC) === actual.constants.O_SYNC;
    if (sync) disk.through.add(fd);
    if (writes && kind !== 'other') disk.calls.push(`open ${kind}${sync ? ' sync' : ''}`);
    if (made && inStore(at)) disk.after?.('create', at);
    return fd;
  };
  const writeFileSync: typeof actual.writeFileSync = (file, data, options) => {
    const at = typeof file === 'number' ? disk.paths.get(file) ?? '' : '';
    if (typeof file !== 'number' || !inStore(at)) return actual.writeFileSync(file, data, options);
    disk.before?.(`write ${at}`);
    trips(disk.failNext === `write ${kindOf(at)}`);
    actual.writeFileSync(file, data, options);
    if (disk.through.has(file)) disk.after?.('through', at);
  };
  const fsyncSync: typeof actual.fsyncSync = fd => {
    const at = disk.paths.get(fd) ?? '';
    if (inStore(at)) disk.before?.(`fsync ${at}`);
    trips(disk.failNext === 'any' || (disk.failNext !== undefined && disk.failNext === disk.names.get(fd)));
    disk.calls.push(`fsync ${disk.names.get(fd) ?? 'other'}`);
    if (!disk.noFlush) actual.fsyncSync(fd);
    if (inStore(at)) disk.after?.('fsync', at);
  };
  const renameSync: typeof actual.renameSync = (from, to) => {
    const target = String(to);
    if (inStore(target)) disk.before?.(`rename ${target}`);
    trips(disk.failNext === `rename ${kindOf(target)}`);
    disk.calls.push(`rename ${kindOf(target)}`);
    actual.renameSync(from, to);
    if (inStore(target)) disk.after?.('rename', String(from), target);
  };
  const over = { openSync, writeFileSync, fsyncSync, renameSync };
  return { ...actual, ...over, default: { ...actual, ...over } };
});

vi.mock('../src/index/db.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../src/index/db.js')>();
  const openCurrentIndex: typeof actual.openCurrentIndex = (p, options) => {
    const opened = actual.openCurrentIndex(p, options);
    if (!opened.ok) return opened;
    const { db } = opened.value;
    const transaction: typeof db.transaction = (mode, run) => {
      if (mode === 'write') disk.commits += 1;
      return db.transaction(mode, run);
    };
    return { ok: true as const, value: { ...opened.value, db: { ...db, transaction } } };
  };
  return { ...actual, openCurrentIndex };
});

const IDS = [1, 2, 3, 4].map(n => `00000000-0000-4000-8000-00000000000${n}` as SessionId);
const [FIRST, SECOND, THIRD, FOURTH] = IDS as [SessionId, SessionId, SessionId, SessionId];
const SYSTEMS = ['darwin', 'linux'] as const;

let p: ProjectRef;
function project(): ProjectRef {
  const made = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(made));
  return made;
}
beforeEach(() => {
  p = project();
  disk.calls.length = 0;
  Object.assign(disk, { failNext: undefined, skip: 0, noFlush: false, before: undefined, after: undefined });
});
afterEach(() => rmSync(p.root, { recursive: true, force: true }));

/** The temp files that are left in the folders of the sessions. */
const leftTemps = (): string[] => (existsSync(join(p.root, SESSIONS_PATH))
  ? readdirSync(join(p.root, SESSIONS_PATH), { recursive: true, encoding: 'utf8' }).filter(name => name.endsWith('.tmp'))
  : []);

const members = (ids: readonly SessionId[], events = 2): GroupMember[] =>
  ids.map(id => ({ batch: fixtureBatch(id, 0, events) }));
const group = (ids: readonly SessionId[], options: GroupOptions = {}) => unwrap(writeGroup(p, members(ids), options));
const state = () => unwrap(readState(p));
const header = (id: SessionId, at = p): SessionHeader => unwrap(findHeader(at, id));
const seqs = (id: SessionId) => unwrap(readEvents(p, id, { limit: 1_000 })).events.map(event => event.seq);
const listed = () => unwrap(listSessions(p, {})).sessions.map(s => [s.session_id, s.capture_seq]);
const filesOf = (at: ProjectRef, id: SessionId) => {
  const paths = unwrap(pathsForHeader(header(id, at)));
  return [paths.header, paths.events, paths.source].map(path => readFileSync(join(at.root, path), 'utf8'));
};

const fakeIndexer = (): Indexer & { readonly ids: string[] } => {
  const ids: string[] = [];
  return {
    ids,
    indexSessions: (_p, headers) => {
      for (const h of headers) {
        ids.push(h.session_id);
        disk.calls.push('index');
      }
      return ok({ complete: true });
    },
    removeSessions: () => ok({ complete: true }),
  };
};

/** What the next run does: the repair at the start, then a read of each session from its stored offsets. */
function nextRun(ids: readonly SessionId[], events = 2): void {
  unwrap(repairAtStart(p));
  for (const id of ids) {
    const from = consumedEntries(p, id);
    if (from < events) unwrap(writeBatch(p, fixtureBatch(id, from, events)));
  }
}

function expectWhole(ids: readonly SessionId[], events = 2): void {
  for (const id of ids) {
    expect(seqs(id)).toEqual(Array.from({ length: events }, (_, i) => i + 1));
    expect(header(id).event_count).toBe(events);
  }
  const captures = ids.map(id => header(id).capture_seq).toSorted((a, b) => a - b);
  expect(new Set(captures).size).toBe(ids.length);
  expect(state().published).toBe(captures.at(-1));
  expect(listed().map(([id]) => id).toSorted()).toEqual([...ids].toSorted());
}

describe('a group write', () => {
  it('gives each session its own capture_seq, raises the generation once by their count and publishes the last', () => {
    const before = state().gen_record;

    const written = group([FIRST, SECOND, THIRD]);

    expect(written.failed).toBe(false);
    expect(written.results).toEqual([1, 2, 3].map(captureSeq => ok({
      outcome: 'published', appended: 2, captureSeq, eventCount: 2, indexed: true, indexError: null,
    })));
    expect(state()).toMatchObject({ published: 3, gen_record: before + 3 });
    expectWhole([FIRST, SECOND, THIRD]);
  });

  it('writes the same bytes as one write for each session', () => {
    const alone = project();
    for (const { batch } of members([FIRST, SECOND])) unwrap(writeBatch(alone, batch));

    group([FIRST, SECOND]);

    // Only the project id could differ, and both test projects have the same one.
    expect([FIRST, SECOND].map(id => filesOf(p, id))).toEqual([FIRST, SECOND].map(id => filesOf(alone, id)));
    rmSync(alone.root, { recursive: true, force: true });
  });

  const STATE = ['open state', 'fsync state', 'rename state'];
  const twice = (calls: readonly string[]) => [...calls, ...calls];

  /** A new session of another agent: it has a side file too. */
  const withSide = (id: SessionId): CaptureBatch => ({
    ...fixtureBatch(id, 0, 2),
    side: {
      knownSeq: 0, agent: 'codex', way: 'reader', native_id: 'rollout-0001', product_version: '1.2.3', reader: '1', tools: '1',
      copy_of: null, parent: null, notes: 'yes', imported: [], estimated: [], unknown: [], read: 'resume',
      dropped: { pictures: 0, encoded: 0, reasoning: 0, results_without_call: 0 },
      prompts: [[0, 1, 'typed'], [1, 1, 'typed']],
    } as unknown as NonNullable<CaptureBatch['side']>,
  });
  const withAndWithoutSide = (platform: NodeJS.Platform) => unwrap(writeGroup(
    p, [{ batch: fixtureBatch(FIRST, 0, 2) }, { batch: withSide(SECOND) }], { platform, indexer: fakeIndexer() },
  ));

  it('writes through and flushes the folder before the renames of a phase and after them on macOS', () => {
    withAndWithoutSide('darwin');

    expect(phaseSync('darwin')).toBe('through');
    expect(disk.calls).toEqual([
      ...STATE,
      ...twice(['open header sync']), 'open side sync', 'fsync folder',
      ...twice(['rename header']), 'rename side', 'fsync folder',
      ...twice(['open events sync']), 'fsync folder',
      ...twice(['open source sync', 'open header sync']), 'fsync folder',
      ...twice(['rename source', 'rename header']), 'fsync folder',
      ...STATE,
      'index', 'index',
    ]);
  });

  it('adds no flush to a phase with no file to rename on macOS', () => {
    group([FIRST, SECOND]);
    disk.calls.length = 0;

    unwrap(writeGroup(p, [FIRST, SECOND].map(id => ({ batch: fixtureBatch(id, 2, 4) })), { platform: 'darwin' }));

    // The first phase of stored sessions has no temp file, so it has its one flush of the folder only.
    expect(disk.calls.filter(call => !call.startsWith('open '))).toEqual([
      'fsync state', 'rename state',
      'fsync folder',
      'fsync folder',
      'fsync folder', ...twice(['rename source', 'rename header']), 'fsync folder',
      'fsync state', 'rename state',
    ]);
  });

  it('flushes each file and then the folder of each phase on another system', () => {
    const header = ['open header', 'fsync header', 'rename header'];
    const source = ['open source', 'fsync source', 'rename source'];

    withAndWithoutSide('linux');

    expect(phaseSync('linux')).toBe('flush');
    expect(disk.calls).toEqual([
      ...STATE,
      ...twice(header), 'open side', 'fsync side', 'rename side', 'fsync folder',
      ...twice(['open events', 'fsync events']), 'fsync folder',
      ...twice([...source, ...header]), 'fsync folder',
      ...STATE,
      'index', 'index',
    ]);
  });

  /** The first step of each phase that ends with a flush. A failure armed there fails a flush of that phase. */
  const PHASES = ['generation', 'initial-header', 'append', 'source', 'publish'] as const;
  // The flush of a file, or of the state, at the first and at the last member, and the flush of the folder of a phase.
  // On macOS the first and third phase flush a folder before their renames too: `skip` 1 is the flush after them.
  const CASES = [
    ...SYSTEMS.flatMap(platform => PHASES.flatMap(step => [
      [platform, step, 1, 'any', 0] as const, [platform, step, 3, 'any', 0] as const,
      ...(step === 'generation' || step === 'publish' ? [] : [[platform, step, 1, 'folder', 0] as const]),
    ])),
    ['darwin', 'initial-header', 1, 'folder', 1] as const,
    ['darwin', 'source', 1, 'folder', 1] as const,
  ];

  it.each(CASES)('stores no session after a failed flush on %s from the step %s of member %i (%s, %i passed)', (platform, step, nth, kind, skip) => {
    const ids = [FIRST, SECOND, THIRD];
    const indexer = fakeIndexer();
    const steps: WriteStep[] = [];
    let seen = 0;

    const written = group(ids, {
      platform, indexer,
      onStep: reached => {
        steps.push(reached);
        if (reached === step && ++seen === nth) Object.assign(disk, { failNext: kind, skip });
      },
    });

    expect(disk.failNext).toBeUndefined();
    expect(leftTemps()).toEqual([]);
    expect(written.failed).toBe(true);
    expect(written.results).toEqual(ids.map(() => err('IO_ERROR')));
    const later = PHASES.slice(PHASES.indexOf(step) + 1);
    expect(steps.filter(reached => (later as readonly string[]).includes(reached) || reached === 'index')).toEqual([]);
    expect(indexer.ids).toEqual([]);
    expect(state().published).toBe(0);
    expect(listed()).toEqual([]);
    if (step !== 'source' && step !== 'publish') {
      expect(ids.map(id => consumedEntries(p, id))).toEqual([0, 0, 0]);
    }

    nextRun(ids);
    expectWhole(ids);
  });

  /** Each failure leaves at least one header above `published`. */
  const LEFT_ABOVE: readonly (readonly [string, readonly SessionId[], () => unknown])[] = [
    ...SYSTEMS.map((platform): (typeof LEFT_ABOVE)[number] => [
      `a group write whose last flush of the folder fails on ${platform}`, [FIRST, SECOND, THIRD],
      () => writeGroup(p, members([FIRST, SECOND, THIRD]), {
        platform,
        // On macOS the flush before the renames passes first.
        onStep: step => { if (step === 'source') Object.assign(disk, { failNext: 'folder', skip: platform === 'darwin' ? 1 : 0 }); },
      }),
    ]),
    ['a group write that can not publish', [FIRST, SECOND, THIRD], () => writeGroup(p, members([FIRST, SECOND, THIRD]), {
      onStep: step => { if (step === 'publish') disk.failNext = 'any'; },
    })],
    ['a single write that can not publish', [FIRST], () => writeBatch(p, fixtureBatch(FIRST, 0, 2), {
      onStep: step => { if (step === 'publish') disk.failNext = 'any'; },
    })],
    ['a single write that throws before it publishes', [FIRST], () => writeBatch(p, fixtureBatch(FIRST, 0, 2), {
      onStep: step => { if (step === 'publish') throw new Error('invented'); },
    })],
  ];

  it.each(LEFT_ABOVE)('no write gives a capture_seq again after %s, and the repair opens the store', (_name, ids, fail) => {
    fail();

    expect(writeBatch(p, fixtureBatch(FOURTH, 0, 2))).toEqual(err('IO_ERROR'));
    expect(writeGroup(p, members([FOURTH]))).toEqual(err('IO_ERROR'));
    expect(findHeader(p, FOURTH).ok).toBe(false);
    expect(state().published).toBe(0);
    expect(listed()).toEqual([]);

    nextRun([...ids, FOURTH]);
    expectWhole([...ids, FOURTH]);
  });

  it('leaves no mark for a header that was not renamed, so the next write goes on', () => {
    const written = group([FIRST, SECOND], {
      platform: 'darwin', onStep: step => { if (step === 'source') disk.failNext = 'folder'; },
    });

    expect(written.failed).toBe(true);
    expect(writeBatch(p, fixtureBatch(FOURTH, 0, 2)).ok).toBe(true);
  });

  const atHeaderOfSecond = (run: (paths: string) => void): GroupOptions => ({
    platform: 'darwin',
    onStep: (step, id) => {
      if (step === 'header' && id === SECOND) run(join(p.root, unwrap(pathsForHeader(header(SECOND))).header));
    },
  });
  const codes = (written: ReturnType<typeof group>) =>
    written.results.map(result => (result?.ok === true ? 'ok' : result?.error.code));

  it('removes the temp files of a member that leaves a phase after a part of its files', () => {
    const written = group([FIRST, SECOND, THIRD], atHeaderOfSecond(path => chmodSync(path, 0o644)));

    expect(codes(written)).toEqual(['ok', 'UNTRUSTED_FILE', 'ok']);
    expect(leftTemps()).toEqual([]);
    expect(consumedEntries(p, FIRST)).toBe(2);
  });

  it.each([
    ['its target changed', 'CONCURRENT_CHANGE', (path: string) => path],
    ['its temp file changed', 'UNTRUSTED_FILE', (path: string) => {
      const name = readdirSync(dirname(path)).find(one => one.startsWith(basename(path)) && one.endsWith('.tmp'));
      return join(dirname(path), name ?? 'absent');
    }],
  ])('checks each file after the flush: a member where %s during it gets %s and the others are written', (_case, code, victim) => {
    const written = group([FIRST, SECOND, THIRD], atHeaderOfSecond(path => {
      // The next flush of a folder is the one before the renames. Another file takes the place during it.
      let done = false;
      disk.before = name => {
        if (done || !name.startsWith('fsync ') || !name.endsWith(dirname(path))) return;
        done = true;
        const at = victim(path);
        const bytes = readFileSync(at);
        renameSync(at, `${at}.old`);
        writeFileSync(at, bytes, { mode: 0o600 });
        rmSync(`${at}.old`);
      };
    }));

    expect(codes(written)).toEqual(['ok', code, 'ok']);
    expect([FIRST, THIRD].map(id => consumedEntries(p, id))).toEqual([2, 2]);
    // The file of the other writer stays. Each temp file of this write is gone.
    expect(leftTemps().length).toBe(code === 'UNTRUSTED_FILE' ? 1 : 0);
  });

  it.each(SYSTEMS)('leaves no temp file after a failed write of one or a failed rename on %s', platform => {
    for (const failNext of ['write header', 'rename header']) {
      Object.assign(disk, { failNext, skip: 1 });

      const written = group([FIRST, SECOND, THIRD], { platform });

      expect(disk.failNext).toBeUndefined();
      expect(codes(written)).toEqual(['IO_ERROR', 'IO_ERROR', 'IO_ERROR']);
      expect(leftTemps()).toEqual([]);
      unwrap(repairAtStart(p));
    }
  });

  it('leaves no temp file when a step throws in a phase', () => {
    const written = writeGroup(p, members([FIRST, SECOND]), atHeaderOfSecond(() => { throw new Error('invented'); }));

    expect(written.ok).toBe(false);
    expect(leftTemps()).toEqual([]);
  });

  it('gives a member that is tombstoned, refused or not planned its own result and writes the others', () => {
    unwrap(refuseSession(p, FIRST, '2026-12-14T00:00:00Z'));
    const stale: CaptureBatch = { ...fixtureBatch(THIRD, 0, 2), sourceBase: 'invented' };

    const written = unwrap(writeGroup(p, [
      { batch: fixtureBatch(FIRST, 0, 2) }, { batch: fixtureBatch(SECOND, 0, 2), consent: () => false },
      { batch: stale }, { batch: fixtureBatch(FOURTH, 0, 2) },
    ]));

    expect(written.failed).toBe(false);
    expect(written.results).toEqual([
      ok(expect.objectContaining({ outcome: 'tombstoned' })), ok(expect.objectContaining({ outcome: 'refused' })),
      // The refusal before the group raised the generation too, so the number is not the first one.
      err('CONCURRENT_CHANGE'), ok(expect.objectContaining({ outcome: 'published', captureSeq: 2 })),
    ]);
    expect([FIRST, SECOND, THIRD].map(id => findHeader(p, id).ok)).toEqual([false, false, false]);
    expect(seqs(FOURTH)).toEqual([1, 2]);
  });

  it('leaves out only a member whose own file can not be written', () => {
    const written = unwrap(writeGroup(p, members([FIRST, SECOND, THIRD]), {
      onStep: (step, id) => {
        if (step !== 'append' || id !== SECOND) return;
        symlinkSync(join(p.root, 'elsewhere'), join(p.root, unwrap(pathsForHeader(header(SECOND))).events));
      },
    }));

    expect(written.failed).toBe(false);
    // The number of the member that failed stays unused.
    expect(written.results.map(result => (result?.ok === true ? result.value.captureSeq : result?.error.code)))
      .toEqual([1, 'UNTRUSTED_FILE', 3]);
    expect(state().published).toBe(3);
    expect(existsSync(join(p.root, 'elsewhere'))).toBe(false);
  });

  it('writes a session only once, and leaves its second batch to the next write', () => {
    const written = unwrap(writeGroup(p, members([FIRST, FIRST, SECOND])));

    expect(written.results.map(result => result?.ok)).toEqual([true, undefined, true]);
    expect(seqs(FIRST)).toEqual([1, 2]);
  });

  /** A clock that passes the hold deadline at the given step of the given session. */
  const expiresAt = (at: WriteStep, session: SessionId): GroupOptions => {
    let now = 0;
    return { clock: () => now, onStep: (step, id) => { if (step === at && id === session) now = 60_000; } };
  };

  it('leaves the sessions that do not fit in the hold time to the next write', () => {
    const written = group([FIRST, SECOND, THIRD], expiresAt('repair-tail', FIRST));

    expect(written.failed).toBe(false);
    expect(written.results.map(result => result?.ok)).toEqual([true, undefined, undefined]);
    expect([SECOND, THIRD].map(id => findHeader(p, id).ok)).toEqual([false, false]);
    expect(leftTemps()).toEqual([]);
    expect(state().published).toBe(1);
  });

  it('writes nothing if the hold time is over before the first write, and gives LOCK_BUSY to the plan that passed it', () => {
    const written = group([FIRST, SECOND], expiresAt('tombstones', SECOND));

    expect(written.results).toEqual([undefined, err('LOCK_BUSY')]);
    expect(findHeader(p, FIRST).ok).toBe(false);
  });

  /** A clock on which the plan of each session takes `ms`. */
  const planTakes = (ms: number): GroupOptions => {
    let now = 0;
    return { clock: () => now, onStep: step => { if (step === 'tombstones') now += ms; } };
  };
  const stored = (written: ReturnType<typeof group>) => written.results.map(result => result?.ok);

  it('plans up to half of the hold time and leaves the other sessions to the next write', () => {
    const written = group(IDS, planTakes(CAPTURE_HOLD_MS / 5));

    expect(stored(written)).toEqual([true, true, true, undefined]);
    expect(state().published).toBe(3);
  });

  it('stores one session in each write where one plan needs more than half of the hold time', () => {
    const slow = () => planTakes(CAPTURE_HOLD_MS * 0.6);

    expect(stored(group([FIRST, SECOND, THIRD], slow()))).toEqual([true, undefined, undefined]);
    expect(stored(group([SECOND, THIRD], slow()))).toEqual([true, undefined]);
    expect(stored(group([THIRD], slow()))).toEqual([true]);
    expectWhole([FIRST, SECOND, THIRD]);
  });

  it('gives LOCK_BUSY and writes nothing where one plan needs more than the hold time', () => {
    const before = state();

    const written = group([FIRST, SECOND, THIRD], planTakes(CAPTURE_HOLD_MS + 1));

    expect(written.results).toEqual([err('LOCK_BUSY'), undefined, undefined]);
    expect(findHeader(p, FIRST).ok).toBe(false);
    expect(state()).toEqual(before);
  });

  it('writes nothing with no stored state', () => {
    const bare = unwrap(checkActiveProject(initializedRoot()));

    expect(writeGroup(bare, members([FIRST]))).toEqual(err('NOT_FOUND'));
    expect(existsSync(join(bare.root, SESSIONS_PATH))).toBe(false);
    rmSync(bare.root, { recursive: true, force: true });
  });

  it('indexes the rows of several sessions in transactions of at most 1,000 rows', () => {
    const indexer = createIndexer();
    unwrap(writeBatch(p, fixtureBatch(FOURTH, 0, 1), { indexer }));

    disk.commits = 0;
    unwrap(writeGroup(p, members([FIRST, SECOND]), { indexer }));
    const small = disk.commits;
    disk.commits = 0;
    const written = unwrap(writeGroup(p, members([THIRD, `00000000-0000-4000-8000-000000000005` as SessionId], 600), { indexer }));

    expect([small, disk.commits]).toEqual([1, 2]);
    expect(written.results.map(result => result?.ok === true && result.value.indexed)).toEqual([true, true]);
    // A second run of the index finds nothing to add, so each watermark is at the last row of its session.
    disk.commits = 0;
    const deadline = unwrap(Deadline.start(2_000));
    for (const id of [FIRST, SECOND, THIRD]) unwrap(indexer.indexSessions(p, [header(id)], deadline));
    expect(disk.commits).toBe(0);
  });
});

describe('a power loss in a group write', () => {
  const GROUP = [FIRST, SECOND, THIRD];
  const TOTAL = 4;
  /** `drive`: the bytes that the drive holds. `durable`: those that a power loss can not take. */
  interface Inode { drive: Buffer; durable: Buffer }
  interface Crash { readonly name: string; readonly files: ReadonlyMap<string, Buffer>; readonly state: Buffer }

  it.each(SYSTEMS.flatMap(platform => [[platform, true] as const, [platform, false] as const]))(
    'on %s (a stored session in the group: %s) loses no row that the offsets cover and doubles none, on a drive that keeps a rename and loses bytes',
    (platform, existing) => {
      if (existing) unwrap(writeBatch(p, fixtureBatch(FIRST, 0, 2)));
      const month = join(p.root, SESSIONS_PATH, '2026', '12');
      const statePath = join(p.root, STATE_PATH);
      const inode = (bytes: Buffer): Inode => ({ drive: bytes, durable: bytes });
      const live = new Map<string, Inode>(existsSync(month)
        ? readdirSync(month).map(name => [name, inode(readFileSync(join(month, name)))]) : []);
      let stored = new Map(live);
      // The names that changed since the last flush of the folder.
      let pending: [string, Inode][] = [];
      const states = [readFileSync(statePath)];
      const crashes: Crash[] = [];
      const crash = (name: string): void => {
        const variants: [string, readonly (readonly [string, Inode])[]][] = [['none', []], ['all', pending],
          ...pending.map((one, at): [string, [string, Inode][]] => [`only ${at}`, [one]])];
        for (const [variant, applied] of variants) {
          const folder = new Map(stored);
          for (const [file, node] of applied) folder.set(file, node);
          const files = new Map([...folder].filter(([file]) => !file.endsWith('.tmp')).map(([file, node]) => [file, node.durable]));
          for (const [at, value] of states.entries()) crashes.push({ name: `${name}, ${variant}, state ${at}`, files, state: value });
        }
      };
      const track: NonNullable<typeof disk.after> = (op, path, to) => {
        const name = basename(path);
        if (path === month && op === 'fsync') {
          // On macOS the flush is one of the drive: it covers the bytes that were written through.
          if (platform === 'darwin') for (const node of live.values()) node.durable = node.drive;
          stored = new Map(live);
          pending = [];
        } else if (/state\.json/u.test(path)) {
          if (op === 'rename') states.push(readFileSync(String(to)));
        } else if (op === 'create') {
          const node = inode(Buffer.alloc(0));
          live.set(name, node);
          if (!name.endsWith('.tmp')) pending.push([name, node]);
        } else if (op === 'rename') {
          const node = live.get(name) as Inode;
          live.delete(name);
          live.set(basename(String(to)), node);
          pending.push([basename(String(to)), node]);
        } else {
          const node = live.get(name) as Inode;
          node.drive = readFileSync(path);
          if (op === 'fsync') node.durable = node.drive;
        }
      };
      Object.assign(disk, { noFlush: true, before: crash, after: track });

      const written = unwrap(writeGroup(
        p, GROUP.map((id, at) => ({ batch: fixtureBatch(id, existing && at === 0 ? 2 : 0, TOTAL) })), { platform },
      ));
      crash('end');
      Object.assign(disk, { before: undefined, after: undefined });

      expect(written.failed).toBe(false);
      const bad: string[] = [];
      for (const one of crashes) {
        rmSync(month, { recursive: true, force: true });
        mkdirSync(month, 0o700);
        for (const [name, bytes] of one.files) writeFileSync(join(month, name), bytes, { mode: 0o600 });
        writeFileSync(statePath, one.state, { mode: 0o600 });
        const repaired = repairAtStart(p);
        const faults: string[] = repaired.ok ? [] : [repaired.error.code];
        for (const id of repaired.ok ? GROUP : []) {
          const from = consumedEntries(p, id);
          if (from < TOTAL) {
            const done = writeBatch(p, fixtureBatch(id, from, TOTAL));
            if (!done.ok) faults.push(done.error.code);
          }
          const read = readEvents(p, id, { limit: 100 });
          const got = read.ok ? read.value.events.map(event => `${event.seq}:${event.source_uid}`) : [read.error.code];
          const want = fixtureBatch(id, 0, TOTAL).events.map((event, at) => `${at + 1}:${event.source_uid}`);
          if (got.join() !== want.join()) faults.push(`${id.at(-1)} has ${got.length} rows from ${from}`);
        }
        const numbers = GROUP.flatMap(id => {
          const found = findHeader(p, id);
          return found.ok ? [found.value.capture_seq] : [];
        });
        if (new Set(numbers).size !== GROUP.length) faults.push(`numbers ${numbers.join()}`);
        if (faults.length > 0) bad.push(`${one.name}: ${faults.join('; ')}`);
      }
      expect(crashes.length).toBeGreaterThan(50);
      expect({ states: bad.length, first: bad.slice(0, 4) }).toEqual({ states: 0, first: [] });
    }, 300_000,
  );
});

describe('the index of a group', () => {
  const GROUP = [FIRST, SECOND, THIRD];
  /** The rows of each session in the index, which its watermark names, or `undefined` for a session that is not there. */
  const marks = (): (number | undefined)[] => {
    const { db } = unwrap(openCurrentIndex(p, { create: true }));
    const found = GROUP.map(id => {
      const mark = unwrap(unwrap(db.prepare('SELECT indexed_seq AS n FROM sessions WHERE session_id = ?')).get(id))?.['n'];
      const count = unwrap(unwrap(db.prepare('SELECT count(*) AS n FROM events WHERE session_id = ?')).get(id))?.['n'];
      expect(count).toBe(mark ?? 0);
      return mark as number | undefined;
    });
    unwrap(db.close());
    return found;
  };

  it.each(['stop', 'throw'] as const)('that ends with a %s after the publish is completed by the next start', how => {
    const real = createIndexer();
    let calls: number | undefined;
    const indexer: Indexer = how === 'stop' ? real : { ...real, indexSessions: () => { throw new Error('invented'); } };

    // `stop`: the hold time is over after the first transaction of the index.
    const written = unwrap(writeGroup(p, members(GROUP, 600), {
      indexer,
      clock: () => (calls !== undefined && ++calls > 1 ? 60_000 : 0),
      onStep: step => { if (step === 'index') calls = 0; },
    }));

    expect(written.results.map(one => one?.ok === true && [one.value.outcome, one.value.indexed]))
      .toEqual(GROUP.map(() => ['published', false]));
    expect(marks()).toEqual(how === 'stop' ? [600, 400, undefined] : [undefined, undefined, undefined]);
    expect(unwrap(repairAtStart(p, { indexer: real })).complete).toBe(true);
    expect(marks()).toEqual([600, 600, 600]);
  });
});
