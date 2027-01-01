import { existsSync, readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { runCommand } from '../src/shell/cli.js';
import { closeStore, openStore } from '../src/shell/db.js';
import { commitPlan } from '../src/shell/store.js';
import type { ItemWrite } from '../src/shell/store.js';
import { itemId, put, ruleItem } from './fixtures/curation-store.js';
import { MAX_GRAVEYARD_ROWS } from '../src/core/rules.js';
import type { RuleItem } from '../src/core/rules.js';
import type { ItemType } from '../src/core/schema.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import { sessionId } from './fixtures/real-archive.js';
import { LIMIT, createRig, good } from './fixtures/worker-rig.js';
import type { Rig } from './fixtures/worker-rig.js';

useHomeTrap();

function write(rig: Rig, items: readonly ItemWrite[]): void {
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(commitPlan(store, { nowMs: rig.time.now, guard: { generation: 1 }, items }, LIMIT));
  } finally {
    closeStore(store);
  }
}

const list = (rig: Rig, ...flags: string[]) => runCommand(['list', ...flags], { cwd: rig.project.root });

const noSource = (slug: string, type: ItemType, line: string, over: Partial<RuleItem> = {}): ItemWrite => ({
  kind: 'put', item: ruleItem(slug, type, line, { sources: [], ...over }), evidence: [],
});

it('lists active kinds in order and explains the sources and next action', async () => {
  const rig = createRig();
  const source = sessionId(1);
  const at = '2023-12-18T15:00:00Z';
  rig.writer.capture(source, [{ kind: 'user', text: 'Use one small box.', at }]);
  const citation = { sessionId: source, seq: 1 };
  write(rig, [
    noSource('way', 'lesson', 'Use a flat tray.'),
    noSource('trap', 'pitfall', 'Keep loose clips away.'),
    { kind: 'put', item: ruleItem('decision', 'decision', 'Use the top shelf.'), evidence: [citation] },
    { kind: 'put', item: ruleItem('wish', 'wish', 'Use one small box.'), evidence: [citation] },
    noSource('waiting', 'wish', 'Use a blue box.', { state: 'candidate', activeSinceMs: null, look: 'ready', replaces: itemId('wish') }),
  ]);
  const result = await list(rig);
  expect(result).toMatchObject({ exitCode: 0, stderr: [] });
  expect(result.stdout[0]).toBe([
    'What you want', '  f456  Use one small box.', '        You said it on 18 December 2023.',
    'Decision', '  f456  Use the top shelf.', '        From 1 session, last on 18 December 2023.',
    'Trap', '  f456  Keep loose clips away.', '        From 0 sessions.',
    'Way to work', '  f456  Use a flat tray.', '        From 0 sessions.',
    'Waiting (not sent to sessions)', '  f456  What you want: Use a blue box.',
    '        From 0 sessions. Replaces f456. Waits for the second look. Send it to sessions: archive curation accept f456',
    '', 'Remove a note: archive curation retire f456     Details: archive curation show f456',
  ].join('\n'));
});

it('omits empty groups and describes each reason a note waits', async () => {
  const rig = createRig();
  write(rig, [
    put('support', 'lesson', 'Use a deep box.', { state: 'candidate', activeSinceMs: null }),
    put('event', 'lesson', 'Use a blue box.', { state: 'candidate', activeSinceMs: null, look: 'wait' }),
    put('place', 'lesson', 'Use a wide box.', { state: 'candidate', activeSinceMs: null, look: 'ready' }),
    ...Array.from({ length: 10 }, (_, i) => put(`active-${i}`, 'lesson', `Use box ${i}.`)),
  ]);
  const output = (await list(rig)).stdout[0];
  expect(output).not.toContain('Decision\n');
  expect(output).toContain('Waits for more support.');
  expect(output).toContain('Waits for a new event.');
  expect(output).toContain('Waits for a free place.');
});

it('prints one sentence for an empty store', async () => {
  expect(await list(createRig())).toEqual({ exitCode: 0, stderr: [], stdout: ['There are no curation notes.'] });
});

