import { chmodSync, linkSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as archive from '@internal/archive';
import { NAMES, err } from '@internal/contract';
import { afterEach, expect, it, vi } from 'vitest';
import { emptyRoot, initializedRoot, PROJECT_ID } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { CONTEXT_FRAME } from '../src/core/render.js';
import { runNotes } from '../src/shell/notes.js';
import { makeFormat1 } from './fixtures/schema-v1.js';


vi.mock('@internal/archive', { spy: true });

const bin = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));
const NONE = '(none)';
const REFUSED = '(none: the notes could not be read - run archive doctor)';
const NOTE_ID = 'garden-000000000027';
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) {
    chmodSync(join(root, NAMES.gitDir), 0o700);
    rmSync(root, { recursive: true });
  }
});

function project(): string {
  const root = initializedRoot(true);
  roots.push(root);
  return root;
}

function ledger(root: string, text: string, dir = 'curation', name = 'decisions.md'): string {
  const folder = join(root, '.devflow', dir);
  mkdirSync(folder, { recursive: true });
  const path = join(folder, name);
  writeFileSync(path, text);
  return path;
}

function renderIndex(root: string, version: 2 | 3 = 2, hasStore = false): void {
  const dir = join(root, NAMES.dataDir, NAMES.curationDir);
  if (!hasStore) mkdirSync(dir, { mode: 0o700 });
  writeFileSync(join(dir, 'index.json'), JSON.stringify({
    v: version, project: PROJECT_ID, generation: 1, revision: 1,
    text: `${CONTEXT_FRAME}lesson: Water the seedlings`,
    items: [{ id: NOTE_ID, title: 'Garden 027', body: 'Use a watering can.', why: 'Protect the roots.' }],
  }), { mode: 0o600 });
}

function invokeNotes(root: string, args: readonly string[], consent?: string) {
  return spawnWithStdin(process.execPath, ['--no-experimental-sqlite', bin, 'notes', ...args], {
    input: '', cwd: root, env: { ...process.env, [NAMES.consentFileEnv]: consent },
  });
}

function notes(root: string, args: readonly string[] = [], consent?: string): string {
  const result = invokeNotes(root, args, consent);
  if (result.kind !== 'clean') throw new Error(result.kind);
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
  expect(result.stdout.startsWith(CONTEXT_FRAME)).toBe(true);
  return result.stdout.slice(CONTEXT_FRAME.length).trimEnd();
}

it('finds words in both old row formats and numbers in both sources', () => {
  const root = project();
  ledger(root, '## ADR-027: Water schedule\n\n- **Decision**: Inspect seedlings first.\n');
  ledger(root, '## PF-027: Wet soil\n\n- **Scope**: `garden/*`\n- **Rule**: Inspect seedlings first.\n', 'curation', 'pitfalls.md');
  renderIndex(root);
  expect(notes(root, ['inspect'])).toMatch(/ADR-027[^\n]+\nPF-027[^\n]*garden\/\*/u);
  expect(notes(root, ['027'])).toEqual(expect.stringContaining(NOTE_ID));
  expect(notes(root, ['027'])).toEqual(expect.stringContaining('ADR-027'));
  expect(notes(root, ['watering'])).toEqual(expect.stringContaining(NOTE_ID));
});

it('prints full text from the older folder and stops at the next level-two heading', () => {
  const root = project();
  ledger(root, '## ADR-003: Windows\n\n- **Decision**: Open the window.\n### Reason\nFresh air.\n\n## Inactive\n| ADR-004 | Retired |\n', 'learning');
  expect(notes(root, ['fresh'])).toContain('ADR-003');
  expect(notes(root, ['--full', 'ADR-003'])).toBe('## ADR-003: Windows\n\n- **Decision**: Open the window.\n### Reason\nFresh air.');
  expect(notes(root, ['retired'])).toBe(NONE);
});

