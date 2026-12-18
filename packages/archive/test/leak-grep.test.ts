import { readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_CODES, NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import type { StdinRunVerdict } from '../../../tests/helpers/spawn.js';
import { queue, runWorkerOk, sourceFolderFor, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { checkActiveProject } from '../src/project.js';
import { createRedactionRunner } from '../src/redact/runner.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';
import { findHeader } from '../src/store/headers.js';
import { brokenEntries, entriesFor, hostile, leaksIn, leaksOf, SECRETS } from './fixtures/leak-fixture.js';

// The hook and the CLI run from the built bin, and the worker thread runs from the built package: run `npm run build` first.
const bin = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));
const workerEntry = new URL('../dist/redact/worker-entry.js', import.meta.url);

let p: ProjectRef;
let sourceFolder: string;
let fixture: ReturnType<typeof entriesFor>;
/** The stdout and stderr of every hook and CLI run. */
const outputs: Buffer[] = [];

function run(args: readonly string[], input: string): Exclude<StdinRunVerdict, { kind: 'harness-error' }> {
  const outcome = spawnWithStdin(process.execPath, [bin, ...args], {
    input, cwd: p.root, env: { ...process.env, [NAMES.claudeProjectDirEnv]: p.root },
  });
  if (outcome.kind === 'harness-error') throw outcome.error;
  outputs.push(Buffer.from(outcome.stdout), Buffer.from(outcome.stderr));
  return outcome;
}

beforeAll(async () => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  sourceFolder = sourceFolderFor(p.root);
  fixture = entriesFor(p.root);
  writeSession(p.root, SESSION, [...fixture.entries, ...brokenEntries()], sourceFolder);
  queue(p, 'Stop', SESSION);
  // The real runner: its worker thread holds the rules that the synchronous scan leaves out.
  const runner = createRedactionRunner(workerEntry);
  try {
    await runWorkerOk(p, { runner });
  } finally {
    runner.close();
  }
}, 60_000);
afterAll(() => { rmSync(p.root, { recursive: true }); });

it('finds a raw value of every rule in the source files, so that an empty result means redaction', () => {
  expect(SECRETS.length).toBeGreaterThan(200);
  expect(leaksIn(sourceFolder)).toEqual(SECRETS.map(secret => secret.rule));
});

it('uses a raw value that is long enough to be a meaningful search for every rule', () => {
  expect(Math.min(...SECRETS.map(secret => Math.min(...secret.forms.map(form => form.length))))).toBeGreaterThanOrEqual(8);
});

it('stores every entry of the fixture, with a redaction on each text sample and a drop on each file read', () => {
  expect(unwrap(findHeader(p, SESSION))).toMatchObject({ event_count: fixture.entries.length });
  const events = storedEvents(p, SESSION);
  expect(events.filter(event => event.redactions > 0)).toHaveLength(fixture.textEvents);
  expect(events.filter(event => event.text === LISTED_FILE_DROP)).toHaveLength(fixture.droppedEvents);
});

it('leaves no raw value in any file under the data folder', () => {
  expect(leaksIn(join(p.root, NAMES.dataDir))).toEqual([]);
});

it('prints no raw value from a hook with hostile input, and logs only codes', () => {
  const badId = run(['hook', 'Stop'], JSON.stringify({ hook_event_name: 'Stop', session_id: hostile(), agent_id: null }));
  const badJson = run(['hook', 'Stop'], `{"hook_event_name":"Stop","session_id":"${hostile()}`);
  expect(badId).toMatchObject({ kind: 'clean', stdout: '', stderr: '' });
  expect(badJson).toMatchObject({ kind: 'clean', stdout: '', stderr: '' });

  const log = readFileSync(join(p.root, NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog), 'utf8');
  const lines = log.trim().split('\n').map(line => JSON.parse(line) as Record<string, unknown>);
  expect(lines.length).toBeGreaterThanOrEqual(2);
  for (const line of lines) {
    expect(Object.keys(line).every(key => ['code', 'sessionId', 'seq'].includes(key))).toBe(true);
    expect(ERROR_CODES).toContain(line['code']);
  }
  expect(leaksIn(join(p.root, NAMES.dataDir))).toEqual([]);
});

it('prints no raw value from the CLI with hostile arguments, or from doctor', () => {
  for (const command of ['init', 'uninstall', 'doctor']) {
    const refused = run([command, hostile()], '');
    expect(refused).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
    expect(refused.stderr).toMatch(/^BAD_INPUT: /);
  }
  const doctor = run(['doctor'], '');
  expect(doctor.stdout.length + doctor.stderr.length).toBeGreaterThan(0);

  expect(outputs.length).toBeGreaterThan(0);
  expect(leaksOf(outputs)).toEqual([]);
  expect(leaksIn(join(p.root, NAMES.dataDir))).toEqual([]);
}, 50_000);
