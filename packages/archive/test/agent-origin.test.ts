import { chmodSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { SIDE_FILE_MAX_BYTES, SIDE_LIST_MAX, err } from '@internal/contract';
import type { ProjectRef, SessionId, SideFile } from '@internal/contract';
import { preProcessFile } from 'typescript';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentSession, said } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  appendFixtureTombstone, fixtureState, sessionFixture, writeFixtureHeader, writeFixtureState,
} from '../../../tests/helpers/record-fixture.js';
import { sessionOrigins } from '../src/agents/origin.js';
import type { SessionOrigin } from '../src/agents/origin.js';
import { AGENT_TABLE } from '../src/agents/table.js';
import { storePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

const EVENTS = 100_000;
const PUBLISHED = 100_000;
const NO_LISTS = { imported: [], undone: [], estimated: [], replaced: [] };
const CLAUDE: SessionOrigin = { agent: 'claude-code', class: 1, notes: 'yes', prompts: null, ...NO_LISTS };
const NOT_KNOWN: SessionOrigin = { agent: null, class: 3, notes: 'skip', prompts: [], ...NO_LISTS };

let p: ProjectRef;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  unwrap(repairAtStart(p));
  unwrap(writeFixtureState(p, fixtureState({ published: PUBLISHED })));
});
afterEach(() => rmSync(p.root, { recursive: true }));

const tail = (n: number): string => String(n).padStart(12, '0');
const claudeId = (n: number) => `f7347f14-76b7-40cb-91da-${tail(n)}` as SessionId;
const otherId = (n: number) => `f7347f14-76b7-80cb-91da-${tail(n)}` as SessionId;

const sideFile = (over: Readonly<Record<string, unknown>> = {}): SideFile => ({
  v: 1, agent: 'codex', way: 'reader', native_id: 'native-1', product_version: null, reader: '1', tools: null,
  copy_of: null, parent: null, imported: [], prompts: [], estimated: [], replaced: [], undone: [], unknown: [],
  dropped: { pictures: 0, encoded: 0, reasoning: 0, results_without_call: 0 }, notes: 'yes', ...over,
});

/** Write one published header, and give the path of its side file. */
function place(id: SessionId, captureSeq: number, events = EVENTS): string {
  const header = sessionFixture(p, id, captureSeq, events);
  unwrap(writeFixtureHeader(p, header));
  return storePath(p, unwrap(pathsForHeader(header as never)).side);
}

function placeSide(n: number, content: string | object, events = EVENTS): SessionId {
  const path = place(otherId(n), n, events);
  writeFileSync(path, typeof content === 'string' ? content : JSON.stringify(content), { mode: 0o600 });
  return otherId(n);
}

function originOf(id: SessionId): SessionOrigin | undefined {
  return unwrap(sessionOrigins(p, [id])).get(id);
}

describe('the class of a session', () => {
  it('is 1 for Claude Code, with no list of prompts, and reads no side file', () => {
    writeFileSync(place(claudeId(1), 1), 'not a side file', { mode: 0o600 });

    expect(originOf(claudeId(1))).toEqual(CLAUDE);
  });

  it.each(AGENT_TABLE.filter(row => row.key !== 'claude-code'))('is the class of the row of $key for its reader', row => {
    const id = placeSide(1, sideFile({ agent: row.key }));

    expect(originOf(id)).toMatchObject({ agent: row.key, class: row.class, notes: 'yes', prompts: [] });
  });

  it.each([
    ['an agent that the table does not know', 'a-later-agent', 'reader'],
    ['the key of Claude Code under an id of another agent', 'claude-code', 'reader'],
    ['an add with the name of a reader', 'codex', 'add'],
    ['an add with an own name', 'my-agent', 'add'],
  ])('is 3 for %s', (_name, agent, way) => {
    const id = placeSide(1, sideFile({ agent, way }));

    expect(originOf(id)).toMatchObject({ agent, class: 3, notes: 'yes' });
  });

  it('is 3 for an add of a typed prompt, which has the mark claimed', async () => {
    const { sessionId } = await agentSession(p, {
      agent: 'my-agent', way: 'add', nativeId: 'run-1', rows: [said('move the deploy script', { mark: 'typed' })],
    });

    expect(originOf(sessionId)).toMatchObject({ agent: 'my-agent', class: 3, prompts: [[1, 1, 'claimed']] });
  });

  const fullList: Readonly<Record<keyof typeof SIDE_LIST_MAX, (at: number) => unknown>> = {
    imported: at => [at + 1, at + 1],
    prompts: at => [at + 1, 1, 'typed'],
    estimated: at => [at + 1, at + 1],
    replaced: at => [at + 1, at + 2],
    undone: at => [at + 1, at + 1],
    unknown: at => ({ type: `row-${at}`, count: 1, first: at, bytes: 1 }),
  };

  it.each(Object.keys(SIDE_LIST_MAX) as (keyof typeof SIDE_LIST_MAX)[])(
    'is 3 with a full %s list, and the other fields stay', name => {
      const full = Array.from({ length: SIDE_LIST_MAX[name] }, (_, at) => fullList[name](at));
      const id = placeSide(1, sideFile({ [name]: full, notes: 'yes' }));
      const short = placeSide(2, sideFile({ [name]: full.slice(1) }));

      expect(originOf(id)).toMatchObject({ agent: 'codex', class: 3, notes: 'yes' });
      expect(originOf(short)).toMatchObject({ class: 2 });
      if (name !== 'unknown') expect(originOf(id)?.[name]).toHaveLength(SIDE_LIST_MAX[name]);
    });

  it('tests a full list before the cut at the event count', () => {
    const above = Array.from({ length: SIDE_LIST_MAX.imported }, (_, at) => [at + 10, at + 10]);
    const id = placeSide(1, sideFile({ imported: above }), 2);

    expect(originOf(id)).toMatchObject({ class: 3, imported: [] });
  });
});

