import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ERROR_MESSAGES, NAMES, ok, parseSessionId } from '@internal/contract';
import type { ErrorCode, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { checkAdoptable, storePath } from '../../archive/src/guards.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { createIndexer } from '../../archive/src/index/writer.js';
import { findHeader } from '../../archive/src/store/headers.js';
import { HELD_PATH, pathsForHeader } from '../../archive/src/store/paths.js';
import { readState } from '../../archive/src/store/state.js';
import { writeBatch } from '../../archive/src/store/writer.js';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION, fixtureBatch, fixtureEvent } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
let root: string;
let p: ProjectRef;
beforeEach(() => {
  root = initializedRoot(false);
  p = unwrap(checkActiveProject(root));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Built from fragments, in lower case, so that a byte search finds only a stored copy. */
const SECRET = ['zq8vx2', 'lm9rt4', 'wn7kd3'].join('');
const RAW = `deploy with MY_API_KEY=${SECRET} today`;

/** Run the built bin in the project folder. The bin is the only place where the default redaction runner and the thread file exist. */
function cli(cwd: string, ...args: string[]) {
  const run = spawnWithStdin(process.execPath, [bin, ...args], { input: '', cwd, env: { ...process.env, [NAMES.consentFileEnv]: join(cwd, 'fixture-consent.json') } });
  if (run.kind === 'harness-error') throw run.error;
  return run;
}

const refusal = (code: ErrorCode) => `${code}: ${ERROR_MESSAGES[code]}\n`;

/** A session that an older rule set stored: its text holds the raw value and its floor is 0. */
function oldSession(): void {
  const texts = ['plain question', RAW, 'plain answer'];
  const base = fixtureBatch(SESSION, 0, texts.length, { redactionVersion: 0 });
  unwrap(writeBatch(p, { ...base, events: texts.map((text, i) => fixtureEvent(i, text)) }, { indexer: createIndexer() }));
}

function filesHolding(word: string): string[] {
  const data = join(root, NAMES.dataDir);
  return readdirSync(data, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => readFileSync(path).includes(word));
}

it('reindex builds the next index generation from the built bin and keeps the cursor', () => {
  captureIndexed(p, SESSION, [{ text: 'a line' }]);
  const before = unwrap(readState(p));
  const run = cli(root, 'reindex');
  expect(run).toMatchObject({ kind: 'clean', stdout: 'reindexed\n', stderr: '' });
  const after = unwrap(readState(p));
  expect(after.index_gen).toBe(before.index_gen + 1);
  expect(after.published).toBe(before.published);
});

const storedMode = 'Stored text only. This can miss a secret cut at the text limit.\n';

it('redact --rerun removes the raw value and reports stored-text mode without consent', () => {
  oldSession();
  expect(filesHolding(SECRET).length).toBeGreaterThan(0);
  const run = cli(root, 'redact', '--rerun');
  expect(run).toMatchObject({ kind: 'clean', stdout: `redacted 1 session, 0 already current\n${storedMode}`, stderr: '' });
  expect(filesHolding(SECRET)).toEqual([]);
  expect(run.stdout + run.stderr).not.toContain(SECRET);
});

it('redact --rerun names a session of another agent with a cut call that it can not judge', () => {
  // Ids of other agents have UUID version 8.
  const other = unwrap(parseSessionId('f1b86540-9621-8645-8409-8b4c57e2bc82'));
  const base = fixtureBatch(other, 0, 1, { redactionVersion: 0 });
  const call = {
    ...fixtureEvent(0, '{"cmd":"ls src'), kind: 'tool_use' as const, tool: 'exec_command', tool_use_id: 'c1', truncated: true,
  };
  unwrap(writeBatch(p, { ...base, events: [call] }, { indexer: createIndexer() }));

  const run = cli(root, 'redact', '--rerun');

  const named = `session ${other}: cut tool calls that could not be judged: 1. Their results stay.\n`;
  expect(run).toMatchObject({ kind: 'clean', stdout: `redacted 1 session, 0 already current\n${storedMode}${named}`, stderr: '' });
});

it('redact --rerun names a session with a damaged offsets file, does the others and exits with 1', () => {
  // The two sessions start at the same time, so the one with the lower id comes first.
  const base = fixtureBatch(OTHER_SESSION, 0, 1, { redactionVersion: 1 });
  const call = { ...fixtureEvent(0, '{"file_path":".env"}'), kind: 'tool_use' as const, tool: 'Read', tool_use_id: 'tu_a' };
  unwrap(writeBatch(p, { ...base, events: [call] }, { indexer: createIndexer() }));
  oldSession();
  const header = unwrap(findHeader(p, OTHER_SESSION));
  writeFileSync(storePath(p, unwrap(pathsForHeader(header)).source), '{');

  const run = cli(root, 'redact', '--rerun');

  const named = `session ${OTHER_SESSION}: not redacted. Its .src.json file cannot be read. Repair the file, ` +
    'then run the command again.\n';
  expect(run).toMatchObject({ kind: 'failed', stdout: `redacted 1 session, 0 already current\n${storedMode}${named}`, stderr: '' });
  expect(filesHolding(SECRET)).toEqual([]);
});

it('redact --rerun reports only counts in a stand-alone project', () => {
  oldSession();
  const env = { ...process.env, [NAMES.consentFileEnv]: undefined };
  const run = spawnWithStdin(process.execPath, [bin, 'redact', '--rerun'], { input: '', cwd: root, env });
  expect(run).toMatchObject({ kind: 'clean', stdout: 'redacted 1 session, 0 already current\n', stderr: '' });
});

it('redact --rerun a second time finds every session current and changes no file', () => {
  oldSession();
  cli(root, 'redact', '--rerun');
  const before = snapshot(root);
  expect(cli(root, 'redact', '--rerun')).toMatchObject({ kind: 'clean', stdout: `redacted 0 sessions, 1 already current\n${storedMode}` });
  expect(snapshot(root)).toEqual(before);
});

it.each([
  ['reindex with an argument', ['reindex', 'now']],
  ['redact with no option', ['redact']],
  ['redact with another option', ['redact', '--all']],
  ['redact --rerun with a word', ['redact', '--rerun', 'now']],
])('refuses %s before it changes any file', (_name, args) => {
  captureIndexed(p, SESSION, [{ text: 'a line' }]);
  const before = snapshot(root);
  const run = cli(root, ...args);
  expect(run).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: refusal('BAD_INPUT') });
  expect(snapshot(root)).toEqual(before);
});

