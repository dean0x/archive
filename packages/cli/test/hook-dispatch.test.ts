import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { HOOK_EVENTS, NAMES } from '@internal/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { recordWorkersUrl, workersEnded } from '../../../tests/helpers/built-bin.js';
import { initializedRoot, PROJECT_ID } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { SPAWN_KILL_MS, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { STDIN_MAX_BYTES } from '../src/stdin.js';
import { buildFixtureHook, runFixtureHook } from './fixtures/hook-process.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const payload = JSON.stringify({ hook_event_name: 'Stop', session_id: PROJECT_ID, transcript_path: transcriptPath() });
const clean = { kind: 'clean', status: 0, stdout: '', stderr: '' };

function run(args: string[], input: string, projectDir?: string, internal?: string) {
  const env = { ...process.env, [NAMES.claudeProjectDirEnv]: projectDir, [NAMES.internalEnv]: internal };
  return spawnWithStdin(process.execPath, ['--no-experimental-sqlite', '--import', recordWorkersUrl(), bin, ...args], { input, env });
}

// The test home, with every project of this file, goes after the last test.
afterAll(workersEnded);

function errorLog(root: string): string {
  return join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.errorLog);
}

it('runs the built hook for a trusted project with SQLite disabled', () => {
  expect(run(['hook', 'Stop'], payload, initializedRoot(true))).toMatchObject(clean);
});

it('checks identity but does not require the Git ignore check on the hook path', () => {
  const root = initializedRoot(true);
  unlinkSync(join(root, NAMES.dataDir, NAMES.ignoreFile));
  expect(run(['hook', 'Stop'], 'not JSON', root)).toMatchObject(clean);
  expect(readFileSync(errorLog(root), 'utf8')).toBe('{"code":"BAD_INPUT"}\n');
});

it('exits one for an unknown command and prints no stdout', () => {
  expect(run(['unknown'], '')).toMatchObject({ kind: 'failed', status: 1, stdout: '' });
});

it('exits zero for an invalid hook event', () => {
  expect(run(['hook', 'unknown'], payload)).toMatchObject(clean);
});

it.each(['startup', 'clear', 'resume', 'compact', 'fork', undefined])('marks only a new session: %j', source => {
  const root = initializedRoot(true);
  const path = join(root, 'fixture-consent.json');
  const id = 'a'.repeat(32);
  writeFileSync(path, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(root, NAMES.gitDir)]: { state: 'on', id, at: '2000-01-01T00:00:00.000Z' },
  } }), { mode: 0o600 });
  const env = { ...process.env, [NAMES.claudeProjectDirEnv]: root, [NAMES.consentFileEnv]: path };
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: PROJECT_ID, source, transcript_path: transcriptPath() });
  const run = spawnWithStdin(process.execPath, [bin, 'hook', 'SessionStart'], { input, env });
  expect(run).toMatchObject({ status: 0 });
  const mark = join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.marksDir, PROJECT_ID);
  if (source === 'startup' || source === 'clear') expect(readFileSync(mark, 'utf8')).toBe(`${id}\n`);
  else expect(existsSync(mark)).toBe(false);
});

it.each(['', 'relative/consent.json', '/missing-consent.json'])('does not queue when managed consent is unavailable: %j', consent => {
  const root = initializedRoot(true);
  const env = { ...process.env, [NAMES.claudeProjectDirEnv]: root, ARCHIVE_CONSENT_FILE: consent };
  expect(spawnWithStdin(process.execPath, [bin, 'hook', 'Stop'], { input: payload, env })).toMatchObject(clean);
  expect(readdirSync(join(root, NAMES.dataDir, NAMES.archiveDir))).toEqual([]);
});

let fixtureBin: string;
beforeAll(async () => { fixtureBin = await buildFixtureHook(); });

it.each(HOOK_EVENTS)('takes no action for an internal %s hook', event => {
  const root = initializedRoot();
  const input = JSON.stringify({ hook_event_name: event, session_id: PROJECT_ID, agent_id: null, transcript_path: transcriptPath() });
  expect(run(['hook', event], input, root, '1')).toMatchObject(clean);
  expect(runFixtureHook(fixtureBin, root, event, 'compose', '1')).toMatchObject(clean);
  expect(existsSync(join(root, 'fixture-handlers'))).toBe(false);
  expect(readdirSync(join(root, NAMES.dataDir, NAMES.archiveDir))).toEqual([]);
});

