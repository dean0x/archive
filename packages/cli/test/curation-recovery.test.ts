import { appendFileSync, chmodSync, existsSync, linkSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { checkActiveProject } from '@internal/archive';
import { NAMES, ok } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { OTHER_ID, emptyRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { builtBin } from '../../../tests/helpers/built-bin.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { spawnReadyChild, spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { closeStore, deadlineIn, openStore, withTx } from '../../curation/src/shell/db.js';
import { archive } from '../../curation/src/shell/ports.js';

const child = fileURLToPath(new URL('../../../tests/helpers/lesson-write-child.ts', import.meta.url));
const storeDir = join(NAMES.gitDir, NAMES.gitStoreDir);
const dbFile = join(storeDir, NAMES.curationDir, 'curation.db');
const lesson = 'Lesson from the complete write';
const fake = useFakeClaude();
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function run(root: string, args: readonly string[], env = fake().env) {
  const result = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', ...args], { input: '', cwd: root, env });
  if (result.kind === 'harness-error') throw result.error;
  return result;
}

function withLesson(otherProject = false) {
  const root = emptyRoot(true);
  roots.push(root);
  expect(run(root, [builtBin, 'init'])).toMatchObject({ status: 0, stderr: '' });
  const path = join(root, dbFile);
  const db = new DatabaseSync(path);
  try {
    db.prepare(`INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
      VALUES ('fixture-lesson', 'lesson', 'candidate', 'Fixture', 'Fixture', ?, '', 1, 1)`).run(lesson);
    if (otherProject) db.prepare('UPDATE identity SET project = ?').run(OTHER_ID);
  } finally {
    db.close();
  }
  return { root, path, journal: `${path}-journal` };
}

function stopWrite({ root, path, journal }: ReturnType<typeof withLesson>): void {
  const before = readFileSync(path);
  expect(run(root, [child, dbFile])).toMatchObject({ signal: 'SIGKILL', stderr: '' });
  expect(existsSync(journal)).toBe(true);
  // A change reached the database before COMMIT. A later read must recover it from the journal.
  expect(readFileSync(path).equals(before)).toBe(false);
}

it.each(['init', NAMES.curationWorkerCommand])('%s opens the lessons store after a hard stop', command => {
  const env = withLesson();
  stopWrite(env);

  const result = run(env.root, [builtBin, command], {
    ...fake().env, [NAMES.claudeProjectDirEnv]: env.root, [NAMES.projectRootEnv]: env.root, [NAMES.internalEnv]: '1',
  });

  expect.soft(result).toMatchObject({ status: 0, stderr: '' });
  expect(existsSync(env.journal)).toBe(false);
  const db = new DatabaseSync(env.path, { readOnly: true });
  try {
    expect(db.prepare('SELECT body FROM items').all()).toEqual([{ body: lesson }]);
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
  } finally {
    db.close();
  }
});

it('reports how to recover the lessons without changing the store', () => {
  const env = withLesson();
  stopWrite(env);
  const before = [readFileSync(env.path), readFileSync(env.journal)];

  const diagnosis = run(env.root, [builtBin, 'doctor']);

  expect.soft(diagnosis).toMatchObject({ status: 0, stderr: '' });
  expect.soft(diagnosis.stdout).toContain('"state": "recovery-needed"');
  expect.soft(diagnosis.stdout).toContain('Run archive init to recover the lessons store.');
  expect([readFileSync(env.path), readFileSync(env.journal)]).toEqual(before);
  expect(run(env.root, [builtBin, 'init'])).toMatchObject({ status: 0, stderr: '' });
  expect(run(env.root, [builtBin, 'doctor']).stdout).toContain('"store": {\n    "state": "open"');
});

/** The end of a journal that names a second file. SQLite removes that file after the recovery. */
function secondFile(name: string): Buffer {
  const text = Buffer.from(name);
  const numbers = Buffer.alloc(8);
  numbers.writeUInt32BE(text.length, 0);
  numbers.writeUInt32BE(text.reduce((sum, byte) => sum + byte, 0), 4);
  return Buffer.concat([Buffer.alloc(4), text, numbers, Buffer.from([0xd9, 0xd5, 0x05, 0xf9, 0x20, 0xa1, 0x63, 0xd7])]);
}

function setPageSize(journal: string): void {
  const bytes = readFileSync(journal);
  bytes.writeUInt32BE(1024, 24);
  writeFileSync(journal, bytes);
}

it('names the command of DevFlow in a project that DevFlow manages', () => {
  const env = withLesson();
  const consent = join(env.root, 'fixture-consent.json');
  writeFileSync(consent, JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects: {
    [join(env.root, NAMES.gitDir)]: { state: 'on', id: 'a'.repeat(32), at: '2026-12-14T00:01:00.000Z' },
  } }), { mode: 0o600 });
  const managed = { ...fake().env, [NAMES.consentFileEnv]: consent };
  expect(run(env.root, [builtBin, 'init'], managed)).toMatchObject({ status: 0, stderr: '' });
  stopWrite(env);
  const before = [readFileSync(env.path), readFileSync(env.journal)];

  expect(run(env.root, [builtBin, 'doctor']).stdout).toContain('Run devflow archive --enable --project to recover the lessons store.');
  expect(run(env.root, [builtBin, 'uninstall'])).toMatchObject({ status: 1, stderr: expect.stringContaining('UPGRADE_MANAGED:') });
  expect([readFileSync(env.path), readFileSync(env.journal)]).toEqual(before);

  expect(run(env.root, [builtBin, 'init'], managed)).toMatchObject({ status: 0, stderr: '' });
  expect(existsSync(env.journal)).toBe(false);
});

