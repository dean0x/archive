import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { runCommand } from '../src/shell/cli.js';
import { commands } from '../src/shell/commands.js';
import { closeStore, openStore } from '../src/shell/db.js';
import { archive } from '../src/shell/ports.js';
import { commitPlan } from '../src/shell/store.js';
import type { ItemWrite } from '../src/shell/store.js';
import { itemId, put } from './fixtures/curation-store.js';
import { useHomeTrap } from './fixtures/env.js';
import { LIMIT, createRig, good } from './fixtures/worker-rig.js';
import type { Rig } from './fixtures/worker-rig.js';

useHomeTrap();

function write(rig: Rig, ...items: readonly ItemWrite[]): void {
  const store = good(openStore(rig.project.project, { deadline: LIMIT }));
  try {
    good(commitPlan(store, { nowMs: rig.time.now, guard: { generation: 1 }, items }, LIMIT));
  } finally {
    closeStore(store);
  }
}

const run = (rig: Rig, name: string, ref = 'f456') => runCommand([name, ref], { cwd: rig.project.root });

it('uses the last four characters to show, pin, unpin and retire a note', async () => {
  const rig = createRig();
  write(rig, put('box', 'lesson', 'Use a small box.'));

  expect(await run(rig, 'show')).toMatchObject({ exitCode: 0, stdout: [expect.stringContaining('Use a small box.')] });
  expect(await run(rig, 'pin')).toMatchObject({ exitCode: 0, stdout: [expect.stringContaining(`${itemId('box')}: active, pinned`)] });
  expect(await run(rig, 'unpin')).toMatchObject({ exitCode: 0, stdout: [`unpin ${itemId('box')}: active`] });
  expect(await run(rig, 'retire')).toMatchObject({ exitCode: 0, stdout: [`retire ${itemId('box')}: retired`] });
});

it('accepts and promotes a note by its code', async () => {
  const rig = createRig();
  write(rig, put('box', 'lesson', 'Use a small box.', { state: 'candidate', activeSinceMs: null }));

  expect(await run(rig, 'accept')).toMatchObject({ exitCode: 0, stdout: [`accept ${itemId('box')}: active`] });
  expect(await run(rig, 'promote')).toMatchObject({ exitCode: 0, stdout: [expect.stringContaining(`promoted ${itemId('box')}`)] });
});

it('shows and restores a buried note by its code', async () => {
  const rig = createRig();
  write(rig, put('box', 'lesson', 'Use a small box.'), { kind: 'bury', itemId: itemId('box'), reason: 'A place was needed.' });

  expect(await run(rig, 'show')).toMatchObject({ exitCode: 0, stdout: [expect.stringContaining('Use a small box.')] });
  expect(await run(rig, 'restore')).toMatchObject({ exitCode: 0, stdout: [`restore ${itemId('box')}: active`] });
});

it('prints each full id and line on a collision and leaves the note and files unchanged', async () => {
  const rig = createRig();
  write(rig, put('box', 'lesson', 'Use a small box.'), put('tray', 'lesson', 'Use a flat tray.'));
  const revision = rig.snapshot().identity.revision;
  for (const name of ['show', 'pin', 'unpin', 'retire', 'accept', 'restore', 'promote']) {
    const result = await run(rig, name);
    expect(result.exitCode).toBe(1);
    const text = result.stderr.join('\n');
    expect(text).toContain(`${itemId('box')}  Use a small box.`);
    expect(text).toContain(`${itemId('tray')}  Use a flat tray.`);
  }
  expect(rig.snapshot().identity.revision).toBe(revision);
  expect(existsSync(join(rig.project.root, '.claude', 'skills'))).toBe(false);
  expect(await run(rig, 'pin', itemId('box'))).toMatchObject({ exitCode: 0 });
});

