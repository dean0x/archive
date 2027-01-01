import { expect, it } from 'vitest';
import { runCommand } from '../src/shell/cli.js';
import { closeStore, openStore } from '../src/shell/db.js';
import { commitPlan } from '../src/shell/store.js';
import type { ItemWrite } from '../src/shell/store.js';
import { itemId, put, ruleItem } from './fixtures/curation-store.js';
import type { RuleItem } from '../src/core/rules.js';
import type { ItemType } from '../src/core/schema.js';
import { useHomeTrap } from './fixtures/env.js';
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
