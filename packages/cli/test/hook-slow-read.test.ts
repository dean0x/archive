import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { afterAll, expect, it } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { builtBin, recordWorkersUrl, workersEnded } from '../../../tests/helpers/built-bin.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';

// A hook on a slow computer still starts the lesson worker. The curation install needs the fake `claude`.
useFakeClaude();
afterAll(workersEnded);

const SESSION = '11111111-2222-4333-8444-555555555555';

/** A new home and a new git project with both parts installed. */
function installed() {
  const home = realpathSync(mkdtempSync(join(homedir(), 'home-')));
  const root = emptyRoot(true);
  const record = join(home, 'slow-record');
  const env = { ...process.env, HOME: home, [NAMES.claudeProjectDirEnv]: root };
  const run = (args: readonly string[], input = '', nodeArgs: readonly string[] = []) => {
    const flags = ['--disable-warning=ExperimentalWarning', '--import', recordWorkersUrl(), ...nodeArgs];
    const done = spawnWithStdin(process.execPath, [...flags, builtBin, ...args], { input, cwd: root, env });
    if (done.kind === 'harness-error') throw done.error;
    return done;
  };
  expect(run(['init'])).toMatchObject({ status: 0 });
  const store = join(root, NAMES.gitDir, NAMES.gitStoreDir);

  /** A session start in which the first read of the install record takes `ms` longer. */
  const hook = (ms: number): void => {
    const slow = new URL('../../../tests/helpers/slow-install-record.mjs', import.meta.url);
    slow.searchParams.set('ms', String(ms));
    slow.searchParams.set('to', record);
    const input = JSON.stringify({
      hook_event_name: 'SessionStart', source: 'startup', session_id: SESSION, agent_id: null,
      transcript_path: transcriptPath(SESSION, join(home, NAMES.claudeDir)),
    });
    expect(run(['hook', 'SessionStart'], input, ['--import', slow.href])).toMatchObject({ status: 0 });
  };
  const recorded = (): readonly string[] =>
    (existsSync(record) ? readFileSync(record, 'utf8').split('\n').filter(line => line !== '') : []);
  /**
   * The report of `doctor`, without the values that differ from one project to the next. The workers of the two hooks
   * run at the same time, so one can log that it met the other. Such a line and the size of the store do not count.
   * A last line with another code stays in the report. A lesson worker that looks before the capture worker has made the
   * archive state ends without a write, so the revision of the note store does not count.
   */
  const doctor = async (): Promise<string> => {
    await workersEnded();
    const found = run(['doctor']);
    expect(found).toMatchObject({ status: 0, stderr: '' });
    return found.stdout.replaceAll(root, 'ROOT').replaceAll(home, 'HOME')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, 'ID')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu, 'TIME').replace(/"bytes": \d+/gu, '"bytes": SIZE')
      .replace(/"revision": \d+/gu, '"revision": COUNT')
      .replace(/"lines": \d+,\s*"last": (?:null|\{\s*"code": "(?:CONCURRENT_CHANGE|LOCK_BUSY)",\s*"sessionId": (?:null|"ID")\s*\})/u, 'QUIET');
  };
  return { run, store, hook, recorded, doctor };
}

it.each([70, 400])('starts the lesson worker one time when a read takes %d ms, and doctor reports no difference', async ms => {
  const quick = installed();
  const slow = installed();

  // In each project, a second hook directly after the first starts no second worker.
  quick.hook(0);
  quick.hook(0);
  slow.hook(ms);
  slow.hook(ms);

  expect(quick.recorded()).toEqual(['lesson-worker']);
  expect(slow.recorded()).toEqual(['delayed', 'lesson-worker', 'delayed']);
  expect(await slow.doctor()).toBe(await quick.doctor());
});

it.each([
  ['a count', '{"v":1,"count":7,"last":"2026-12-30T10:00:00.000Z"}\n'],
  ['damaged bytes', '{"v":1,'],
])('serves a store of 0.3.0 with %s in skipped-starts.json, and a purge removes the store', async (_name, bytes) => {
  const project = installed();
  const file = join(project.store, NAMES.archiveDir, NAMES.skippedStarts);
  writeFileSync(file, bytes, { mode: 0o600 });

  project.hook(0);

  expect(project.recorded()).toEqual(['lesson-worker']);
  const report = await project.doctor();
  expect(report.includes(NAMES.skippedStarts)).toBe(false);
  expect(report.includes('lesson worker')).toBe(false);
  expect(readFileSync(file, 'utf8')).toBe(bytes);
  expect(project.run(['uninstall', '--purge'])).toMatchObject({ status: 0 });
  expect(existsSync(project.store)).toBe(false);
});
