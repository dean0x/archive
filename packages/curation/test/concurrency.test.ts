import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, renameSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, err } from '@internal/contract';
import type { Result } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { archive } from '../src/shell/ports.js';
import { closeStore, createStore, openStore, openStoreReadOnly } from '../src/shell/db.js';
import type { StoreArchive, StoreOptions } from '../src/shell/db.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();

const CHILD = new URL('./fixtures/concurrency-child.mjs', import.meta.url).pathname;
const DB = 'curation.db';
const deadline = { remainingMs: () => 2_000 };
const options: StoreOptions = { deadline };

type Counts = Readonly<Record<string, number>>;

interface Run {
  readonly child: ChildProcess;
  readonly done: Promise<{ readonly counts: Counts; readonly status: number | null; readonly stderr: string }>;
}

function run(args: readonly string[]): Run {
  const child = spawn(process.execPath, ['--no-warnings', CHILD, ...args], {
    env: { PATH: process.env.PATH ?? '', HOME: homedir(), GIT_CONFIG_NOSYSTEM: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  let stderr = '';
  child.stdout.on('data', (chunk: Buffer) => { out += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
  const done = new Promise<{ counts: Counts; status: number | null; stderr: string }>(resolve => {
    child.on('close', status => {
      try {
        resolve({ counts: out === '' ? {} : JSON.parse(out) as Counts, status, stderr });
      } catch {
        resolve({ counts: {}, status: -1, stderr: `${stderr}\nbad output: ${out.slice(0, 200)}` });
      }
    });
  });
  return { child, done };
}

function total(parts: readonly Counts[]): Counts {
  const sum: Record<string, number> = {};
  for (const part of parts) for (const [key, value] of Object.entries(part)) sum[key] = (sum[key] ?? 0) + value;
  return sum;
}

function forbidden(counts: Counts): Counts {
  return Object.fromEntries(Object.entries(counts).filter(([key]) => /IO_ERROR|UNTRUSTED_FILE/.test(key)));
}

function freshStore(): TestProject {
  const project = createTestProject();
  const made = createStore(project.project, options);
  if (!made.ok) throw new Error(made.error.code);
  closeStore(made.value);
  return project;
}

describe('stores that several processes use at once', () => {
  it('opens and commits in every process without an IO_ERROR or UNTRUSTED_FILE refusal', async () => {
    const { root } = freshStore();
    const runs = Array.from({ length: 5 }, () => run(['open', root, '80']));
    const finished = await Promise.all(runs.map(item => item.done));

    expect(finished.map(item => item.status)).toEqual([0, 0, 0, 0, 0]);
    const counts = total(finished.map(item => item.counts));
    expect(forbidden(counts)).toEqual({});
    expect(counts['read:OK']).toBe(400);
    expect(counts['write:OK']).toBe(400);
    expect(counts['commit:OK']).toBe(400);
  }, 30_000);

  it('creates exactly one store from concurrent first creates and never leaves an empty file', async () => {
    const busy = freshStore();
    const background = Array.from({ length: 6 }, () => run(['open', busy.root, '100000']));
    try {
      for (let round = 0; round < 40; round += 1) {
        const target = createTestProject();
        const at = String(Date.now() + 200);
        const finished = await Promise.all(
          Array.from({ length: 8 }, () => run(['create', target.root, '0', at])).map(item => item.done),
        );
        const counts = total(finished.map(item => item.counts));

        expect(forbidden(counts)).toEqual({});
        expect(counts['create:OK']).toBe(1);
        expect(readdirSync(target.curationDir)).toEqual([DB]);
        expect(lstatSync(join(target.curationDir, DB)).size).toBeGreaterThan(0);
        const opened = openStoreReadOnly(target.project, options);
        expect(opened.ok).toBe(true);
        if (opened.ok) closeStore(opened.value);
      }
    } finally {
      for (const item of background) item.child.kill('SIGTERM');
      await Promise.all(background.map(item => item.done));
    }
  }, 30_000);
});

describe('a create that fails after it made the file', () => {
  // The deadline is read when the connection opens, after the file exists and before SQLite sees it.
  function failingCreate(target: TestProject, onCreated: () => void): { readonly result: ReturnType<typeof createStore> } {
    const path = join(target.curationDir, DB);
    let fired = false;
    const hooked = {
      remainingMs: () => {
        if (!fired && existsSync(path)) {
          fired = true;
          onCreated();
        }
        return 2_000;
      },
    };
    return { result: createStore(target.project, { deadline: hooked }) };
  }

  it('removes the empty file that this call created, so a later create works', () => {
    const target = createTestProject();
    const path = join(target.curationDir, DB);
    // A second connection that holds the new file makes the new connection fail the file check.
    let extra: DatabaseSync | undefined;
    const { result } = failingCreate(target, () => { extra = new DatabaseSync(path); });
    extra?.close();

    expect(result.ok).toBe(false);
    expect(existsSync(path)).toBe(false);
    const again = createStore(target.project, options);
    expect(again.ok).toBe(true);
    if (again.ok) closeStore(again.value);
  });

  it('keeps a file that is not the one this call created', () => {
    const target = createTestProject();
    const path = join(target.curationDir, DB);
    const { result } = failingCreate(target, () => {
      writeFileSync(`${path}.other`, '', { mode: 0o600 });
      renameSync(`${path}.other`, path);
    });

    expect(result.ok).toBe(false);
    expect(lstatSync(path).size).toBe(0);
  });

  it('keeps a file that is no longer empty', () => {
    const target = createTestProject();
    const path = join(target.curationDir, DB);
    const { result } = failingCreate(target, () => { writeFileSync(path, 'x'); });

    expect(result.ok).toBe(false);
    expect(lstatSync(path).size).toBe(1);
  });
});

describe('the -journal check of an open', () => {
  const journalSuffix = NAMES.journalSuffix;

  function refusing(failures: number): { readonly archive: StoreArchive; readonly calls: () => number } {
    let calls = 0;
    let left = failures;
    return {
      calls: () => calls,
      archive: {
        guardPath: (...args: Parameters<typeof archive.guardPath>): Result<void> => {
          if (!args[1].endsWith(journalSuffix)) return archive.guardPath(...args);
          calls += 1;
          if (left > 0) {
            left -= 1;
            return err('UNTRUSTED_FILE');
          }
          return archive.guardPath(...args);
        },
      },
    };
  }

  for (const [label, open] of [['write', openStore], ['read-only', openStoreReadOnly]] as const) {
    it(`repeats a refused check that clears in a ${label} open`, () => {
      const { project } = freshStore();
      const script = refusing(3);
      const opened = open(project, { deadline, archive: script.archive });

      expect(opened.ok).toBe(true);
      expect(script.calls()).toBe(4);
      if (opened.ok) closeStore(opened.value);
    });
  }

  it('refuses with UNTRUSTED_FILE after five tries when the refusal stays', () => {
    const { project } = freshStore();
    const script = refusing(100);
    const opened = openStore(project, { deadline, archive: script.archive });

    expect(opened).toEqual(err('UNTRUSTED_FILE'));
    expect(script.calls()).toBe(5);
  });

  it('refuses at once when the deadline has no time left', () => {
    const { project } = freshStore();
    const script = refusing(100);
    const opened = openStore(project, { deadline: { remainingMs: () => 0 }, archive: script.archive });

    expect(opened).toEqual(err('UNTRUSTED_FILE'));
    expect(script.calls()).toBe(1);
  });

  it('never repeats the check of the database file or its -wal and -shm sidecars', () => {
    const { project } = freshStore();
    for (const suffix of ['', NAMES.walSuffix, NAMES.shmSuffix]) {
      let calls = 0;
      const guarded = {
        guardPath: (...args: Parameters<typeof archive.guardPath>): Result<void> => {
          if (!args[1].endsWith(`${DB}${suffix}`)) return archive.guardPath(...args);
          calls += 1;
          return err('UNTRUSTED_FILE');
        },
      };
      expect(openStore(project, { deadline, archive: guarded })).toEqual(err('UNTRUSTED_FILE'));
      expect(calls).toBe(1);
    }
  });
});