it('exits zero with no stdout and a fixed log line when a handler throws', () => {
  const root = initializedRoot();
  const curation = join(root, NAMES.dataDir, NAMES.curationDir);
  mkdirSync(curation, { mode: 0o700 });
  expect(runFixtureHook(fixtureBin, root, 'SessionStart', 'throw')).toMatchObject(clean);
  expect(readFileSync(join(curation, NAMES.errorLog), 'utf8')).toBe(
    `${JSON.stringify({ code: 'INTERNAL', sessionId: PROJECT_ID })}\n`,
  );
  expect(readFileSync(join(root, 'fixture-handlers'), 'utf8')).toBe(`${NAMES.archiveDir}\n${NAMES.curationDir}\n`);
});

it('lets the watchdog exit zero after archive runs and curation hangs', async () => {
  const budgetMs = 750;
  const elapsed = await bestOf(budgetMs, () => {
    const root = initializedRoot();
    const start = performance.now();
    const run = runFixtureHook(fixtureBin, root, 'SessionStart', 'hang');
    const wallMs = performance.now() - start;
    if (wallMs >= budgetMs) return wallMs;
    expect(run).toMatchObject(clean);
    expect(readFileSync(join(root, 'fixture-handlers'), 'utf8')).toBe(`${NAMES.archiveDir}\n${NAMES.curationDir}\n`);
    return wallMs;
  });
  expect(elapsed).toBeLessThan(budgetMs);
}, 4 * SPAWN_KILL_MS);

it('lets the budget timer end a handler that never returns', async () => {
  const budgetMs = 2_000;
  const elapsed = await bestOf(budgetMs, () => {
    const root = initializedRoot(true);
    const start = performance.now();
    const run = runFixtureHook(fixtureBin, root, 'Stop', 'stall');
    const wallMs = performance.now() - start;
    if (wallMs >= budgetMs) return wallMs;
    expect(run).toMatchObject(clean);
    // Only the handler timer logs. The watchdog exits with no log line.
    expect(readFileSync(errorLog(root), 'utf8')).toBe(`${JSON.stringify({ code: 'INTERNAL', sessionId: PROJECT_ID })}\n`);
    expect(existsSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.queueDir))).toBe(false);
    return wallMs;
  });
  expect(elapsed).toBeLessThan(budgetMs);
}, 4 * SPAWN_KILL_MS);

it.each([
  ['invalid JSON', 'private input', 'BAD_INPUT'],
  ['a byte past the cap', 'x'.repeat(STDIN_MAX_BYTES + 1), 'INPUT_TOO_LARGE'],
])('logs only the code for %s in a trusted project', (_name, input, code) => {
  const root = initializedRoot();
  expect(run(['hook', 'Stop'], input, root)).toMatchObject(clean);
  expect(readFileSync(errorLog(root), 'utf8')).toBe(`${JSON.stringify({ code })}\n`);
});

it('does not trust the payload cwd or a worker root hint on a hook path', () => {
  const root = initializedRoot();
  const input = JSON.stringify({ hook_event_name: 'Stop', session_id: PROJECT_ID, cwd: root, transcript_path: transcriptPath() });
  const env = { ...process.env, [NAMES.projectRootEnv]: root };
  const result = spawnWithStdin(process.execPath, [bin, 'hook', 'Stop'], { input, env });
  expect(result).toMatchObject(clean);
  expect(existsSync(errorLog(root))).toBe(false);
});

it.each([false, true])('uses the first source cwd without following a source link (%s)', (linked) => {
  const root = initializedRoot();
  const wrongRoot = initializedRoot();
  const sources = join(homedir(), NAMES.claudeDir, NAMES.claudeProjectsDir, 'encoded-folder');
  mkdirSync(sources, { recursive: true });
  const session = linked ? '12345678-1234-4234-8234-123456789def' : PROJECT_ID;
  const transcript = join(sources, `${session}${NAMES.jsonlSuffix}`);
  const firstEntry = `${JSON.stringify({ cwd: root })}\n${JSON.stringify({ cwd: wrongRoot })}\n`;
  if (linked) {
    const target = join(root, 'source.jsonl');
    writeFileSync(target, firstEntry);
    symlinkSync(target, transcript);
  } else {
    writeFileSync(transcript, firstEntry);
  }
  const input = JSON.stringify({ hook_event_name: 'Stop', session_id: session, cwd: wrongRoot, transcript_path: transcript });
  expect(run(['hook', 'SessionStart'], input)).toMatchObject(clean);
  expect(existsSync(errorLog(root))).toBe(!linked);
  expect(existsSync(errorLog(wrongRoot))).toBe(false);
});

it('does not log under a project with no matching trust anchor', () => {
  const root = initializedRoot(true);
  unlinkSync(join(root, NAMES.gitDir, NAMES.anchor));
  expect(run(['hook', 'Stop'], 'private input', root)).toMatchObject(clean);
  expect(existsSync(errorLog(root))).toBe(false);
});
