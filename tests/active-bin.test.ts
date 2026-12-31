import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AGENT_TABLE } from '../packages/archive/src/agents/table.js';
import { activeBin, activeBinFrom } from './helpers/active-bin.js';

/** The rows of the table of a built bin that are active. */
const activeRows = (bin: string): string[] => readdirSync(dirname(bin))
  .filter(name => name.endsWith('.js'))
  .flatMap(name => [...readFileSync(join(dirname(bin), name), 'utf8')
    .matchAll(/key: "([a-z-]+)",(?:(?!key: ")[\s\S])*?active: true/gu)].map(found => String(found[1])));

describe('a copy of the built bin with agents active', () => {
  let folder = '';
  beforeEach(() => { folder = mkdtempSync(join(tmpdir(), 'archive-bin-')); });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('has exactly Claude Code and the named rows active, also a row that is active already', () => {
    expect(activeRows(activeBin(folder, 'claude-code', 'aider'))).toEqual(['claude-code', 'aider']);
    // A copy of the copy: each row is set, so what was active before goes.
    expect(activeRows(activeBin(folder, 'crush'))).toEqual(['claude-code', 'crush']);
  });

  it('keeps no file of an older build in the folder', () => {
    const dist = dirname(activeBin(folder));
    writeFileSync(join(dist, 'chunk-OLD.js'), 'var AGENT_TABLE = [{ key: "claude-code", active: true }];\n');
    activeBin(folder);
    expect(existsSync(join(dist, 'chunk-OLD.js'))).toBe(false);
  });

  it('refuses a key with no row', () => {
    expect(() => activeBin(folder, 'invented' as 'aider')).toThrow('0 rows for invented');
  });
});

describe('the age of the built bin', () => {
  let folder = '';
  let packages = '';
  const BUILT = new Date('2030-01-02T12:00:00.000Z');
  const BEFORE = new Date('2030-01-02T11:00:00.000Z');
  const AFTER = new Date('2030-01-02T13:00:00.000Z');
  const put = (path: string, text: string, at: Date): void => {
    const file = join(packages, path);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, text);
    utimesSync(file, at, at);
  };
  const copy = (): string => activeBinFrom(packages, join(folder, 'copy'));

  // A packages folder of its own, so that no source file of this repository changes.
  beforeEach(() => {
    folder = mkdtempSync(join(tmpdir(), 'archive-bin-'));
    packages = join(folder, 'packages');
    put('cli/package.json', '{}', BEFORE);
    put('cli/dist/bin.js', AGENT_TABLE.map(row => `{ key: "${row.key}", active: false },\n`).join(''), BUILT);
    put('cli/src/bin.ts', '', BEFORE);
    put('archive/src/agents/table.ts', '', BEFORE);
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  it('copies a build that is newer than each source file, also with another new file beside one', () => {
    put('archive/src/.DS_Store', '', AFTER);
    expect(existsSync(copy())).toBe(true);
  });

  it.each(['cli/src/bin.ts', 'archive/src/agents/table.ts'])('stops when %s is newer than the build', source => {
    put(source, '', AFTER);
    expect(copy).toThrow(`${source} is newer than the built bin. Run \`npm run build\` first.`);
  });

  it('stops with no build', () => {
    rmSync(join(packages, 'cli', 'dist'), { recursive: true });
    expect(copy).toThrow('There is no built bin. Run `npm run build` first.');
  });
});
