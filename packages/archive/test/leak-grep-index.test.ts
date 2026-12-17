import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { queue, runWorkerOk, sourceFolderFor, turn, writeSession } from '../../../tests/helpers/worker-fixture.js';
import { checkActiveProject } from '../src/project.js';
import { search } from '../src/recall/engine.js';
import { createRedactionRunner } from '../src/redact/runner.js';
import { readState } from '../src/store/state.js';
import { brokenEntries, entriesFor, leaksIn, leaksOf } from './fixtures/leak-fixture.js';

// The commands run from the built bin, and the worker thread runs from the built package: run `npm run build` first.
const bin = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));
const workerEntry = new URL('../dist/redact/worker-entry.js', import.meta.url);

/** One word that only the second session holds. It is no secret: a search for it stands for any text of a forgotten session. */
const MARKER = ['quokka', 'lantern', '7731'].join('');
/** The entry numbers of the second session start here, so none of its ids matches an entry of the first session. */
const OTHER_FIRST_ENTRY = 50_000;

let p: ProjectRef;

const archiveFolder = (): string => join(p.root, NAMES.dataDir, NAMES.archiveDir);
const dataFolder = (): string => join(p.root, NAMES.dataDir);

/** Every index generation, its journal, wal and shm file, and every staging file of the archive folder. */
function indexFiles(): string[] {
  return readdirSync(archiveFolder())
    .filter(name => name.startsWith(NAMES.indexPrefix) || name.endsWith(NAMES.stagingSuffix))
    .map(name => join(archiveFolder(), name));
}

const generations = (): string[] => indexFiles().filter(path => path.endsWith(NAMES.databaseSuffix));
const bytesOf = (paths: readonly string[]): Buffer[] => paths.map(path => readFileSync(path));
const holdsMarker = (paths: readonly string[]): boolean => bytesOf(paths).some(bytes => bytes.includes(MARKER));

function filesHolding(folder: string, word: string): string[] {
  return readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => join(entry.parentPath, entry.name))
    .filter(path => readFileSync(path).includes(word));
}

/** Run the built bin in the project folder, as a user does. It is the only place where the default runner file exists. */
function cli(...args: string[]) {
  const outcome = spawnWithStdin(process.execPath, [bin, ...args], { input: '', cwd: p.root });
  if (outcome.kind === 'harness-error') throw outcome.error;
  return outcome;
}

beforeAll(async () => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  const folder = sourceFolderFor(p.root);
  writeSession(p.root, SESSION, [...entriesFor(p.root).entries, ...brokenEntries()], folder);
  writeSession(p.root, OTHER_SESSION, turn(p.root, OTHER_FIRST_ENTRY, `question ${MARKER}`, `answer ${MARKER}`), folder);
  queue(p, 'Stop', SESSION);
  queue(p, 'Stop', OTHER_SESSION);
  // The real runner: its worker thread holds the rules that the synchronous scan leaves out.
  const runner = createRedactionRunner(workerEntry);
  try {
    await runWorkerOk(p, { runner });
  } finally {
    runner.close();
  }
}, 60_000);
afterAll(() => { rmSync(p.root, { recursive: true }); });

it('holds the stored text of both sessions in its index files, so that an empty leak list means redaction', () => {
  expect(generations()).toHaveLength(1);
  expect(holdsMarker(generations())).toBe(true);
  expect(unwrap(search(p, { query: MARKER }))).toContain(MARKER);
});

it('leaves no raw value in any index generation, journal or staging file after the capture', () => {
  expect(leaksOf(bytesOf(indexFiles()))).toEqual([]);
  expect(leaksIn(archiveFolder())).toEqual([]);
});

it('prints no raw value from recall search or show, and still finds the redacted text', () => {
  const found = cli('recall', 'search', '--limit', '8', 'Use');
  const shown = cli('recall', 'show', `${SESSION.slice(0, 8)}#40`, '--context', '20');
  for (const run of [found, shown]) expect(run).toMatchObject({ kind: 'clean', stderr: '' });
  expect(found.stdout).toContain('<recalled-text>');
  expect(shown.stdout).toContain('<recalled-text>');
  expect(leaksOf([Buffer.from(found.stdout), Buffer.from(shown.stdout)])).toEqual([]);
});

it('leaves no raw value in the next generation after a reindex, and removes the old one', () => {
  const before = unwrap(readState(p)).index_gen;
  expect(cli('reindex')).toMatchObject({ kind: 'clean', stdout: 'reindexed\n', stderr: '' });
  expect(unwrap(readState(p)).index_gen).toBe(before + 1);
  expect(generations().map(path => path.slice(archiveFolder().length + 1))).toEqual([`${NAMES.indexPrefix}${before + 1}${NAMES.databaseSuffix}`]);
  expect(holdsMarker(generations())).toBe(true);
  expect(leaksOf(bytesOf(indexFiles()))).toEqual([]);
  expect(leaksIn(archiveFolder())).toEqual([]);
});

it('leaves no word of a forgotten session in any index generation, journal or staging file', () => {
  expect(filesHolding(dataFolder(), MARKER).length).toBeGreaterThan(0);
  const forgot = cli('forget', OTHER_SESSION);
  expect(forgot).toMatchObject({ kind: 'clean', stderr: '' });
  expect(forgot.stdout).toContain('forgot 1 session');
  expect(unwrap(search(p, { query: MARKER }))).toBe('No results.');
  expect(filesHolding(dataFolder(), MARKER)).toEqual([]);
  expect(holdsMarker(indexFiles())).toBe(false);
  // The other session stays searchable, and nothing raw reached the new generation.
  expect(unwrap(search(p, { query: 'Use' }))).toContain('<recalled-text>');
  expect(leaksOf(bytesOf(indexFiles()))).toEqual([]);
  expect(leaksIn(dataFolder())).toEqual([]);
});