it.each([['reindex'], ['redact', '--rerun']])('refuses %s in a folder that is not a project, with a fixed message', (...args) => {
  const bare = emptyRoot(false);
  try {
    expect(cli(bare, ...args)).toMatchObject({ kind: 'failed', status: 1, stdout: '', stderr: refusal('NOT_A_PROJECT') });
  } finally {
    rmSync(bare, { recursive: true, force: true });
  }
});

it('forget from the built bin removes a session and says that the source keeps its text', () => {
  captureIndexed(p, SESSION, [{ text: 'a line' }]);
  const run = cli(root, 'forget', SESSION);
  expect(run).toMatchObject({
    kind: 'clean', stdout: 'forgot 1 session\nThe source transcript keeps the text until Claude Code deletes it.\n', stderr: '',
  });
  expect(readdirSync(join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.sessionsDir), { recursive: true }).filter(name => String(name).endsWith(NAMES.jsonlSuffix))).toEqual([]);
});

it('forget --match from the built bin lists the session id and never the matched text', () => {
  captureIndexed(p, SESSION, [{ text: 'a quokka line' }]);
  const run = cli(root, 'forget', '--match', 'quokka');
  expect(run).toMatchObject({
    kind: 'clean', stdout: `session ${SESSION}\nThe source transcript keeps the text until Claude Code deletes it.\n`, stderr: '',
  });
});

it('keeps recall, redaction, forget and purge available with consent off', () => {
  writeFileSync(join(root, 'fixture-consent.json'), '{"v":1,"all":false,"bundle":"1.0.0","projects":{}}', { mode: 0o600 });
  oldSession();
  expect(cli(root, 'recall', 'show', `${SESSION}#1`)).toMatchObject({ kind: 'clean' });
  expect(cli(root, 'redact', '--rerun')).toMatchObject({ kind: 'clean' });
  expect(cli(root, 'forget', SESSION)).toMatchObject({ kind: 'clean' });
  expect(cli(root, 'uninstall', '--purge')).toMatchObject({ kind: 'clean' });
  expect(existsSync(p.storeDir)).toBe(false);
});

it('keeps a store with a held list adoptable, and a purge removes the list', () => {
  captureIndexed(p, SESSION, [{ text: 'a line that is long enough to leave a digest' }]);
  expect(cli(root, 'forget', SESSION)).toMatchObject({ kind: 'clean' });
  const held = storePath(p, HELD_PATH);
  expect(existsSync(held)).toBe(true);
  expect(checkAdoptable(p)).toEqual(ok(undefined));

  expect(cli(root, 'uninstall', '--purge')).toMatchObject({ kind: 'clean' });

  expect([existsSync(held), existsSync(p.storeDir)]).toEqual([false, false]);
});
