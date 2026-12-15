import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { writeFixtureWorker } from '../../../tests/helpers/redact-fixture-worker.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { assistantEntry, text, userEntry } from '../../../tests/helpers/transcript.js';
import {
  errorCodes, queue, queueNames, runWorkerOk, writeSession,
} from '../../../tests/helpers/worker-fixture.js';
import { checkActiveProject } from '../src/project.js';
import { createRedactionRunner, REDACTION_DROP } from '../src/redact/runner.js';

let p: ProjectRef;
let fixtures: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  fixtures = mkdtempSync(join(tmpdir(), 'archive-redact-limit-'));
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(fixtures, { recursive: true, force: true });
});

it('keeps the item queued when the runner has no thread start left, and captures the normal event on a later run', async () => {
  // Four entries use the whole start budget of the runner. The fifth and the normal one are never tried.
  const slow = [1, 2, 3, 4, 5].map(n => userEntry(n, `wait ${n}`, {}, p.root));
  writeSession(p.root, SESSION, [...slow, assistantEntry(6, [text('normal answer')], {}, p.root)]);
  queue(p, 'Stop', SESSION);

  const runner = createRedactionRunner(writeFixtureWorker(fixtures));
  try {
    await runWorkerOk(p, { runner });
  } finally {
    runner.close();
  }
  // The batch is not written, so no event of this session holds the marker for an item that no thread tried.
  expect(() => storedEvents(p, SESSION)).toThrow();
  expect(queueNames(p)).toHaveLength(1);
  expect(errorCodes(p)).toEqual(['IO_ERROR']);

  // The next worker has a new runner. It captures every event, the normal one as it is.
  await runWorkerOk(p);
  const stored = storedEvents(p, SESSION).map(event => event.text);
  expect(stored).toEqual([...[1, 2, 3, 4, 5].map(n => `wait ${n}`), 'normal answer']);
  expect(stored).not.toContain(REDACTION_DROP.text);
  expect(queueNames(p)).toEqual([]);
});
