import {
  chmodSync, existsSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, truncateSync, unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIDE_FILE_MAX_BYTES, SIDE_LIST_MAX, err } from '@internal/contract';
import type { DroppedCounts, ProjectRef, SessionId, SideFile } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent } from '../../../tests/helpers/capture-batch.js';
import { appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { spawnReadyChild, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { listSessions, readEvents } from '../src/api.js';
import { forgetSessions } from '../src/forget.js';
import { stagingName } from '../src/fsx.js';
import { storePath } from '../src/guards.js';
import { createIndexer } from '../src/index/writer.js';
import { checkActiveProject } from '../src/project.js';
import { search, show } from '../src/recall/engine.js';
import { isTaskKey } from '../src/redact/late-output.js';
import { nextSideFile, readSideFile, sideFileUpTo, storedNativeId, storedRowType } from '../src/store/agent-file.js';
import type { SideBatch } from '../src/store/agent-file.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader, sessionPaths } from '../src/store/paths.js';
import type { SessionPaths } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';
import { fullSideLists } from '../src/store/side-file.js';
import { readState } from '../src/store/state.js';
import { WRITE_STEPS, writeBatch } from '../src/store/writer.js';
import type { CaptureBatch, WriteStep } from '../src/store/writer.js';

const unlinked: string[] = [];
vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, unlinkSync: (path: string) => { unlinked.push(path); actual.unlinkSync(path); } };
});

// The children run the built package: run `npm run build` first.
const crashChild = fileURLToPath(new URL('../../../tests/helpers/crash-child.ts', import.meta.url));
const interleaveChild = fileURLToPath(new URL('../../../tests/helpers/interleave-child.ts', import.meta.url));
const NODE = ['--disable-warning=ExperimentalWarning'];

const ZERO: DroppedCounts = { pictures: 0, encoded: 0, reasoning: 0, results_without_call: 0 };
const KEY = Buffer.alloc(32, 7);

