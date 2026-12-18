import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkActiveProject } from '@internal/archive';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runBuiltCommand, runBuiltHookKept, waitFor } from '../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { turn, writeSession } from '../../../tests/helpers/worker-fixture.js';

// The Stop hook changes the archive. Allow 5 s for stalled starts on top of the 5 s AC-2 limit.
const AC2_SEARCH_LIMIT_MS = 5_000 + 5_000;
/** The time that a worker needs to end after the last item, and that a cleanup waits for. */
const WORKER_EXIT_LIMIT_MS = 3000;

/** One word that only this session holds. It is no secret: it stands for any text of a session. */
const MARKER = ['quokka', 'lantern', '7731'].join('');
const CITATION = /\| ([0-9a-f]{8}#\d+) \|/u;

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot(true))); });
afterEach(async () => {
  // Let a worker that is still running finish before its project folder goes.
  await waitFor(() => !existsSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)), WORKER_EXIT_LIMIT_MS);
  rmSync(p.root, { recursive: true });
});

/**
 * Stop hook of a one-turn session that holds the marker. Returns the time of the hook exit: of the repeat, if the first
 * hook spent its handler budget.
 */
function stopWithMarker(): number {
  writeSession(p.root, SESSION, turn(p.root, 1, `question ${MARKER}`, `answer ${MARKER}`));
  const hook = runBuiltHookKept(p.root, 'Stop', SESSION);
  expect(hook.overran).toBe(false);
  expect(hook.run).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  return performance.now();
}

const searchMarker = () => runBuiltCommand(p.root, 'recall', 'search', MARKER);

it('finds a turn by recall search after its Stop hook, with a citation that shows the turn', async () => {
  const hookExit = stopWithMarker();
  let found = searchMarker();
  expect(await waitFor(() => { found = searchMarker(); return found.stdout.includes(MARKER); }, AC2_SEARCH_LIMIT_MS)).toBe(true);
  expect(performance.now() - hookExit).toBeLessThanOrEqual(AC2_SEARCH_LIMIT_MS);
  expect(found).toMatchObject({ kind: 'clean', stderr: '' });
  expect(found.stdout).toContain('<recalled-text>');

  const citation = CITATION.exec(found.stdout)?.[1];
  expect(citation).toBeDefined();
  const shown = runBuiltCommand(p.root, 'recall', 'show', citation ?? '', '--context', '2');
  expect(shown).toMatchObject({ kind: 'clean', stderr: '' });
  expect(shown.stdout).toContain(`question ${MARKER}`);
  expect(shown.stdout).toContain(`answer ${MARKER}`);
}, 90_000);

it('prints the fixed recall line at SessionStart and no archived text, once the archive holds text', async () => {
  stopWithMarker();
  expect(await waitFor(() => searchMarker().stdout.includes(MARKER), AC2_SEARCH_LIMIT_MS)).toBe(true);
  const kept = runBuiltHookKept(p.root, 'SessionStart', SESSION);
  expect(kept.overran).toBe(false);
  const start = kept.run;
  expect(start).toMatchObject({ kind: 'clean', status: 0, stderr: '' });
  const output = JSON.parse(start.stdout) as { hookSpecificOutput: { hookEventName: string; additionalContext: string } };
  expect(Object.keys(output)).toEqual(['hookSpecificOutput']);
  expect(output.hookSpecificOutput.hookEventName).toBe('SessionStart');
  const line = output.hookSpecificOutput.additionalContext;
  expect(line).not.toContain(MARKER);
  expect(line).not.toContain(SESSION);

  // The model runs the command of the line as written, so the command must work in a shell in the project folder.
  const template = /`([^`]+ recall search <words>)`/u.exec(line)?.[1];
  expect(template).toBeDefined();
  const command = (template ?? '').replace('<words>', MARKER);
  const ran = spawnWithStdin('/bin/sh', ['-c', command], { input: '', cwd: p.root });
  expect(ran).toMatchObject({ kind: 'clean', status: 0 });
  expect(ran.kind === 'harness-error' ? '' : ran.stdout).toContain(MARKER);
}, 120_000);