it('prefers the main checkout and falls back to the current checkout when the main ledger is absent', () => {
  const root = project();
  runGit(root, ['commit', '--allow-empty', '-m', 'Fixture']);
  const other = join(root, 'linked');
  runGit(root, ['worktree', 'add', '--detach', other]);
  ledger(other, '## PF-019: Current checkout\n');
  expect(notes(other)).toContain('Current checkout');
  ledger(root, '## PF-019: Main checkout\n', 'learning');
  expect(notes(other)).not.toContain('Current checkout');
  expect(notes(other)).toContain('Main checkout');
});

it('ranks distinct words first, then matches in the title, scope and body', () => {
  const root = project();
  ledger(root, [
    '## ADR-001: One\n- **Decision**: Apple apple apple carrot.',
    '## ADR-002: Apple only',
    '## ADR-003: Two\n- **Area**: apple',
    '## ADR-004: Three\n- **Decision**: Apple.',
  ].join('\n'));
  expect(notes(root, ['apple', 'apple', 'carrot']).match(/ADR-\d+/gu)).toEqual(['ADR-001', 'ADR-002', 'ADR-003', 'ADR-004']);
});

it('limits the list to the best lines and tells the reader the total and how to see more', () => {
  const root = project();
  const rows = Array.from({ length: 104 }, (_, i) => `## ADR-${i + 1}: Sample ${'x'.repeat(100)}\n- **Decision**: Apple.`);
  ledger(root, [...rows, '## ADR-105: Apple in the title'].join('\n'));
  const result = notes(root, ['apple']);
  expect(result.length + CONTEXT_FRAME.length + 1).toBeLessThanOrEqual(8_000);
  expect(result.startsWith('ADR-105')).toBe(true);
  expect(result).toMatch(/105[^\n]*\n[^\n]*archive notes --full/u);
});

