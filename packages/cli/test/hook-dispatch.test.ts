import { existsSync, mkdirSync, readFileSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import { expect, it } from 'vitest';
import { initializedRoot, PROJECT_ID } from '../../../tests/helpers/archive-project.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { STDIN_MAX_BYTES } from '../src/stdin.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const payload = JSON.stringify({ hook_event_name: 'Stop', session_id: PROJECT_ID });
const clean = { kind: 'clean', status: 0, stdout: '', stderr: '' };

function run(args: string[], input: string, projectDir?: string, internal?: string) {
  const env = { ...process.env, [NAMES.claudeProjectDirEnv]: projectDir, [NAMES.internalEnv]: internal };
  return spawnWithStdin(process.execPath, ['--no-experimental-sqlite', bin, ...args], { input, env });
}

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

it('exits one for an unknown command', () => {
  expect(run(['unknown'], '')).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: '' });
});

it('exits zero for an invalid hook event', () => {
  expect(run(['hook', 'unknown'], payload)).toMatchObject(clean);
});

it('produces no output or log for an internal hook', () => {
  const root = initializedRoot();
  expect(run(['hook', 'Stop'], 'not JSON', root, '1')).toMatchObject(clean);
  expect(existsSync(errorLog(root))).toBe(false);
});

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
  const input = JSON.stringify({ hook_event_name: 'Stop', session_id: PROJECT_ID, cwd: root });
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