it.each(['show', 'pin', 'unpin', 'retire', 'accept', 'restore', 'promote'])(
  'refuses %s when a live note and a buried note share a code', async name => {
    const rig = createRig();
    write(rig, put('box', 'lesson', 'Use a small box.'), put('tray', 'lesson', 'Use a flat tray.'),
      { kind: 'bury', itemId: itemId('tray'), reason: 'A place was needed.' });
    const revision = rig.snapshot().identity.revision;

    expect(await run(rig, name)).toMatchObject({ exitCode: 1, stderr: expect.arrayContaining([
      `${itemId('box')}  Use a small box.`, `${itemId('tray')}  Use a flat tray.`,
    ]) });
    expect(rig.snapshot().identity.revision).toBe(revision);
  },
);

it.each(['pin', 'unpin', 'retire', 'accept', 'promote'])('reports a buried note as not found for %s', async name => {
  const rig = createRig();
  write(rig, put('box', 'lesson', 'Use a small box.'), { kind: 'bury', itemId: itemId('box'), reason: 'A place was needed.' });

  expect(await run(rig, name)).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^NOT_FOUND:/u)] });
});

it('does not accept the wrong length or characters as a code', async () => {
  const rig = createRig();
  for (const code of ['F456', 'f45', 'f4567', 'f-56', 'f456\n']) {
    expect(await run(rig, 'show', code)).toMatchObject({ exitCode: 1, stderr: [expect.stringMatching(/^BAD_INPUT:/)] });
  }
});

it('rechecks the code after the promotion plan is prepared and before it creates a folder', async () => {
  const rig = createRig();
  write(rig, put('box', 'lesson', 'Use a small box.'));
  const scanSecrets: typeof archive.scanSecrets = text => {
    write(rig, put('tray', 'lesson', 'Use a flat tray.'));
    return archive.scanSecrets(text);
  };

  const result = await runCommand(['promote', 'f456'], { cwd: rig.project.root }, { command: {
    archive: { ...archive, scanSecrets },
  } });

  expect(result).toMatchObject({ exitCode: 1, stderr: expect.arrayContaining([`${itemId('tray')}  Use a flat tray.`]) });
  expect(existsSync(join(rig.project.root, '.claude', 'skills'))).toBe(false);
  expect(rig.snapshot().items.map(item => item.state)).toEqual(['active', 'active']);
});

it('shows all report fields in JSON, including the look, replacement and sources', async () => {
  const rig = createRig();
  write(rig, put('box', 'lesson', 'Use a small box.', { look: 'ready', replaces: itemId('earlier') }));
  const expected = good(commands.show.run(rig.project.project, { itemId: itemId('box') }));

  const result = await runCommand(['show', '--json', 'f456'], { cwd: rig.project.root });
  expect(result).toMatchObject({ exitCode: 0 });
  const json: unknown = JSON.parse(result.stdout[0] ?? 'null');
  expect(json).toEqual(expected);
  expect(json).toMatchObject({ item: { id: itemId('box'), look: 'ready', replaces: itemId('earlier'), body: 'Body box' } });
});

it('keeps note controls off the terminal and preserves the fields in JSON', async () => {
  const rig = createRig();
  write(rig, put('box', 'lesson', 'Use a small box.'), put('tray', 'lesson', 'Use a flat tray.'));
  const line = 'Use a small\u001b[31m box\u009b\u202e.';
  rig.raw(db => db.prepare('UPDATE items SET line = ?, body = ? WHERE id = ?').run(line, 'Now\tuse a box.', itemId('box')));
  const cwd = rig.project.root;

  for (const argv of [['list'], ['show', itemId('box')], ['retire', 'f456']]) {
    const result = await runCommand(argv, { cwd });
    const output = [...result.stdout, ...result.stderr].join('\n');
    expect(output).toContain('Use a small[31m box.');
    expect(output).not.toMatch(/[\u001b\u009b\u202e\t]/u);
  }
  const json = await runCommand(['show', itemId('box'), '--json'], { cwd });
  expect(json.stdout[0]).not.toMatch(/[\u001b\u009b\u202e\t]/u);
  expect(JSON.parse(json.stdout[0] ?? 'null')).toMatchObject({ item: { line, body: 'Now\tuse a box.' } });
});