it('selects one part and preserves note fields and full ids in JSON', async () => {
  const rig = createRig();
  write(rig, [noSource('active', 'wish', 'Use a small box.'),
    noSource('waiting', 'lesson', 'Use a blue box.', { state: 'candidate', activeSinceMs: null, look: 'wait' }),
    noSource('removed', 'pitfall', 'Keep loose clips away.', { state: 'retired', activeSinceMs: null }),
    noSource('buried', 'lesson', 'Use a top shelf.', { state: 'candidate', activeSinceMs: null })]);
  write(rig, [{ kind: 'bury', itemId: itemId('buried'), reason: 'A free place was necessary.' }]);

  expect((await list(rig, '--waiting')).stdout[0]).toContain('Waiting (not sent to sessions)');
  expect((await list(rig, '--removed')).stdout[0]).toContain('Keep loose clips away.');
  expect(await list(rig, '--waiting', '--removed')).toMatchObject({ exitCode: 1 });
  const all = await list(rig, '--json');
  expect(JSON.parse(all.stdout[0] ?? 'null')).toEqual({
    active: [expect.objectContaining({ item: expect.objectContaining({ id: itemId('active'), look: 'none', body: 'Body active' }) })],
    waiting: [expect.objectContaining({ item: expect.objectContaining({ id: itemId('waiting'), look: 'wait' }) })],
  });
  const waiting = await list(rig, '--json', '--waiting');
  expect(JSON.parse(waiting.stdout[0] ?? 'null')).toEqual({ waiting: [expect.objectContaining({ waitsFor: 'a new event' })] });
  const removed = await list(rig, '--removed', '--json');
  expect(JSON.parse(removed.stdout[0] ?? 'null')).toEqual({ removed: expect.arrayContaining([
    expect.objectContaining({ item: expect.objectContaining({ id: itemId('removed'), state: 'retired' }) }),
    expect.objectContaining({ item: expect.objectContaining({ id: itemId('buried'), line: 'Use a top shelf.' }),
      reason: 'A free place was necessary.', removedAtMs: rig.time.now }),
  ]) });
});

it('lists the kept graves but not the note that a full graveyard drops', async () => {
  const rig = createRig();
  const slugs = Array.from({ length: MAX_GRAVEYARD_ROWS + 1 }, (_, i) => `box-${i}`);
  write(rig, slugs.map((slug, i) => noSource(slug, 'lesson', `Use tray number ${i}.`, { state: 'retired' })));
  write(rig, slugs.map(slug => ({ kind: 'bury', itemId: itemId(slug), reason: 'old' })));

  const result = await list(rig, '--removed');

  expect(result.exitCode).toBe(0);
  expect(result.stdout[0]?.includes('Use tray number 0.')).toBe(false);
  expect(result.stdout[0]?.includes(`Use tray number ${MAX_GRAVEYARD_ROWS}.`)).toBe(true);
});

it.each([
  { flags: [], state: 'active' },
  { flags: ['--waiting'], state: 'candidate' },
  { flags: ['--removed'], state: 'retired' },
])('lists $state notes from format 1 without a write', async ({ flags, state }) => {
  const rig = createRig({ format1: true });
  rig.raw(db => db.prepare(`INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
    VALUES (?, 'lesson', ?, 'A box', 'Use a small box.', 'On a shelf.', 'Save space.', ?, ?)`)
    .run(itemId('box'), state, rig.time.now, rig.time.now));
  const before = readFileSync(rig.dbPath);

  expect(await list(rig, ...flags)).toMatchObject({ exitCode: 0, stdout: [expect.stringContaining('Use a small box.')] });
  expect(readFileSync(rig.dbPath).equals(before)).toBe(true);
});

it('lists notes while curation is off without changing the store', async () => {
  const rig = createRig();
  write(rig, [noSource('box', 'lesson', 'Use a small box.')]);
  rig.raw(db => db.exec('UPDATE identity SET enabled = 0'));
  const identity = rig.snapshot().identity;

  expect(await list(rig)).toMatchObject({ exitCode: 0, stdout: [expect.stringContaining('Use a small box.')] });
  expect(rig.snapshot().identity).toEqual(identity);
});

it('reports an absent store without creating one', async () => {
  const project = createTestProject();
  expect(await runCommand(['list'], { cwd: project.root })).toEqual({
    exitCode: 0, stderr: [], stdout: ['There are no curation notes.'],
  });
  expect(existsSync(project.curationDir)).toBe(false);
});
