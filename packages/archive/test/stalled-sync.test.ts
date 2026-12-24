import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { inProcessRunner } from '../../../tests/helpers/transcript.js';
import { errorCodes, queue, queueNames, runWorker, turn, workerEnv, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { writeConsentMark } from '../src/capture/consent.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { readState } from '../src/store/state.js';

it('syncs hook files before repair and capture, and syncs new items in a later round', async () => {
  const p = unwrap(checkActiveProject(initializedRoot(true)));
  const consent = join(p.root, 'fixture-consent.json');
  const id = 'a'.repeat(32);
  writeFileSync(consent, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(p.root, NAMES.gitDir)]: { state: 'on', id, at: '2000-01-01T00:00:00.000Z' },
  } }), { mode: 0o600 });
  for (const session of [SESSION, OTHER_SESSION]) {
    writeSession(p.root, session, turn(p.root, 1));
    unwrap(writeConsentMark(p, session, id));
  }
  const log = join(NAMES.dataDir, NAMES.curationDir, NAMES.errorLog);
  mkdirSync(dirname(join(p.root, log)), { mode: 0o700 });
  writeFileSync(join(p.root, log), '{"code":"BAD_INPUT"}\n', { mode: 0o600 });
  queue(p, 'Stop', SESSION);
  const [first = ''] = queueNames(p);
  let second = '';
  const seen: string[] = [];
  const captures: string[][] = [];
  const options = {
    syncHookPath: (project: ProjectRef, path: string) => {
      if (path === join(archivePath(NAMES.queueDir), first)) expect(readState(project)).toEqual(err('NOT_FOUND'));
      seen.push(path);
      return path === join(archivePath(NAMES.marksDir), SESSION) ? err('IO_ERROR') : ok(undefined);
    },
    runner: { ...inProcessRunner, redact: (input: string, cap: number) => {
      captures.push([...seen]);
      return inProcessRunner.redact(input, cap);
    } },
    between: (point: string) => {
      if (point !== 'before-pid-release' || second !== '') return;
      queue(p, 'Stop', OTHER_SESSION);
      [second = ''] = queueNames(p);
    },
  };
  const report = unwrap(await runWorker(p, options, { ...workerEnv(p), [NAMES.consentFileEnv]: consent }));
  expect(report).toMatchObject({ done: 2, rounds: 2 });
  expect(captures[0]).toEqual(expect.arrayContaining([
    join(archivePath(NAMES.queueDir), first), join(archivePath(NAMES.marksDir), SESSION), archivePath(NAMES.queueDir),
    archivePath(NAMES.marksDir), log,
  ]));
  expect(captures.at(-1)).toContain(join(archivePath(NAMES.queueDir), second));
  expect(seen.filter(path => path === join(archivePath(NAMES.queueDir), first))).toHaveLength(1);
  expect(errorCodes(p)).toEqual(['IO_ERROR']);
  expect(storedEvents(p, SESSION)).toHaveLength(2);
});
