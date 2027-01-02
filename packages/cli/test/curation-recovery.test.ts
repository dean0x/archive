import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { builtBin } from '../../../tests/helpers/built-bin.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';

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

function withLesson() {
  const root = emptyRoot(true);
  roots.push(root);
  expect(run(root, [builtBin, 'init'])).toMatchObject({ status: 0, stderr: '' });
  const path = join(root, dbFile);
  const db = new DatabaseSync(path);
  try {
    db.prepare(`INSERT INTO items (id, type, state, title, line, body, why, created_ms, updated_ms)
      VALUES ('fixture-lesson', 'lesson', 'candidate', 'Fixture', 'Fixture', ?, '', 1, 1)`).run(lesson);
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

it.each(['doctor', 'init', NAMES.curationWorkerCommand])('%s opens the lessons store after a hard stop', command => {
  const env = withLesson();
  stopWrite(env);

  const result = run(env.root, [builtBin, command], {
    ...fake().env, [NAMES.claudeProjectDirEnv]: env.root, [NAMES.projectRootEnv]: env.root, [NAMES.internalEnv]: '1',
  });

  expect.soft(result).toMatchObject({ status: 0, stderr: '' });
  if (command === 'doctor') expect.soft(result.stdout).toContain('"store": {\n    "state": "open"');
  expect(existsSync(env.journal)).toBe(false);
  const db = new DatabaseSync(env.path, { readOnly: true });
  try {
    expect(db.prepare('SELECT body FROM items').all()).toEqual([{ body: lesson }]);
    expect(db.prepare('PRAGMA integrity_check').get()?.integrity_check).toBe('ok');
  } finally {
    db.close();
  }
});

it('purges the lessons store after a hard stop', () => {
  const env = withLesson();
  stopWrite(env);

  expect(run(env.root, [builtBin, 'uninstall', '--purge'])).toMatchObject({ status: 0, stderr: '' });
  expect(existsSync(join(env.root, storeDir))).toBe(false);
});
