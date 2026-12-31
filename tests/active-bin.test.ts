import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { activeBin } from './helpers/active-bin.js';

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

  it('refuses a key with no row', () => {
    expect(() => activeBin(folder, 'invented' as 'aider')).toThrow('0 rows for invented');
  });
});
