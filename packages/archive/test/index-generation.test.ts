import { existsSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import {
  OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent, fixtureSource,
} from '../../../tests/helpers/capture-batch.js';
import { appendFixtureTombstone } from '../../../tests/helpers/record-fixture.js';
import { Deadline } from '../src/deadline.js';
import { archivePath } from '../src/guards.js';
import { openReader } from '../src/index/db.js';
import {
  publishStaged, replaceIndex, sampleGenerations, withMaintenance,
} from '../src/index/generation.js';
import type { GenerationStep } from '../src/index/generation.js';
import { buildStagingIndex } from '../src/index/rebuild.js';
import { createIndexer } from '../src/index/writer.js';
import { withLock, withMaintLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { cleanStaging, repairAtStart } from '../src/store/repair.js';
import { raiseRecordGeneration, readState, writeState } from '../src/store/state.js';
import { writeBatch } from '../src/store/writer.js';
import type { CaptureBatch } from '../src/store/writer.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const indexer = createIndexer();
const archiveDir = () => join(p.root, archivePath(''));
const named = (generation: number) => join(archiveDir(), `${NAMES.indexPrefix}${generation}${NAMES.databaseSuffix}`);
const state = () => unwrap(readState(p));
const listing = () => readdirSync(archiveDir()).filter(name => name.startsWith(NAMES.indexPrefix)).sort();

function capture(id: typeof SESSION, texts: readonly string[], from = 0): void {
  const base = fixtureBatch(id, from, from + texts.length);
  const batch: CaptureBatch = {
    ...base, events: texts.map((text, i) => fixtureEvent(from + i, text)), source: fixtureSource(from + texts.length),
  };
  unwrap(writeBatch(p, batch, { indexer }));
}

const hitsIn = (file: string, word: string) => {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?').get(word) as { n: number }).n;
  } finally {
    db.close();
  }
};

const tombstone = (n: number, session: typeof SESSION, reason: 'forget' | 'retention') => unwrap(appendFixtureTombstone(p, {
  n, session_id: session, deleted_at: '2026-12-14T00:00:00Z', reason,
}));

describe('replacing the index', () => {
  it('publishes in one fixed order: the file under its new name, then index_gen, then the unlink of the old file', () => {
    capture(SESSION, ['alpha one', 'alpha two']);
    expect(state().index_gen).toBe(0);
    const seen: { step: GenerationStep; gen: number; old: boolean; next: boolean; staging: boolean }[] = [];

    const done = unwrap(replaceIndex(p, {
      onStep: step => seen.push({
        step, gen: state().index_gen, old: existsSync(named(0)), next: existsSync(named(1)),
        staging: listing().some(name => name.endsWith(NAMES.stagingSuffix)),
      }),
    }));

    expect(done).toEqual({ generation: 1 });
    expect(seen).toEqual([
      { step: 'sampled', gen: 0, old: true, next: false, staging: false },
      { step: 'built', gen: 0, old: true, next: false, staging: true },
      { step: 'rename', gen: 0, old: true, next: false, staging: true },
      { step: 'state', gen: 0, old: true, next: true, staging: false },
      { step: 'unlink', gen: 1, old: true, next: true, staging: false },
    ]);
    expect(listing()).toEqual(['index-1.db']);
    expect(hitsIn(named(1), 'alpha')).toBe(2);
  });

  it('keeps the published cursor and the record generation', () => {
    capture(SESSION, ['one']);
    const before = state();
    unwrap(replaceIndex(p));
    expect(state()).toEqual({ ...before, index_gen: before.index_gen + 1 });
  });

  it('leaves no word of a forgotten session in any index generation', () => {
    capture(SESSION, ['secret-zeta word', 'common text']);
    capture(OTHER_SESSION, ['secret-eta word', 'common text']);
    tombstone(1, SESSION, 'forget');
    expect(readFileSync(named(0)).includes('zeta word')).toBe(true);

    unwrap(replaceIndex(p));

    expect(listing()).toEqual(['index-1.db']);
    const bytes = readFileSync(named(1));
    expect(bytes.includes('zeta word')).toBe(false);
    expect(bytes.includes('eta word')).toBe(true);
    expect(hitsIn(named(1), 'common')).toBe(1);
  });

  it('removes staging files, other generations and their journals at the end of the run, and keeps the current index', () => {
    capture(SESSION, ['theta']);
    for (const name of ['index-7.db', 'index-7.db-journal', `index-9.123.beef${NAMES.stagingSuffix}`]) {
      writeFileSync(join(archiveDir(), name), '', { mode: 0o600 });
    }

    unwrap(replaceIndex(p));

    expect(listing()).toEqual(['index-1.db']);
  });

  it('gives LOCK_BUSY and builds nothing while maintenance holds maint.db', () => {
    capture(SESSION, ['iota']);
    const result = withMaintLock(p, () => ok(replaceIndex(p)));
    expect(result).toEqual(ok(err('LOCK_BUSY')));
    expect(listing()).toEqual(['index-0.db']);
  });

  it('prepares again when the record changes after the sample, and publishes the second build', () => {
    capture(SESSION, ['kappa']);
    let changed = false;
    const done = unwrap(replaceIndex(p, {
      onStep: step => {
        if (step !== 'built' || changed) return;
        changed = true;
        unwrap(withLock(p, 0, 2_000, () => raiseRecordGeneration(p)));
      },
    }));
    expect(done).toEqual({ generation: 1 });
    expect(listing()).toEqual(['index-1.db']);
  });

  it('gives LOCK_BUSY after three builds that the record outran, and leaves the old index and no staging file', () => {
    capture(SESSION, ['lambda']);
    let builds = 0;
    const result = replaceIndex(p, {
      onStep: step => {
        if (step !== 'built') return;
        builds += 1;
        unwrap(withLock(p, 0, 2_000, () => raiseRecordGeneration(p)));
      },
    });
    expect(result).toEqual(err('LOCK_BUSY'));
    expect(builds).toBe(3);
    expect(state().index_gen).toBe(0);
    expect(listing()).toEqual(['index-0.db']);
  });

  it('refuses a generation file that fails a guard, replaces nothing and keeps the old index', () => {
    capture(SESSION, ['mu']);
    symlinkSync(join(p.root, NAMES.dataDir, NAMES.project), named(1));
    expect(replaceIndex(p)).toEqual(err('UNTRUSTED_FILE'));
    expect(state().index_gen).toBe(0);
    expect(existsSync(named(0))).toBe(true);
    expect(readFileSync(join(p.root, NAMES.dataDir, NAMES.project), 'utf8')).toContain('project_id');
  });
});

describe('a crash while publishing', () => {
  function stageAndSample() {
    capture(SESSION, ['nu one', 'nu two']);
    const sample = unwrap(sampleGenerations(p));
    const staged = unwrap(withMaintenance(p, hold => buildStagingIndex(p, hold, { generation: sample.index_gen + 1 })));
    return { sample, staged };
  }
  const crashAt = (target: GenerationStep) => (step: GenerationStep) => {
    if (step === target) throw new Error('fixture crash');
  };

  it('before the rename leaves the old index current and a staging file that the next cleanup removes', () => {
    const { sample, staged } = stageAndSample();
    expect(publishStaged(p, staged, sample, { onStep: crashAt('rename') })).toEqual(err('INTERNAL'));
    expect(state().index_gen).toBe(0);
    expect(listing().some(name => name.endsWith(NAMES.stagingSuffix))).toBe(true);
    expect(unwrap(cleanStaging(p))).toMatchObject({ removed: 1 });
    expect(listing()).toEqual(['index-0.db']);
  });

  it('between the rename and the state write leaves the old index current and an unused new file that the cleanup removes', () => {
    const { sample, staged } = stageAndSample();
    expect(publishStaged(p, staged, sample, { onStep: crashAt('state') })).toEqual(err('INTERNAL'));
    expect(state().index_gen).toBe(0);
    expect(listing()).toEqual(['index-0.db', 'index-1.db']);
    expect(hitsIn(named(0), 'nu')).toBe(2);
    expect(unwrap(cleanStaging(p))).toMatchObject({ removed: 1 });
    expect(listing()).toEqual(['index-0.db']);
  });

  it('between the state write and the unlink leaves the new index current and an old file that the cleanup removes', () => {
    const { sample, staged } = stageAndSample();
    expect(publishStaged(p, staged, sample, { onStep: crashAt('unlink') })).toEqual(err('INTERNAL'));
    expect(state().index_gen).toBe(1);
    expect(listing()).toEqual(['index-0.db', 'index-1.db']);
    expect(unwrap(cleanStaging(p))).toMatchObject({ removed: 1 });
    expect(listing()).toEqual(['index-1.db']);
    expect(hitsIn(named(1), 'nu')).toBe(2);
  });

  it('refuses to publish a build when the record generation changed since the sample', () => {
    const { sample, staged } = stageAndSample();
    unwrap(withLock(p, 0, 2_000, () => raiseRecordGeneration(p)));
    expect(publishStaged(p, staged, sample)).toEqual(err('CONCURRENT_CHANGE'));
    expect(state().index_gen).toBe(0);
  });

  it('refuses to publish when index_gen moved since the sample', () => {
    const { sample, staged } = stageAndSample();
    unwrap(withLock(p, 0, 2_000, () => writeState(p, { ...state(), index_gen: 5 })));
    expect(publishStaged(p, staged, sample)).toEqual(err('CONCURRENT_CHANGE'));
    expect(state().index_gen).toBe(5);
  });
});

describe('reading the current index', () => {
  it('opens the file that index_gen names, read only, for one request', () => {
    capture(SESSION, ['xi one']);
    const reader = unwrap(openReader(p));
    try {
      expect(reader.generation).toBe(0);
      const found = unwrap(unwrap(reader.db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?')).get('xi'));
      expect(found).toEqual({ n: 1 });
      expect(reader.db.exec("INSERT INTO meta (key, value) VALUES ('x', 'y')").ok).toBe(false);
    } finally {
      unwrap(reader.close());
    }
    expect(listing()).toEqual(['index-0.db']);
  });

  it('gives NOT_FOUND when no index exists yet', () => {
    expect(openReader(p)).toEqual(err('NOT_FOUND'));
    unwrap(repairAtStart(p));
    expect(openReader(p)).toEqual(err('NOT_FOUND'));
  });

  it('reads index_gen once more and opens the new file when a publish removed the old one', () => {
    capture(SESSION, ['omicron']);
    const reader = unwrap(openReader(p, {
      beforeOpen: attempt => { if (attempt === 0) unwrap(replaceIndex(p)); },
    }));
    expect(reader.generation).toBe(1);
    unwrap(reader.close());
  });

  it('tries only twice and then reports that the index is absent', () => {
    capture(SESSION, ['pi']);
    let attempts = 0;
    const result = openReader(p, {
      beforeOpen: () => {
        attempts += 1;
        rmSync(named(0), { force: true });
      },
    });
    expect(result).toEqual(err('NOT_FOUND'));
    expect(attempts).toBe(2);
  });

  it('gives UNTRUSTED_FILE for an index that fails a guard and opens nothing', () => {
    capture(SESSION, ['rho']);
    rmSync(named(0));
    symlinkSync(join(p.root, NAMES.dataDir, NAMES.project), named(0));
    expect(openReader(p)).toEqual(err('UNTRUSTED_FILE'));
  });

  it('gives LOCK_BUSY when a writer commit holds the file longer than the wait', () => {
    capture(SESSION, ['sigma']);
    const writer = new DatabaseSync(named(0));
    writer.exec('BEGIN EXCLUSIVE');
    try {
      expect(openReader(p, { waitMs: 20 })).toEqual(err('LOCK_BUSY'));
    } finally {
      writer.exec('ROLLBACK');
      writer.close();
    }
    unwrap(unwrap(openReader(p)).close());
  });

  it('gives LOCK_BUSY for a hot journal that a killed writer left, and the next writer open rolls it back', () => {
    capture(SESSION, ['upsilon one']);
    const original = readFileSync(named(0));
    // A spilled transaction changes the file in place and leaves the journal that undoes it.
    const writer = new DatabaseSync(named(0));
    writer.exec('PRAGMA cache_size = 2');
    writer.exec('BEGIN');
    const insert = writer.prepare("INSERT INTO events (session_id, seq, ts, kind, agent, source_uid, text) VALUES ('s', ?, 't', 'user', 'main', 'u', ?)");
    for (let seq = 100; seq < 3_000; seq += 1) insert.run(seq, 'filler '.repeat(40));
    const hot = { file: readFileSync(named(0)), journal: readFileSync(`${named(0)}${NAMES.journalSuffix}`) };
    writer.exec('ROLLBACK');
    writer.close();
    writeFileSync(named(0), hot.file, { mode: 0o600 });
    writeFileSync(`${named(0)}${NAMES.journalSuffix}`, hot.journal, { mode: 0o600 });

    expect(openReader(p)).toEqual(err('LOCK_BUSY'));
    expect(existsSync(`${named(0)}${NAMES.journalSuffix}`)).toBe(true);
    expect(unwrap(indexer.indexSessions(p, [unwrap(findHeader(p, SESSION))], unwrap(Deadline.start(2_000))))).toEqual({ complete: true });

    expect(existsSync(`${named(0)}${NAMES.journalSuffix}`)).toBe(false);
    expect(readFileSync(named(0)).length).toBe(original.length);
    const reader = unwrap(openReader(p));
    expect(unwrap(unwrap(reader.db.prepare('SELECT count(*) AS n FROM events')).get())).toEqual({ n: 1 });
    unwrap(reader.close());
  });

  it('gives IO_ERROR for an index of another schema version', () => {
    capture(SESSION, ['tau']);
    const db = new DatabaseSync(named(0));
    db.exec("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
    db.close();
    expect(openReader(p)).toEqual(err('IO_ERROR'));
  });
});

describe('recovery at the start of a worker', () => {
  it('asks repair for a rebuild when a forgotten session still has rows, and the rebuild removes them', () => {
    capture(SESSION, ['upsilon word']);
    capture(OTHER_SESSION, ['phi word']);
    tombstone(1, SESSION, 'forget');

    expect(unwrap(repairAtStart(p, { indexer }))).toMatchObject({ rebuild: true, indexError: null });
    expect(hitsIn(named(0), 'upsilon')).toBe(1);

    unwrap(replaceIndex(p));

    expect(readFileSync(named(1)).includes('upsilon')).toBe(false);
    expect(unwrap(repairAtStart(p, { indexer }))).toMatchObject({ rebuild: false, complete: true });
  });

  it('asks for a rebuild when the index has another schema version', () => {
    capture(SESSION, ['chi']);
    const db = new DatabaseSync(named(0));
    db.exec("UPDATE meta SET value = '0' WHERE key = 'schema_version'");
    db.close();
    expect(unwrap(repairAtStart(p, { indexer }))).toMatchObject({ rebuild: true });
    unwrap(replaceIndex(p));
    expect(hitsIn(named(1), 'chi')).toBe(1);
  });

  it('makes a new index from the record when the file of the current generation is gone', () => {
    capture(SESSION, ['psi word']);
    rmSync(named(0));
    expect(unwrap(repairAtStart(p, { indexer }))).toMatchObject({ rebuild: false, indexError: null });
    expect(hitsIn(named(0), 'psi')).toBe(1);
  });
});