it('keeps a second file that the journal names', () => {
  const env = withLesson();
  stopWrite(env);
  const other = join(env.root, 'other.txt');
  writeFileSync(other, 'text', { mode: 0o600 });
  appendFileSync(env.journal, secondFile(other));
  const before = [readFileSync(env.path), readFileSync(env.journal)];

  expect(run(env.root, [builtBin, 'init'])).toMatchObject({ status: 1, stderr: expect.stringContaining('IO_ERROR:') });
  expect(readFileSync(other, 'utf8')).toBe('text');
  expect([readFileSync(env.path), readFileSync(env.journal)]).toEqual(before);
});

it.each([
  ['open permissions', (journal: string) => chmodSync(journal, 0o644), 'UNTRUSTED_FILE'],
  ['two links', (journal: string) => linkSync(journal, `${journal}.link`), 'UNTRUSTED_FILE'],
  ['a damaged header', (journal: string) => truncateSync(journal, 12), 'IO_ERROR'],
  ['no pages', (journal: string) => truncateSync(journal, readFileSync(journal).readUInt32BE(20)), 'IO_ERROR'],
  ['another page size', setPageSize, 'IO_ERROR'],
] as const)('keeps the lessons files when the journal has %s', (_name, change, code) => {
  const env = withLesson();
  stopWrite(env);
  change(env.journal);
  const before = [readFileSync(env.path), readFileSync(env.journal)];

  const diagnosis = run(env.root, [builtBin, 'doctor']).stdout;
  expect(diagnosis).toContain('"state": "refused"');
  expect(diagnosis).not.toContain('to recover the lessons store');
  expect(run(env.root, [builtBin, 'init'])).toMatchObject({ status: 1, stderr: expect.stringContaining(`${code}:`) });
  expect([readFileSync(env.path), readFileSync(env.journal)]).toEqual(before);
});

it('refuses the store of another project after SQLite restores its last complete write', () => {
  const env = withLesson(true);
  const before = readFileSync(env.path);
  stopWrite(env);

  expect(run(env.root, [builtBin, 'init'])).toMatchObject({ status: 1, stderr: expect.stringContaining('UNTRUSTED_FILE:') });
  expect(existsSync(env.journal)).toBe(false);
  expect(readFileSync(env.path).equals(before)).toBe(true);
});

it('leaves a live writer and its journal in place when the wait ends', async () => {
  const env = withLesson();
  const done = 'finish-write';
  const writer = spawnReadyChild(process.execPath, [child, dbFile, done], 'ready\n', env.root);
  try {
    expect(await writer.ready).toBe(true);
    const before = readFileSync(env.journal);

    const opened = openStore(unwrap(checkActiveProject(env.root)), { deadline: deadlineIn(1_000) });
    if (!opened.ok) throw new Error(opened.error.code);
    expect(withTx(opened.value, { mode: 'write', deadline: deadlineIn(100) }, () => ok(undefined)))
      .toMatchObject({ ok: false, error: { code: 'LOCK_BUSY' } });
    closeStore(opened.value);
    expect(readFileSync(env.journal).equals(before)).toBe(true);
  } finally {
    writeFileSync(join(env.root, done), '');
    expect(await writer.exit).toBe(0);
  }
});

it('opens the lessons store when another process recovers it first', () => {
  const env = withLesson();
  stopWrite(env);
  let checks = 0;
  const other = {
    guardPath: (...args: Parameters<typeof archive.guardPath>) => {
      // The second check of the journal is the start of the recovery.
      if (args[1].endsWith(NAMES.journalSuffix) && (checks += 1) === 2) {
        const db = new DatabaseSync(env.path);
        db.prepare('SELECT project FROM identity').get();
        db.close();
        expect(existsSync(env.journal)).toBe(false);
      }
      return archive.guardPath(...args);
    },
  };

  const opened = openStore(unwrap(checkActiveProject(env.root)), { deadline: deadlineIn(1_000), archive: other });

  expect(checks).toBe(2);
  expect(opened.ok).toBe(true);
  if (opened.ok) closeStore(opened.value);
});

it('purges the lessons store after a hard stop', () => {
  const env = withLesson();
  stopWrite(env);

  expect(run(env.root, [builtBin, 'uninstall', '--purge'])).toMatchObject({ status: 0, stderr: '' });
  expect(existsSync(join(env.root, storeDir))).toBe(false);
});