describe('the facts of a side file', () => {
  it('gives its prompts, ranges, pairs and choice', () => {
    const id = placeSide(1, sideFile({
      prompts: [[1, 1, 'typed'], [3, 2, 'no']], imported: [[1, 2]], undone: [[5, 6]], estimated: [[7, 7]],
      replaced: [[2, 3]], notes: 'skip', a_new_field: { kept: true },
    }));

    expect(originOf(id)).toEqual({
      agent: 'codex', class: 2, notes: 'skip', prompts: [[1, 1, 'typed'], [3, 2, 'no']], imported: [[1, 2]],
      undone: [[5, 6]], estimated: [[7, 7]], replaced: [[2, 3]],
    });
  });

  it('cuts each list at the event count of the header', () => {
    const id = placeSide(1, sideFile({
      prompts: [[1, 1, 'typed'], [9, 1, 'typed']], imported: [[1, 9]], undone: [[5, 9]], estimated: [[6, 6]],
      replaced: [[2, 3], [3, 8]],
    }), 4);

    expect(originOf(id)).toMatchObject({
      prompts: [[1, 1, 'typed']], imported: [[1, 4]], undone: [], estimated: [], replaced: [[2, 3]],
    });
  });

  it.each([
    ['lost', (_path: string) => undefined],
    ['damaged', (path: string) => writeFileSync(path, '{"v":1', { mode: 0o600 })],
    ['of a later version', (path: string) => writeFileSync(path, JSON.stringify(sideFile({ v: 2 })), { mode: 0o600 })],
    ['too large', (path: string) => writeFileSync(path, ' '.repeat(SIDE_FILE_MAX_BYTES + 1), { mode: 0o600 })],
    ['open to other users', (path: string) => {
      writeFileSync(path, JSON.stringify(sideFile()), { mode: 0o600 });
      chmodSync(path, 0o644);
    }],
    ['a link', (path: string) => {
      const target = join(p.root, 'side-target.json');
      writeFileSync(target, JSON.stringify(sideFile()), { mode: 0o600 });
      symlinkSync(target, path);
    }],
  ])('that is %s gives an agent that is not known, and no notes', (_name, damage) => {
    damage(place(otherId(1), 1));

    expect(originOf(otherId(1))).toEqual(NOT_KNOWN);
  });
});

describe('the list of sessions', () => {
  it('has no session with no published header or with a tombstone', () => {
    const kept = placeSide(1, sideFile());
    const deleted = placeSide(2, sideFile());
    const initial = claudeId(3);
    place(initial, 0, 0);
    const later = claudeId(4);
    place(later, PUBLISHED + 1);
    unwrap(appendFixtureTombstone(p, { n: 1, session_id: deleted, deleted_at: '2026-12-14T00:00:00Z', reason: 'forget' }));

    const origins = unwrap(sessionOrigins(p, [kept, deleted, initial, later, claudeId(5)]));

    expect([...origins.keys()]).toEqual([kept]);
  });

  it('may be empty and may repeat an id', () => {
    const id = placeSide(1, sideFile());

    expect(unwrap(sessionOrigins(p, [])).size).toBe(0);
    expect(unwrap(sessionOrigins(p, [id, id])).size).toBe(1);
  });

  it('has 1,000 ids at the most, each of them a session id', () => {
    const gone = Proxy.revocable([], {});
    gone.revoke();
    const bad = [claudeId(1), undefined, ['../outside'], [claudeId(1), 7], gone.proxy];

    expect(sessionOrigins(p, Array.from({ length: 1_001 }, () => claudeId(1)))).toEqual(err('LIMIT_TOO_LARGE'));
    expect(bad.map(input => sessionOrigins(p, input))).toEqual(bad.map(() => err('BAD_INPUT')));
  });

  it('gives each of 1,000 sessions of another agent its origin', () => {
    const ids = Array.from({ length: 1_000 }, (_, at) => placeSide(at + 1, sideFile({ native_id: `native-${at}` }), 1));

    const origins = unwrap(sessionOrigins(p, ids));

    expect(origins.size).toBe(1_000);
    expect([...origins.values()].filter(origin => origin.class === 2)).toHaveLength(1_000);
  });

  it('checks the project again', () => {
    expect(sessionOrigins({ ...p }, [claudeId(1)])).toEqual(err('NOT_ACTIVE'));
    expect(sessionOrigins({ ...p }, [])).toEqual(err('NOT_ACTIVE'));
  });
});

// The modules that `origin.ts` loads by a static import, itself included.
function loadedBy(entry: string): readonly string[] {
  const seen = new Set([entry]);
  // The set grows while it is walked, and each file enters it once.
  for (const file of seen) {
    for (const { fileName } of preProcessFile(readFileSync(file, 'utf8'), true, true).importedFiles) {
      if (fileName.startsWith('.')) seen.add(resolve(dirname(file), fileName.replace(/\.js$/u, '.ts')));
    }
  }
  return [...seen];
}

it('loads no redaction rules, no lock and no SQLite', () => {
  const source = fileURLToPath(new URL('../src/', import.meta.url));
  const loaded = loadedBy(join(source, 'agents/origin.ts')).map(file => file.slice(source.length));

  expect(loaded).toContain('store/side-file.ts');
  expect(loaded.filter(file => /^(?:redact\/|index\/|recall\/|lock\.ts|sqlite\.ts)/u.test(file))).toEqual([]);
});
