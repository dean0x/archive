import { rmSync } from 'node:fs';
import { NAMES, ok } from '@internal/contract';
import { afterEach, expect, it, vi } from 'vitest';
import * as curation from '@dean0x/curation';
import { initializedRoot } from '../../../tests/helpers/archive-project.js';
import { runDoctor } from '../src/commands/doctor.js';
import { registry } from '../src/registry.js';
import type { Registration } from '../src/registry.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** `doctor` in a project, with an archive module that gives this report. */
function doctorWith(report: Readonly<Record<string, unknown>>) {
  const cwd = initializedRoot(true);
  roots.push(cwd);
  const archive: Registration = { ...(registry[0] as Registration), doctor: () => Promise.resolve(ok(report) as never) };
  return runDoctor({ cwd, node: process.execPath, entry: undefined, registry: [archive] });
}

const LINE = 'Other agents: 3 sessions are not stored, because their folder is gone and its project is not known.';

const SECOND = 'Invented line about an entry in another agent.';

it('prints the notes of the archive report as lines after it', async () => {
  const result = await doctorWith({
    setup: 'ok', storeNote: 'Invented note about the store.', storeWriteNote: 'Invented note about a write.',
    otherAgentsNotes: [LINE, SECOND],
  });

  expect(result.stdout).toEqual([
    `${NAMES.archiveDir}: ${JSON.stringify({ setup: 'ok' }, null, 2)}`, 'Invented note about the store.',
    'Invented note about a write.', LINE, SECOND,
  ]);
});

it('prints the note about hook events as a line', async () => {
  const note = 'Invented line about hook events.';

  const result = await doctorWith({ setup: 'ok', hookNote: note });

  expect(result.stdout).toEqual([`${NAMES.archiveDir}: ${JSON.stringify({ setup: 'ok' }, null, 2)}`, note]);
});

it('prints the note about sessions that share a number as a line', async () => {
  const note = 'Invented line about two sessions with one number.';

  const result = await doctorWith({ setup: 'ok', sharedNumberNote: note });

  expect(result.stdout).toEqual([`${NAMES.archiveDir}: ${JSON.stringify({ setup: 'ok' }, null, 2)}`, note]);
});

it('prints the note about a session that waits as a line', async () => {
  const note = 'Invented line about a session that waits.';

  const result = await doctorWith({ setup: 'ok', waitingNote: note });

  expect(result.stdout).toEqual([`${NAMES.archiveDir}: ${JSON.stringify({ setup: 'ok' }, null, 2)}`, note]);
});

it('prints the Windows install note for an unavailable fixed curator', async () => {
  const cwd = initializedRoot(true);
  roots.push(cwd);
  const registered = registry.find(entry => entry.name === NAMES.curationDir);
  if (registered === undefined) throw new Error('Expected the curation registration');
  const note = 'Use the native install or npm under your home folder or Program Files.';
  const find = vi.spyOn(curation, 'missingRunnerNote').mockReturnValue(note);
  const entry: Registration = { ...registered, doctor: () => Promise.resolve(ok({ runner: { state: 'fixed' } }) as never) };
  try {
    const result = await runDoctor({ cwd, node: process.execPath, entry: undefined, registry: [entry] });
    expect(result.exitCode).toBe(0);
    expect(result.stdout.at(-1)).toBe(note);
  } finally {
    find.mockRestore();
  }
});

it('prints no line for a report with no note', async () => {
  const result = await doctorWith({ setup: 'ok' });

  expect(result.stdout).toEqual([`${NAMES.archiveDir}: ${JSON.stringify({ setup: 'ok' }, null, 2)}`]);
});
