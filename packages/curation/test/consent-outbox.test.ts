import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { closeStore, openStore } from '../src/shell/db.js';
import { commitPlan } from '../src/shell/store.js';
import { itemId } from './fixtures/curation-store.js';
import { useHomeTrap } from './fixtures/env.js';
import { sessionId } from './fixtures/real-archive.js';
import { LIMIT, createRig, good, startEnv } from './fixtures/worker-rig.js';
import type { Rig } from './fixtures/worker-rig.js';

useHomeTrap();

const countOf = (rig: Rig) => Number(rig.raw(db => db.prepare('SELECT count(*) AS n FROM outbox').get()?.n));

const saved = (rig: Rig) => rig.raw(db => db.prepare('SELECT value FROM config WHERE key = ?').get('archive_consent_id')?.value);

const consentIdA = 'a'.repeat(32);
const consentIdB = 'b'.repeat(32);

function allow(rig: Rig, id: string, state = 'on') {
  const path = join(rig.project.root, 'fixture-consent.json');
  writeFileSync(path, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(rig.project.root, NAMES.gitDir)]: { state, id, at: '2000-01-01T00:00:00.000Z' },
  } }), { mode: 0o600 });
  return { env: () => ({ ...startEnv(rig.project), ARCHIVE_CONSENT_FILE: path }) };
}

function pendingNote(rig: Rig): void {
  rig.raw(db => db.prepare(`INSERT INTO outbox (kind, item_id, session_id, note, created_ms)
    VALUES ('item_applied', ?, ?, 'old note', 1)`).run(itemId('fixture'), sessionId(999)));
}

describe('managed worker writes', () => {
  it('does not reserve a slot or advance the spawn window after consent changes before the claim', async () => {
    const rig = createRig();
    const env = allow(rig, consentIdA);
    const before = rig.snapshot().budgets.spawnStampMs;
    const result = await rig.run({ ...env, newToken: () => {
      allow(rig, consentIdB);
      return 't'.repeat(24);
    } });
    expect(result).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
    expect(rig.snapshot().budgets.spawnStampMs).toBe(before);
    expect(rig.raw(db => db.prepare('SELECT state FROM slots').all())).toEqual([]);
    expect(rig.requests).toHaveLength(0);
  });

  it('discards the model reply and does not log a new error after consent ends', async () => {
    const rig = createRig();
    rig.seed(2, 3);
    rig.script(() => {
      allow(rig, consentIdA, 'off');
      return { result: Promise.resolve(ok([])), stop: async () => ok(undefined) };
    });
    expect(await rig.go(allow(rig, consentIdA))).toMatchObject({ status: 'stale' });
    expect(rig.requests).toHaveLength(1);
    expect(rig.errorCodes()).toEqual([]);
  });
});

describe('managed feedback', () => {
  it('discards pending work of an earlier yes without sending it', async () => {
    const calls: string[] = [];
    const rig = createRig({ archive: { appendFeedback: async (_p, input) => {
      calls.push(input.note);
      return ok({ id: 'fb-1' });
    } } });
    await rig.go(allow(rig, consentIdA));
    pendingNote(rig);
    await rig.go(allow(rig, consentIdA, 'off'));
    expect(countOf(rig)).toBe(1);
    await rig.go(allow(rig, consentIdB));
    expect(calls).toEqual([]);
    expect(countOf(rig)).toBe(0);
  });

  it('keeps the old rows when the new id cannot be saved', async () => {
    const rig = createRig();
    await rig.go(allow(rig, consentIdA));
    pendingNote(rig);
    rig.raw(db => db.exec(`CREATE TRIGGER fail_consent BEFORE UPDATE ON config
      WHEN OLD.key = 'archive_consent_id' BEGIN SELECT RAISE(ABORT, 'test failure'); END`));
    const refused = await rig.run(allow(rig, consentIdB));
    expect(refused.ok).toBe(false);
    expect(countOf(rig)).toBe(1);
    expect(saved(rig)).toBe(consentIdA);
  });

  it('lets two worker starts agree on one new id', async () => {
    const rig = createRig();
    await rig.go(allow(rig, consentIdA));
    pendingNote(rig);
    const env = allow(rig, consentIdB);
    const results = await Promise.all([rig.run(env), rig.run(env)]);
    expect(results.every(result => result.ok)).toBe(true);
    expect(countOf(rig)).toBe(0);
    expect(saved(rig)).toBe(consentIdB);
  });

  it('rejects a late commit under the old id after the outbox reset', async () => {
    const rig = createRig();
    await rig.go(allow(rig, consentIdA));
    pendingNote(rig);
    await rig.go(allow(rig, consentIdB));
    const store = good(openStore(rig.project.project, { deadline: LIMIT }));
    try {
      const commit = commitPlan(store, { nowMs: rig.time.now,
        guard: { generation: 1, consentId: consentIdA, isCurrent: () => true },
        signals: [{ kind: 'applied', itemId: itemId('fixture'), sessionId: sessionId(999),
          citation: null, note: 'late note' }],
      }, LIMIT);
      expect(commit).toMatchObject({ ok: false, error: { code: 'CURATION_STALE' } });
      expect(countOf(rig)).toBe(0);
    } finally {
      closeStore(store);
    }
  });

  it('does not drop rows or change the id in a stand-alone run', async () => {
    const rig = createRig({ archive: { appendFeedback: async () => err('LOCK_BUSY') } });
    await rig.go(allow(rig, consentIdA));
    pendingNote(rig);
    await rig.go();
    expect(countOf(rig)).toBe(1);
    expect(saved(rig)).toBe(consentIdA);
  });

});
