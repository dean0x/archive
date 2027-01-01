import { renameSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { expect, it } from 'vitest';
import type { PackedBatch } from '../src/core/curator-io.js';
import { runCommand } from '../src/shell/cli.js';
import { logCuratorCall } from '../src/shell/errlog.js';
import { archive } from '../src/shell/ports.js';
import { useHomeTrap } from './fixtures/env.js';
import { sessionId } from './fixtures/real-archive.js';
import { HOUR, MINUTE, T0, createRig, good } from './fixtures/worker-rig.js';

useHomeTrap();

it('starts an extract at exactly 24,000 cut characters even if the daily counts are high', async () => {
  const rig = createRig();
  const at = new Date(T0).toISOString();
  rig.writer.capture(sessionId(1), Array.from({ length: 6 }, () => ({ kind: 'user', text: 'x'.repeat(4_000), at })));
  const prior = T0 - HOUR;
  for (let n = 0; n < 10; n += 1) {
    const stamp = prior - n * 31 * MINUTE;
    rig.raw(db => db.prepare("INSERT INTO slots (reserved_ms, token, state) VALUES (?, ?, 'used')").run(stamp, `prior-${n}`.padEnd(24, 'x')));
    good(logCuratorCall(rig.project.project, { at: new Date(stamp).toISOString(), code: 'ok', inputTokens: 16_000, outputTokens: 0 }, archive));
  }
  expect(await rig.go()).toMatchObject({ status: 'committed' });
  expect(rig.requests).toHaveLength(1);
});

it('waits for small open sessions and delivers each once within the next pace window', async () => {
  const rig = createRig();
  await rig.go();
  rig.advance(30 * MINUTE);
  const firstSeen = rig.time.now;
  const at = new Date(firstSeen).toISOString();
  const ids = Array.from({ length: 30 }, (_, index) => sessionId(index + 1));
  for (const id of ids) rig.writer.capture(id, [{ kind: 'user', text: 'Keep the example short.', at }]);
  await rig.go();
  expect(rig.requests).toHaveLength(0);
  const status = await runCommand(['status'], { cwd: rig.project.root }, { command: { now: () => rig.time.now } });
  expect(status.stdout.join('\n')).toContain('230 waiting characters');
  expect(status.stdout.join('\n')).toContain(new Date(firstSeen + 12 * HOUR).toISOString());
  rig.advance(12 * HOUR);
  await rig.go();
  rig.advance(30 * MINUTE);
  await rig.go();
  expect(rig.requests.flatMap(({ batch }) => (batch as PackedBatch).citations.map(({ sessionId: id }) => id)).toSorted()).toEqual(ids.toSorted());
});

it.each(['archive state', 'curation store'])('starts the next worker at once if preparation lacked the %s', async part => {
  const rig = createRig();
  const at = new Date(T0 - 13 * HOUR).toISOString();
  rig.writer.capture(sessionId(1), Array.from({ length: 5 }, () => ({ kind: 'user', text: 'Keep this note.', at })));
  const path = part === 'archive state' ? join(rig.project.project.storeDir, NAMES.archiveDir, NAMES.state) : rig.dbPath;
  const held = `${path}.held`;
  renameSync(path, held);
  try {
    expect((await rig.go()).status).toBe('idle');
  } finally {
    renameSync(held, path);
  }
  expect(rig.snapshot().budgets).toMatchObject({ failureCount: 0, backoffUntilMs: 0, spawnStampMs: 0 });
  expect(await rig.go()).toMatchObject({ status: 'committed' });
  expect(rig.requests).toHaveLength(1);
});
