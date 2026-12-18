import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { checkActiveProject } from '@internal/archive';
import { ERROR_MESSAGES, NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { runBuiltCommand, runBuiltHookKept, waitFor } from '../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { turn, writeSession } from '../../../tests/helpers/worker-fixture.js';

/** AC-2: a turn is a hit of recall search within 5 s of its Stop hook. */
const AC2_SEARCH_LIMIT_MS = 5_000;
const START_WAIT_MS = 10_000;
/** The time that a worker needs to end after the last item, and that a cleanup waits for. */
const WORKER_EXIT_LIMIT_MS = 3_000;

/** One word that only this session holds. It is no secret: it stands for any text of a session. */
const MARKER = ['quokka', 'lantern', '7731'].join('');
const CITATION = /\| ([0-9a-f]{8}#\d+) \|/u;

const roots: string[] = [];
function newProject(): ProjectRef {
  const root = initializedRoot(true);
  roots.push(root);
  return unwrap(checkActiveProject(root));
}

afterEach(async () => {
  // Let each worker finish before its project folder goes.
  for (const root of roots.splice(0)) {
    await waitFor(() => !existsSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.workerPid)), WORKER_EXIT_LIMIT_MS);
    rmSync(root, { recursive: true });
  }
});

/**
 * Stop hook of a one-turn session that holds the marker. Returns the time of the hook exit: of the repeat, if the first
 * hook spent its handler budget.
 */
function stopWithMarker(p: ProjectRef): number {
  writeSession(p.root, SESSION, turn(p.root, 1, `question ${MARKER}`, `answer ${MARKER}`));
  const hook = runBuiltHookKept(p.root, 'Stop', SESSION);
  const hookExit = performance.now();
  expect(hook.overran).toBe(false);
  expect(hook.run).toMatchObject({ kind: 'clean', status: 0, stdout: '', stderr: '' });
  return hookExit;
}

function searchMarker(p: ProjectRef): string | null {
  const found = runBuiltCommand(p.root, 'recall', 'search', MARKER);
  // Until the worker creates the index, the CLI can report a missing record.
  if (found.status === 1 && found.stdout === '' && found.stderr === `NOT_FOUND: ${ERROR_MESSAGES.NOT_FOUND}\n`) return null;
  expect(found).toMatchObject({ kind: 'clean', stderr: '' });
  return found.stdout === 'No results.\n' ? null : found.stdout;
}

it('finds a turn by recall search within 5 s of its Stop hook, with a citation that shows the turn', async () => {
  const elapsed = await bestOf(AC2_SEARCH_LIMIT_MS, async () => {
    const p = newProject();
    const hookExit = stopWithMarker(p);
    let found = '';
    expect(await waitFor(() => {
      const stdout = searchMarker(p);
      if (stdout === null) return false;
      found = stdout;
      return true;
    }, START_WAIT_MS)).toBe(true);
    const searchMs = performance.now() - hookExit;
    expect(found).toContain(MARKER);
    expect(found).toContain('<recalled-text>');

    const citation = CITATION.exec(found)?.[1];
    expect(citation).toBeDefined();
    const shown = runBuiltCommand(p.root, 'recall', 'show', citation ?? '', '--context', '2');
    expect(shown).toMatchObject({ kind: 'clean', stderr: '' });
    expect(shown.stdout).toContain(`question ${MARKER}`);
    expect(shown.stdout).toContain(`answer ${MARKER}`);
    return searchMs;
  });
  expect(elapsed).toBeLessThan(AC2_SEARCH_LIMIT_MS);
}, 250_000); // Three attempts: each allows Git, up to four hooks, search with one final child, and show.

it('prints the fixed recall line at SessionStart and no archived text, once the archive holds text', async () => {
  const p = newProject();
  stopWithMarker(p);
  expect(await waitFor(() => searchMarker(p)?.includes(MARKER) ?? false, START_WAIT_MS)).toBe(true);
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
}, 130_000);
