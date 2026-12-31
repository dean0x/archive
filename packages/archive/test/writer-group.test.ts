import { existsSync, readFileSync, rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, SessionHeader, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { consumedEntries, fixtureBatch } from '../../../tests/helpers/capture-batch.js';
import { listSessions, readEvents } from '../src/api.js';
import { Deadline } from '../src/deadline.js';
import { phaseSync } from '../src/fsx.js';
import { createIndexer } from '../src/index/writer.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { SESSIONS_PATH, pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { refuseSession, writeBatch, writeGroup } from '../src/store/writer.js';
import type { CaptureBatch, GroupMember, GroupOptions, Indexer, WriteStep } from '../src/store/writer.js';

/** The calls of the file system that matter for the order of the writes, and a failure of a flush to come. */
const disk = vi.hoisted(() => ({
  calls: [] as string[], names: new Map<number, string>(), failNext: undefined as 'any' | 'folder' | undefined, commits: 0,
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
  const openSync: typeof actual.openSync = (path, flags, mode) => {
    const fd = actual.openSync(path, flags, mode);
    const kind = kindOf(String(path));
    disk.names.set(fd, kind);
    const writes = typeof flags === 'number' && (flags & (actual.constants.O_WRONLY | actual.constants.O_RDWR)) !== 0;
    if (writes && kind !== 'other') {
      disk.calls.push(`open ${kind}${(flags & actual.constants.O_SYNC) === actual.constants.O_SYNC ? ' sync' : ''}`);
    }
    return fd;
  };
  const fsyncSync: typeof actual.fsyncSync = fd => {
    if (disk.failNext === 'any' || (disk.failNext !== undefined && disk.failNext === disk.names.get(fd))) {
      disk.failNext = undefined;
      throw new Error('invented flush failure');
    }
    disk.calls.push(`fsync ${disk.names.get(fd) ?? 'other'}`);
    actual.fsyncSync(fd);
  };
  const renameSync: typeof actual.renameSync = (from, to) => {
    disk.calls.push(`rename ${kindOf(String(to))}`);
    actual.renameSync(from, to);
  };
  return { ...actual, default: { ...actual, openSync, fsyncSync, renameSync }, openSync, fsyncSync, renameSync };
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
  disk.failNext = undefined;
});
afterEach(() => rmSync(p.root, { recursive: true, force: true }));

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
    indexSession: (_p, h) => {
      ids.push(h.session_id);
      disk.calls.push('index');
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

  it('writes through and ends each phase with one flush of the folder on macOS', () => {
    const header = ['open header sync', 'rename header'];
    const source = ['open source sync', 'rename source'];

    group([FIRST, SECOND], { platform: 'darwin', indexer: fakeIndexer() });

    expect(phaseSync('darwin')).toBe('through');
    expect(disk.calls).toEqual([
      ...STATE,
      ...twice(header), 'fsync folder',
      ...twice(['open events sync']), 'fsync folder',
      ...twice([...source, ...header]), 'fsync folder',
      ...STATE,
      'index', 'index',
    ]);
  });

  it('flushes each file and then the folder of each phase on another system', () => {
    const header = ['open header', 'fsync header', 'rename header'];
    const source = ['open source', 'fsync source', 'rename source'];

    group([FIRST, SECOND], { platform: 'linux', indexer: fakeIndexer() });

    expect(phaseSync('linux')).toBe('flush');
    expect(disk.calls).toEqual([
      ...STATE,
      ...twice(header), 'fsync folder',
      ...twice(['open events', 'fsync events']), 'fsync folder',
      ...twice([...source, ...header]), 'fsync folder',
      ...STATE,
      'index', 'index',
    ]);
  });

  /** The first step of each phase that ends with a flush. A failure armed there fails a flush of that phase. */
  const PHASES = ['generation', 'initial-header', 'append', 'source', 'publish'] as const;
  // The flush of a file, or of the state, at the first and at the last member, and the flush of the folder of a phase.
  const CASES = SYSTEMS.flatMap(platform => PHASES.flatMap(step => [
    [platform, step, 1, 'any'] as const, [platform, step, 3, 'any'] as const,
    ...(step === 'generation' || step === 'publish' ? [] : [[platform, step, 1, 'folder'] as const]),
  ]));

  it.each(CASES)('stores no session after a failed flush on %s from the step %s of member %i (%s)', (platform, step, nth, kind) => {
    const ids = [FIRST, SECOND, THIRD];
    const indexer = fakeIndexer();
    const steps: WriteStep[] = [];
    let seen = 0;

    const written = group(ids, {
      platform, indexer,
      onStep: reached => {
        steps.push(reached);
        if (reached === step && ++seen === nth) disk.failNext = kind;
      },
    });

    expect(disk.failNext).toBeUndefined();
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
    ['a group write whose last flush of the folder fails', [FIRST, SECOND, THIRD], () => writeGroup(p, members([FIRST, SECOND, THIRD]), {
      onStep: step => { if (step === 'source') disk.failNext = 'folder'; },
    })],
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
    expect(state().published).toBe(1);
  });

  it('gives each session LOCK_BUSY if the hold time is over before the first write', () => {
    const written = group([FIRST, SECOND], expiresAt('tombstones', SECOND));

    expect(written.results).toEqual([err('LOCK_BUSY'), err('LOCK_BUSY')]);
    expect(findHeader(p, FIRST).ok).toBe(false);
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
    for (const id of [FIRST, SECOND, THIRD]) unwrap(indexer.indexSession(p, header(id), deadline));
    expect(disk.commits).toBe(0);
  });
});