let p: ProjectRef;
const barriers: string[] = [];
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unlinked.splice(0);
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  for (const dir of barriers.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const paths = (): SessionPaths => unwrap(sessionPaths(SESSION, 2026, 12));
const fileOf = (relPath: string): string => storePath(p, relPath);
const sideText = (): string => readFileSync(fileOf(paths().side), 'utf8');
const sideJson = (): Record<string, unknown> => JSON.parse(sideText()) as Record<string, unknown>;
const header = () => unwrap(findHeader(p, SESSION));
const events = () => unwrap(readEvents(p, SESSION, { limit: 1_000 })).events;

function known(): SideFile {
  const record = unwrap(readSideFile(p, paths()));
  if (record.state !== 'known') throw new Error(`side file is ${record.state}`);
  return record.side;
}

type Facts = Partial<SideBatch>;

/** The side part of a batch of `count` new prompts, one event each. */
function side(count: number, knownSeq: number, over: Facts = {}): SideBatch {
  return {
    knownSeq, agent: 'codex', way: 'reader', native_id: 'rollout-0001', product_version: '1.2.3', reader: '1', tools: '1',
    copy_of: null, parent: null, notes: 'yes', imported: [], estimated: [], unknown: [], dropped: ZERO,
    prompts: Array.from({ length: count }, (_, i) => [i, 1, 'typed'] as const),
    read: 'resume',
    ...over,
  } as SideBatch;
}

/** A batch of the entries from `from` up to, not including, `to`, for a session of another agent. */
function agentBatch(from: number, to: number, knownSeq = from, over: Facts = {}): CaptureBatch {
  return { ...fixtureBatch(SESSION, from, to), side: side(to - from, knownSeq, over) };
}

const write = (batch: CaptureBatch) => writeBatch(p, batch);
const promptSeqs = (file: SideFile): number[] => file.prompts.map(prompt => prompt[0]);
const seqs = (to: number): number[] => Array.from({ length: to }, (_, i) => i + 1);

/** Each file of the month folder with its bytes. */
function snapshot(): Record<string, string> {
  const dir = fileOf(paths().dir);
  return Object.fromEntries(readdirSync(dir).sort().map(name => [name, readFileSync(join(dir, name), 'utf8')]));
}

function replaceSide(text: string): void {
  writeFileSync(fileOf(paths().side), text, { mode: 0o600 });
}

describe('a batch with a side file', () => {
  it('writes it next to the header, with mode 0600 and the entries at the seqs of the rows', () => {
    unwrap(write(agentBatch(0, 3, 0, { imported: [0, 1], estimated: [2], prompts: [[2, 1, 'typed']] })));

    expect(basename(fileOf(paths().side))).toBe(`${SESSION}.agent.json`);
    expect(dirname(paths().side)).toBe(dirname(paths().header));
    expect(statSync(fileOf(paths().side)).mode & 0o777).toBe(0o600);
    expect(known()).toEqual({
      v: 1, agent: 'codex', way: 'reader', native_id: 'rollout-0001', product_version: '1.2.3', reader: '1', tools: '1',
      copy_of: null, parent: null, imported: [[1, 2]], prompts: [[3, 1, 'typed']], estimated: [[3, 3]], replaced: [], undone: [],
      unknown: [], dropped: ZERO, notes: 'yes',
    });
  });

  it('counts the seqs of a later batch from the last line, joins ranges and adds counts', () => {
    const dropped = { ...ZERO, pictures: 2 };
    const unknown = [{ type: 'event/new', count: 1, first: 4, bytes: 10 }];
    unwrap(write(agentBatch(0, 2, 0, { imported: [1], dropped, unknown })));

    unwrap(write(agentBatch(2, 4, 2, { imported: [0], dropped, unknown: [{ type: 'event/new', count: 2, first: 9, bytes: 5 }] })));

    expect(known().imported).toEqual([[2, 3]]);
    expect(promptSeqs(known())).toEqual([1, 2, 3, 4]);
    expect(known().dropped).toEqual({ ...ZERO, pictures: 4 });
    expect(known().unknown).toEqual([{ type: 'event/new', count: 3, first: 4, bytes: 15 }]);
  });

  it('writes header, side file, events, offsets, header and publish in this order', () => {
    const seen: [WriteStep, boolean, boolean, boolean][] = [];
    unwrap(writeBatch(p, agentBatch(0, 2), {
      onStep: step => seen.push([step, existsSync(fileOf(paths().header)), existsSync(fileOf(paths().side)),
        existsSync(fileOf(paths().events))]),
    }));

    expect(seen.map(([step]) => step)).toEqual([...WRITE_STEPS]);
    expect(seen.find(([step]) => step === 'side')).toEqual(['side', true, false, false]);
    expect(seen.find(([step]) => step === 'append')).toEqual(['append', true, true, false]);
  });

  it('holds zero events in the header while the side file is written', () => {
    const counts: number[] = [];
    unwrap(writeBatch(p, agentBatch(0, 2), {
      onStep: step => { if (step === 'side') counts.push(header().event_count); },
    }));
    expect(counts).toEqual([0]);
  });
});

it('writes the same three files with the same bytes for a Claude Code batch', () => {
  const steps: WriteStep[] = [];
  unwrap(writeBatch(p, fixtureBatch(SESSION, 0, 1), { onStep: step => steps.push(step) }));

  expect(steps).toEqual(WRITE_STEPS.filter(step => step !== 'side'));
  expect(snapshot()).toEqual({
    [`${SESSION}.json`]: '{"v":1,"type":"session","session_id":"f7347f14-76b7-40cb-91da-193301d6afe9",' +
      '"project_id":"12345678-1234-4234-8234-123456789abc","cwd_rel":".","git_branch":null,"head_start":null,' +
      '"head_end":null,"started_at":"2026-12-14T00:00:00Z","ended_at":null,"last_event_at":"2026-12-14T00:00:00Z",' +
      '"title":"fixture","event_count":1,"capture_seq":1,"cc_version":null,"redaction":{"rules":"fixture","version":3},' +
      '"redaction_floor":3,"status":"open","forked_from":null}\n',
    [`${SESSION}.jsonl`]: '{"seq":1,"ts":"2026-12-14T00:00:00Z","kind":"user","agent":"main","tool":null,' +
      '"tool_use_id":null,"head":null,"text":"turn 0","truncated":false,"redactions":0,' +
      '"source_uid":"h:00000000000000000000000000000000:0"}\n',
    [`${SESSION}.src.json`]: '{"files":{"main":{"offset":1,"size":1,"mtime_ms":1,"fingerprint":null,' +
      '"head_fingerprint":"0000000000000000000000000000000000000000000000000000000000000001",' +
      '"tail_fingerprint":"0000000000000000000000000000000000000000000000000000000000000001",' +
      '"last_seq":1,"open_tool_pairs":{}}},"unknown_entries":0,"oversize_entries":0}\n',
  });
});

describe('the last seq that the key set knows', () => {
  it.each([['older than the last line', 1], ['newer than the last line', 3]])(
    'refuses a batch with a seq %s and writes nothing', (_name, knownSeq) => {
      unwrap(write(agentBatch(0, 2)));
      const before = snapshot();
      const state = unwrap(readState(p));

      expect(write(agentBatch(2, 3, knownSeq))).toEqual(err('CONCURRENT_CHANGE'));

      expect(snapshot()).toEqual(before);
      expect(unwrap(readState(p))).toEqual(state);
    },
  );

  it('lets the first of two writers with the same new row store it', () => {
    unwrap(write(agentBatch(0, 1)));
    const same = agentBatch(1, 2, 1);

    expect(unwrap(write(same))).toMatchObject({ appended: 1, eventCount: 2 });
    expect(write(same)).toEqual(err('CONCURRENT_CHANGE'));
    expect(events()).toHaveLength(2);
    expect(promptSeqs(known())).toEqual([1, 2]);
  });

  it('keeps a second writer out while the first one writes, and then refuses its old seq', async () => {
    unwrap(write(agentBatch(0, 1)));
    const batch = agentBatch(1, 2, 1);
    const batchFile = join(p.root, 'batch.json');
    writeFileSync(batchFile, JSON.stringify(batch), { mode: 0o600 });
    const dir = makeBarrier();
    barriers.push(dir);
    const child = spawnReadyChild(
      process.execPath, [...NODE, interleaveChild, 'write', 'append', dir, batchFile], 'never printed', p.root,
      BARRIER_CHILD_KILL_MS,
    );
    await waitForReach(dir, 'append');

    expect(writeBatch(p, batch, { waitMs: 0 })).toEqual(err('LOCK_BUSY'));

    release(dir, 'append');
    expect(await child.exit).toBe(0);
    expect(write(batch)).toEqual(err('CONCURRENT_CHANGE'));
    expect(events()).toHaveLength(2);
    expect(promptSeqs(known())).toEqual([1, 2]);
  });

  it('reads past more lines than one tail holds when the offsets are old', () => {
    // A full read writes no offsets before its end, so the lines above the covered seq grow with each batch.
    for (let from = 0; from < 11_000; from += 1_000) {
      unwrap(write(agentBatch(from, from + 1_000, from, { read: 'part' })));
    }
    expect(unwrap(write(agentBatch(11_000, 11_001, 11_000, { read: 'last', replaced: [], undone: [] })))).toMatchObject(
      { eventCount: 11_001 });
    expect(write(agentBatch(11_001, 11_002, 5))).toEqual(err('CONCURRENT_CHANGE'));
  }, 60_000);
});

describe('a read from the start', () => {
  const marked = () => agentBatch(0, 3, 0, { read: 'last', replaced: [[{ index: 0 }, { index: 2 }]], undone: [{ index: 1 }] });

  it('writes no offsets file and keeps the reader, the tool table and the marks before its last batch', () => {
    unwrap(write(marked()));
    const offsets = readFileSync(fileOf(paths().source), 'utf8');

    unwrap(write(agentBatch(3, 5, 3, {
      read: 'part', reader: '2', tools: '2', dropped: { ...ZERO, reasoning: 5 },
      unknown: [{ type: 'later', count: 1, first: 0, bytes: 1 }],
    })));

    expect(readFileSync(fileOf(paths().source), 'utf8')).toBe(offsets);
    expect(known()).toMatchObject({
      reader: '1', tools: '1', replaced: [[1, 3]], undone: [[2, 2]], dropped: ZERO, unknown: [],
    });
    expect(promptSeqs(known())).toEqual(seqs(5));
  });

  it('writes no offsets file at all for a new session', () => {
    unwrap(write(agentBatch(0, 2, 0, { read: 'part' })));

    expect(existsSync(fileOf(paths().source))).toBe(false);
    expect(known()).toMatchObject({ reader: null, tools: null, replaced: [], undone: [] });
    expect(header().event_count).toBe(2);
  });

  it('writes the marks, the counts and the offsets whole with its last batch', () => {
    unwrap(write({ ...marked(), side: side(3, 0, { read: 'last', replaced: [[{ index: 0 }, { index: 1 }]], undone: [{ index: 0 }], dropped: { ...ZERO, encoded: 9 } }) }));
    unwrap(write(agentBatch(3, 4, 3, { read: 'part' })));

    unwrap(write(agentBatch(4, 5, 4, {
      read: 'last', reader: '2', tools: '2', replaced: [[{ seq: 2 }, { index: 0 }]],
      undone: [{ seq: 4 }, { index: 0 }, { seq: 1 }], dropped: { ...ZERO, encoded: 3 },
    })));

    expect(known()).toMatchObject({
      reader: '2', tools: '2', replaced: [[2, 5]], undone: [[1, 1], [4, 5]], dropped: { ...ZERO, encoded: 3 },
    });
    expect(JSON.parse(readFileSync(fileOf(paths().source), 'utf8'))).toMatchObject({ files: { main: { last_seq: 5 } } });
  });

  it('adds no event twice when two workers read the same session from its start', () => {
    unwrap(write(agentBatch(0, 1)));
    const first = agentBatch(1, 2, 1, { read: 'part' });
    const second = agentBatch(1, 3, 1, { read: 'last', replaced: [], undone: [] });

    unwrap(write(first));

    expect(write(second)).toEqual(err('CONCURRENT_CHANGE'));
    expect(events().map(event => event.text)).toEqual(['turn 0', 'turn 1']);
  });

  it('keeps the stored marks in a normal read', () => {
    unwrap(write(marked()));

    unwrap(write(agentBatch(3, 4)));

    expect(known()).toMatchObject({ replaced: [[1, 3]], undone: [[2, 2]] });
  });
});

describe('a field that this version does not know', () => {
  function addLaterFields(): void {
    const stored = sideJson();
    replaceSide(JSON.stringify({
      ...stored, position: { time: 5, id: 'a' },
      dropped: { ...(stored.dropped as object), later_count: 4 },
      unknown: (stored.unknown as object[]).map(item => ({ ...item, later_note: 'x' })),
    }));
  }

  it('does not hide the agent', () => {
    unwrap(write(agentBatch(0, 1)));
    addLaterFields();
    expect(known().agent).toBe('codex');
  });

  it.each(['resume', 'part', 'last'] as const)('stays at each depth after a %s batch', read => {
    const unknown = [{ type: 'event/new', count: 1, first: 0, bytes: 1 }];
    unwrap(write(agentBatch(0, 1, 0, { unknown })));
    addLaterFields();

    unwrap(write(agentBatch(1, 2, 1, read === 'last' ? { read, unknown, replaced: [], undone: [] } : { read, unknown })));

    expect(sideJson()).toMatchObject({
      position: { time: 5, id: 'a' }, dropped: { later_count: 4 }, unknown: [{ type: 'event/new', later_note: 'x' }],
    });
  });
});

describe('a side file that does not give its agent', () => {
  const damage: readonly (readonly [string, () => void])[] = [
    ['missing', () => unlinkSync(fileOf(paths().side))],
    ['cut off', () => truncateSync(fileOf(paths().side), 20)],
    ['with a wrong value', () => replaceSide(JSON.stringify({ ...sideJson(), agent: 'No Agent' }))],
    ['not UTF-8', () => writeFileSync(fileOf(paths().side), Buffer.from([0xff, 0xfe]), { mode: 0o600 })],
    ['too large', () => replaceSide(`${sideText().trim()}${' '.repeat(SIDE_FILE_MAX_BYTES)}`)],
  ];

  it.each(damage)('reads a file that is %s as agent not known, and the next batch replaces it', (_name, spoil) => {
    unwrap(write(agentBatch(0, 2)));
    spoil();
    expect(unwrap(readSideFile(p, paths()))).toEqual({ state: 'unknown' });

    unwrap(write(agentBatch(2, 3)));

    expect(promptSeqs(known())).toEqual([3]);
  });

  it('leaves a file of a later version as it is', () => {
    unwrap(write(agentBatch(0, 1)));
    replaceSide(JSON.stringify({ ...sideJson(), v: 2 }));
    const before = sideText();
    expect(unwrap(readSideFile(p, paths()))).toEqual({ state: 'later' });

    unwrap(write(agentBatch(1, 2)));

    expect(sideText()).toBe(before);
    expect(events()).toHaveLength(2);
  });

  it.each([
    ['a link', () => {
      const target = join(p.root, 'elsewhere.json');
      writeFileSync(target, sideText(), { mode: 0o600 });
      unlinkSync(fileOf(paths().side));
      symlinkSync(target, fileOf(paths().side));
    }],
    ['open to other users', () => chmodSync(fileOf(paths().side), 0o644)],
  ])('refuses a file that is %s and writes nothing', (_name, spoil) => {
    unwrap(write(agentBatch(0, 1)));
    spoil();
    const before = snapshot();

    expect(write(agentBatch(1, 2))).toEqual(err('UNTRUSTED_FILE'));
    expect(snapshot()).toEqual(before);
  });
});

describe('bad input', () => {
  it.each([
    ['a prompt row outside the batch', { prompts: [[2, 1, 'typed']] }],
    ['an imported row below zero', { imported: [-1] }],
    ['an estimated row that is no whole number', { estimated: [0.5] }],
    ['five pieces', { prompts: [[0, 5, 'typed']] }],
    ['a mark that does not exist', { prompts: [[0, 1, 'maybe']] }],
    ['a name that is no agent', { agent: 'No Agent' }],
    ['a count below zero', { dropped: { ...ZERO, pictures: -1 } }],
    ['a mark on a seq above the known one', { read: 'last', replaced: [], undone: [{ seq: 1 }] }],
    ['a mark on a row outside the batch', { read: 'last', replaced: [[{ index: 0 }, { index: 2 }]], undone: [] }],
  ] as readonly (readonly [string, object])[])('refuses %s before the first write', (_name, over) => {
    expect(write(agentBatch(0, 2, 0, over as Facts))).toEqual(err('BAD_INPUT'));
    expect(existsSync(fileOf(paths().dir))).toBe(false);
  });
});

describe('text from another agent', () => {
  // Invented text in the form of a token. It is put together here so that the source file holds no token.
  const TOKEN = ['ghp', '_', 'k9QmZ7t2RbNcv5YxD4h8Wsj3p6GefUk9QmZ7'].join('').slice(0, 40);
  const HASHED = /^h:[0-9a-f]{32}$/;

  it.each([['a token', TOKEN], ['control characters', 'id\u0000\nnext']])(
    'stores no native id, version or row type with %s as text', (_name, bad) => {
      unwrap(write(agentBatch(0, 1, 0, {
        native_id: bad, product_version: bad, reader: bad, tools: bad,
        unknown: [{ type: bad, count: 1, first: 0, bytes: 1 }],
      })));

      expect(sideText()).not.toContain(JSON.stringify(bad).slice(1, -1));
      expect(known()).toMatchObject({ product_version: null, reader: null, tools: null });
      expect(known().native_id).toMatch(HASHED);
      expect(known().unknown[0]?.type).toMatch(HASHED);
      const key = Buffer.from(unwrap(readState(p)).hmac_key, 'hex');
      expect(known().native_id).toBe(storedNativeId(key, bad));
    },
  );

  it('keeps a plain id and a plain row type, and gives each long id its own hash', () => {
    unwrap(write(agentBatch(0, 1, 0, { unknown: [{ type: 'response_item/web.call', count: 1, first: 0, bytes: 1 }] })));
    expect(known().unknown[0]?.type).toBe('response_item/web.call');
    expect(storedNativeId(KEY, 'ses_0123abcd')).toBe('ses_0123abcd');
    expect(storedNativeId(KEY, 'a'.repeat(201))).toMatch(HASHED);
    expect(storedNativeId(KEY, 'a'.repeat(201))).not.toBe(storedNativeId(KEY, 'a'.repeat(202)));
  });

  it('never gives an id the form of a background task in the open pairs', () => {
    expect(isTaskKey('task:b1a2b3c4d')).toBe(true);
    expect(storedNativeId(KEY, 'task:b1a2b3c4d')).toMatch(HASHED);
    expect(isTaskKey(storedNativeId(KEY, 'task:b1a2b3c4d'))).toBe(false);
  });

  // The hash is a stored form, so it must not change. Each value is from OpenSSL: HMAC-SHA256 with the key, of the
  // label `archive-side-v1`, a newline and the value, cut to 32 hex characters.
  it('gives a fixed keyed hash for a native id and for a row type', () => {
    expect(storedNativeId(KEY, 'two words')).toBe('h:57805c8968493094d0e3cc20b8b47a55');
    expect(storedRowType(KEY, 'a new row')).toBe('h:3899e11c19267ae709bfe513d65bcd71');
  });

  it('keeps a stored hash as it is', () => {
    const hashes = Array.from({ length: 200 }, (_, i) => storedNativeId(KEY, `no plain form ${i}`));

    expect(hashes.filter(hash => storedNativeId(KEY, hash) !== hash || storedRowType(KEY, hash) !== hash)).toHaveLength(0);
  });
});

describe('a list at its limit', () => {
  const added = (batch: SideBatch, count: number, stored?: SideFile) => {
    const record = stored === undefined ? undefined : { state: 'known' as const, side: stored, raw: { ...stored } };
    return JSON.parse(unwrap(nextSideFile(record, batch, count, KEY))) as SideFile;
  };

  it('keeps the lowest entries, stays readable and shows as full', () => {
    const ranges = SIDE_LIST_MAX.imported + 1;
    const everyOther = Array.from({ length: ranges }, (_, i) => i * 2);
    const file = added(side(0, 0, { imported: everyOther }), ranges * 2);

    expect(file.imported).toHaveLength(SIDE_LIST_MAX.imported);
    expect(file.imported.at(-1)).toEqual([1_999, 1_999]);
    expect(fullSideLists(file)).toEqual(['imported']);
  });

  it('adds no prompt to a full list', () => {
    const full = added(side(0, 0, {
      prompts: Array.from({ length: SIDE_LIST_MAX.prompts }, (_, i) => [i, 1, 'typed'] as const),
    }), SIDE_LIST_MAX.prompts);

    const next = added(side(1, SIDE_LIST_MAX.prompts), 1, full);

    expect(next.prompts).toEqual(full.prompts);
    expect(fullSideLists(next)).toEqual(['prompts']);
  });

  it('keeps 100 row types and counts each of them', () => {
    const unknown = Array.from({ length: 101 }, (_, i) => ({ type: `row-${i}`, count: 1, first: i, bytes: 1 }));
    const file = added(side(0, 0, { unknown }), 0);
    const next = added(side(0, 0, { unknown }), 0, file);

    expect(next.unknown).toHaveLength(SIDE_LIST_MAX.unknown);
    expect(next.unknown[0]).toMatchObject({ type: 'row-0', count: 2 });
    expect(fullSideLists(next)).toEqual(['unknown']);
  });

  it('shows no full list for a small file', () => {
    expect(fullSideLists(added(side(1, 0), 1))).toEqual([]);
  });

  it('refuses a file over the size limit', () => {
    const file = added(side(0, 0), 0);
    const raw = { ...file, later: 'x'.repeat(SIDE_FILE_MAX_BYTES) };
    expect(nextSideFile({ state: 'known', side: file, raw }, side(0, 0), 0, KEY)).toEqual(err('INPUT_TOO_LARGE'));
  });
});

it('cuts each list at the last seq', () => {
  unwrap(write(agentBatch(0, 4, 0, {
    imported: [0, 1, 2], estimated: [3], read: 'last', replaced: [[{ index: 0 }, { index: 3 }], [{ index: 0 }, { index: 1 }]],
    undone: [{ index: 1 }, { index: 2 }],
  })));

  expect(sideFileUpTo(known(), 2)).toMatchObject({
    imported: [[1, 2]], estimated: [], replaced: [[1, 2]], undone: [[2, 2]],
    prompts: [[1, 1, 'typed'], [2, 1, 'typed']],
  });
});

describe('a stop before each write step', () => {
  const full = (from: number, to: number) => agentBatch(from, to, from, {
    imported: Array.from({ length: to - from }, (_, i) => i),
  });

  const killBefore = (step: WriteStep, batch: CaptureBatch) => {
    const file = join(p.root, 'batch.json');
    writeFileSync(file, JSON.stringify(batch), { mode: 0o600 });
    return spawnWithStdin(process.execPath, [...NODE, crashChild, 'write', step, file], { input: '', cwd: p.root });
  };

  /** The seq of each complete line of the events file. */
  function storedSeqs(): number[] {
    const file = fileOf(paths().events);
    if (!existsSync(file)) return [];
    return readFileSync(file, 'utf8').split('\n').slice(0, -1).map(line => (JSON.parse(line) as { seq: number }).seq);
  }

  it.each(WRITE_STEPS)('before the %s step leaves no event without its side entry, and a restart completes it', step => {
    unwrap(write(full(0, 2)));

    expect(killBefore(step, full(2, 5))).toMatchObject({ kind: 'failed', signal: 'SIGKILL' });

    // Each line that is in the record is named by the side file. An entry above the last line counts for nothing.
    const stored = storedSeqs();
    expect(promptSeqs(sideFileUpTo(known(), stored.length))).toEqual(stored);

    unwrap(repairAtStart(p));
    const have = storedSeqs().length;
    if (have < 5) unwrap(write(full(have, 5)));
    expect(events().map(event => event.text)).toEqual(Array.from({ length: 5 }, (_, i) => fixtureEvent(i).text));
    expect(known()).toMatchObject({ imported: [[1, 5]] });
    expect(promptSeqs(known())).toEqual(seqs(5));
  });

  it('gives a new session no event without its side file', () => {
    expect(killBefore('append', full(0, 2))).toMatchObject({ signal: 'SIGKILL' });

    expect(header()).toMatchObject({ event_count: 0 });
    expect(storedSeqs()).toEqual([]);
    expect(promptSeqs(sideFileUpTo(known(), header().event_count))).toEqual([]);
  });

  it('replaces the entries above the event count with the next write', () => {
    expect(killBefore('append', full(0, 3))).toMatchObject({ signal: 'SIGKILL' });
    expect(promptSeqs(known())).toEqual([1, 2, 3]);

    unwrap(write(agentBatch(0, 1, 0, { prompts: [] })));

    expect(known()).toMatchObject({ imported: [], prompts: [] });
  });

  it('keeps the entries of the whole lines after a torn append, and names the other rows again', () => {
    expect(killBefore('source', full(0, 3))).toMatchObject({ signal: 'SIGKILL' });
    const file = fileOf(paths().events);
    truncateSync(file, readFileSync(file).length - 10);

    unwrap(repairAtStart(p));
    unwrap(write(agentBatch(2, 3, 2)));

    expect(known()).toMatchObject({ imported: [[1, 2]] });
    expect(promptSeqs(known())).toEqual([1, 2, 3]);
  });
});

describe('delete and repair', () => {
  const tombstone = (id: SessionId) =>
    unwrap(appendFixtureTombstone(p, { n: 1, session_id: id, deleted_at: '2026-12-15T00:00:00Z', reason: 'forget' }));
  const leftover = (relPath: string): string => {
    const name = unwrap(stagingName(basename(relPath)));
    const file = join(dirname(fileOf(relPath)), name);
    writeFileSync(file, 'half', { mode: 0o600 });
    return file;
  };

  it('deletes the side file at a forget, after the offsets and before the header', () => {
    unwrap(write(agentBatch(0, 1)));
    unlinked.splice(0);

    unwrap(forgetSessions(p, [SESSION]));

    const files = [paths().events, paths().source, paths().side, paths().header].map(fileOf);
    expect(unlinked.filter(path => files.includes(path))).toEqual(files);
  });

  it('deletes the side file and its temp file of a session with a tombstone at worker start', () => {
    unwrap(write(agentBatch(0, 1)));
    const temp = leftover(paths().side);
    tombstone(SESSION);

    expect(unwrap(repairAtStart(p))).toMatchObject({ purged: 1, damaged: 0 });

    expect([existsSync(fileOf(paths().side)), existsSync(temp)]).toEqual([false, false]);
  });

  it('deletes a leftover temp file of a side file and keeps the side file', () => {
    unwrap(write(agentBatch(0, 1)));
    const temp = leftover(paths().side);
    const before = sideText();

    expect(unwrap(repairAtStart(p))).toMatchObject({ purged: 0, damaged: 0 });

    expect(existsSync(temp)).toBe(false);
    expect(sideText()).toBe(before);
  });

  it('keeps the side file of another session at a delete', () => {
    unwrap(write(agentBatch(0, 1)));
    tombstone(OTHER_SESSION);

    unwrap(repairAtStart(p));

    expect(existsSync(fileOf(paths().side))).toBe(true);
  });
});

it('leaves a store with a side file readable for the header scan, search and show', () => {
  unwrap(writeBatch(p, agentBatch(0, 2), { indexer: createIndexer() }));
  unwrap(repairAtStart(p, { indexer: createIndexer() }));

  expect(unwrap(findHeader(p, SESSION))).toMatchObject({ event_count: 2 });
  expect(unwrap(pathsForHeader(header()))).toEqual(paths());
  expect(unwrap(listSessions(p, {})).sessions.map(session => session.session_id)).toEqual([SESSION]);
  expect(unwrap(search(p, { query: 'turn' }))).toContain(`${SESSION.slice(0, 8)}#1`);
  expect(unwrap(show(p, { citation: `${SESSION.slice(0, 8)}#2` }))).toContain('turn 1');
});