it('prints at most eight full entries and names each omitted id', () => {
  const root = project();
  const ids = Array.from({ length: 10 }, (_, i) => `ADR-${i + 1}`);
  ledger(root, ids.map(id => `## ${id}: Item\n- **Decision**: Keep the path.`).join('\n'));
  const result = notes(root, ['--full', ...ids]);
  expect(result.match(/^## ADR-/gmu)).toHaveLength(8);
  expect(result).toMatch(/ADR-9.*ADR-10/u);
});

it('names full entries that cannot fit and prints a complete entry that does fit', () => {
  const root = project();
  ledger(root, `## ADR-2: Large\n${'x'.repeat(24_000)}\n## ADR-3: Small\n`);
  renderIndex(root);
  const result = notes(root, ['--full', 'ADR-2', NOTE_ID, 'ADR-3']);
  expect(result.length + CONTEXT_FRAME.length + 1).toBeLessThanOrEqual(24_000);
  expect(result).not.toContain('## ADR-2');
  expect(result).toContain('ADR-2');
  expect(result).toContain('## ADR-3: Small');
  expect(result).toContain('lesson: Water the seedlings');
  expect(result).toContain('Protect the roots.');
});

it('gives no notes when there is no store or no managed consent', () => {
  const empty = emptyRoot(true);
  roots.push(empty);
  expect(notes(empty)).toBe(NONE);
  const root = project();
  ledger(root, '## ADR-012: A sample note\n');
  renderIndex(root);
  expect(invokeNotes(root, [], '')).toMatchObject({ kind: 'clean', stdout: `${CONTEXT_FRAME}${NONE}\n`, stderr: UNKNOWN_PATH });
  const consent = join(root, 'consent.json');
  writeConsent(root, consent, 'on');
  expect(notes(root, [], consent)).toContain('ADR-012');
});

function writeConsent(root: string, path: string, state: 'on' | 'off'): void {
  writeFileSync(path, JSON.stringify({
    v: 1, all: true, bundle: 'fixture', projects: {
      [join(root, NAMES.gitDir)]: { state, id: 'abcdefghijklmnop', at: '2000-01-01T00:00:00.000Z' },
    },
  }), { mode: 0o600 });
}

const NO_CONSENT = 'Notes need a readable consent file with current project consent.\n';
const UNKNOWN_PATH = 'The consent file path is not known.\n';
const INVALID_PATH = 'The consent file path is not absolute.\n';
const BAD_RECORD = 'The project record could not be read.\n';
const SAMPLE_NOTE = '## ADR-012: A sample note\n';

it.each([
  ['recorded yes', 'on', 'absent', SAMPLE_NOTE, ''],
  ['recorded off', 'off', 'absent', `${NONE}\n`, NO_CONSENT],
  ['no path', 'no path', 'absent', `${NONE}\n`, UNKNOWN_PATH],
  ['relative recorded path', 'relative', 'absent', `${REFUSED}\n`, BAD_RECORD],
  ['missing file', 'missing file', 'absent', `${NONE}\n`, NO_CONSENT],
  ['empty variable', 'on', 'empty', `${NONE}\n`, UNKNOWN_PATH],
  ['relative variable', 'on', 'relative', `${NONE}\n`, INVALID_PATH],
  ['variable yes overrides recorded off', 'off', 'on', SAMPLE_NOTE, ''],
  ['variable off overrides recorded yes', 'on', 'off', `${NONE}\n`, NO_CONSENT],
  ['damaged common record', 'damaged', 'absent', `${NONE}\n`, BAD_RECORD],
  ['untrusted record', 'untrusted', 'absent', `${REFUSED}\n`, BAD_RECORD],
] as const)('checks managed consent with %s', (_name, saved, override, stdout, stderr) => {
  const root = project();
  ledger(root, SAMPLE_NOTE);
  const legacy = join(root, NAMES.dataDir);
  const store = saved === 'damaged' ? join(root, NAMES.gitDir, NAMES.gitStoreDir) : legacy;
  if (store !== legacy) renameSync(legacy, store);
  const marker = join(store, NAMES.project);
  const consent_file = saved === 'relative' ? 'relative.json' : join(root, 'consent.json');
  writeFileSync(marker, saved === 'damaged' ? '{' : JSON.stringify({ ...JSON.parse(readFileSync(marker, 'utf8')), managed: true,
    ...(saved === 'no path' ? {} : { consent_file }) }));
  if (saved === 'untrusted') chmodSync(marker, 0o644);
  if (saved === 'on' || saved === 'off') writeConsent(root, consent_file, saved);
  let env: string | undefined;
  if (override === 'empty') env = '';
  if (override === 'relative') env = 'relative.json';
  if (override === 'on' || override === 'off') {
    env = join(root, 'other-consent.json');
    writeConsent(root, env, override);
  }

  expect(invokeNotes(root, ['--full', 'ADR-012'], env)).toMatchObject({
    kind: 'clean', status: 0, stdout: `${CONTEXT_FRAME}${stdout}`, stderr,
  });
});

it('shows no notes from a folder without Git or its subfolder', () => {
  const root = initializedRoot(false);
  const sub = join(root, 'sub');
  try {
    mkdirSync(sub);
    expect(notes(root)).toBe(NONE);
    expect(notes(sub)).toBe(NONE);
  } finally {
    rmSync(root, { recursive: true });
  }
});

it('does not read into a tracked ledger folder', () => {
  const root = project();
  ledger(root, '## ADR-012: A sample note\n');
  ledger(root, 'Tracked marker\n', 'curation', 'marker');
  runGit(root, ['add', '--force', '.devflow/curation/marker']);
  expect(notes(root)).toBe(NONE);
});

it('does not show a ledger when Git tracks its folder under another case', () => {
  const root = project();
  const text = '## ADR-012: A sample note\n';
  mkdirSync(join(root, '.Devflow', 'curation'), { recursive: true });
  writeFileSync(join(root, '.Devflow', 'curation', 'decisions.md'), text);
  runGit(root, ['add', '--force', '.Devflow/curation/decisions.md']);
  // Give the reader the same path on disks that keep the two spellings apart.
  ledger(root, text);
  expect(notes(root)).toBe(NONE);
});

it('leaves out old entries that the scan cannot clear', () => {
  const root = project();
  const fixture = ['SERVICE_', 'TOKEN=', 'abc123', 'def456'].join('');
  ledger(root, [
    '## ADR-042: A clean note',
    '## ADR-043: A private note', fixture,
    '## ADR-044: A long note', 'x'.repeat(64 * 1024),
  ].join('\n'));
  renderIndex(root);
  const list = notes(root);
  expect(list).toContain('ADR-042');
  expect(list).toContain(NOTE_ID);
  expect.soft(list).not.toContain('ADR-043');
  expect.soft(list).not.toContain('ADR-044');
  expect(notes(root, ['--full', 'ADR-043']).startsWith('(none)\n')).toBe(true);
});

it('shows only active notes when the scan does not load', async () => {
  const root = project();
  ledger(root, '## ADR-042: A sample note\n');
  renderIndex(root);
  vi.mocked(archive.loadSecretScan).mockResolvedValueOnce(err('INTERNAL'));

  const result = await runNotes([], { cwd: root, env: {} });

  expect(result).toMatchObject({ ok: true, value: expect.stringContaining(NOTE_ID) });
  expect(result).toMatchObject({ ok: true, value: expect.not.stringContaining('ADR-042') });
});

it.each(['link', 'folder link', 'hard link', 'unreadable', 'oversize', 'invalid UTF-8'])('refuses a ledger with %s', kind => {
  const root = project();
  const path = ledger(root, '## ADR-042: A sample note\n');
  const other = join(root, 'target');
  if (kind === 'folder link') {
    rmSync(join(root, '.devflow', 'curation'), { recursive: true });
    symlinkSync(root, join(root, '.devflow', 'curation'));
  } else if (kind === 'link') {
    rmSync(path);
    symlinkSync(other, path);
  } else if (kind === 'hard link') linkSync(path, other);
  else if (kind === 'unreadable') chmodSync(path, 0);
  else if (kind === 'oversize') writeFileSync(path, 'x'.repeat(1024 * 1024 + 1));
  else writeFileSync(path, Buffer.from([255]));
  expect(notes(root)).toBe(REFUSED);
});

it('removes control characters in short and full output', () => {
  const root = project();
  ledger(root, '## ADR-042: Gre\u0000en\u001b leaf\r\n- **Scope**: Ga\u202Erden\r\n- **Decision**: Va\u007Flue.\r\n');
  expect(notes(root, ['green'])).toMatch(/Green leaf.*Garden/u);
  expect(notes(root, ['--full', 'ADR-042'])).toContain('Value.');
});

it('reads notes from a read-only common folder without adding files, also on error', () => {
  const root = project();
  const path = ledger(root, '## ADR-042: A sample note\n');
  renderIndex(root);
  const common = join(root, NAMES.gitDir);
  renameSync(join(root, NAMES.dataDir), join(common, NAMES.gitStoreDir));
  const before = readdirSync(common, { recursive: true }).sort();
  chmodSync(common, 0o500);
  expect(notes(root)).toContain(NOTE_ID);
  chmodSync(path, 0);
  expect(notes(root)).toBe(REFUSED);
  expect(readdirSync(common, { recursive: true }).sort()).toEqual(before);
});

it('refuses the ledger when Git cannot establish whether it is tracked', () => {
  const root = project();
  ledger(root, '## ADR-042: A sample note\n');
  const common = join(root, NAMES.gitDir);
  renameSync(join(root, NAMES.dataDir), join(common, NAMES.gitStoreDir));
  writeFileSync(join(common, 'index'), 'Not a Git index');
  expect(notes(root)).toBe(REFUSED);
});

it.each([2, 3] as const)('searches active notes from index version %i without a store write', async version => {
  const root = project();
  const dir = join(root, NAMES.dataDir, NAMES.curationDir);
  makeFormat1(dir, PROJECT_ID);
  renderIndex(root, version, true);
  const path = join(dir, 'curation.db');
  const before = readFileSync(path);

  expect(await runNotes(['watering'], { cwd: root, env: {} })).toMatchObject({
    ok: true, value: expect.stringContaining(NOTE_ID),
  });
  expect(readFileSync(path).equals(before)).toBe(true);
});
