import { chmodSync, existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err, ok } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { envWithoutClaude, installFakeClaude } from '../../../tests/helpers/fake-claude.js';
import type { FakeClaude } from '../../../tests/helpers/fake-claude.js';
import { mcpState, registerMcp, removeMcp } from '../src/install/mcp-register.js';

let root: string;
let fake: FakeClaude;
beforeEach(() => {
  root = emptyRoot(false);
  fake = installFakeClaude();
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  fake.dispose();
});

// Any regular file outside the project root can stand for the cli entry.
const ENTRY = fileURLToPath(import.meta.url);
const source = { node: process.execPath, entry: ENTRY };
const NAME = NAMES.mcpServer;
const OURS = { command: process.execPath, args: [ENTRY, 'mcp'] };
const options = () => ({ env: fake.env });
const verbs = () => fake.calls().map(call => call.argv.slice(0, 2).join(' '));

describe('registerMcp', () => {
  it('adds the server to the local scope by argv with the working folder at the project root', () => {
    expect(registerMcp(root, source, options())).toBe('registered');
    expect(fake.calls().map(call => call.argv)).toEqual([
      ['mcp', 'get', NAME],
      ['mcp', 'add', '--scope', 'local', NAME, '--', process.execPath, ENTRY, 'mcp'],
    ]);
    expect(fake.calls().every(call => call.cwd === root)).toBe(true);
    expect(fake.entries(root)[NAME]).toMatchObject(OURS);
  });

  it('starts the child with the internal flag and writes no .mcp.json and no approval key', () => {
    registerMcp(root, source, options());
    expect(fake.calls().every(call => call.internal === '1')).toBe(true);
    expect(existsSync(join(root, '.mcp.json'))).toBe(false);
    expect(existsSync(join(root, NAMES.claudeDir))).toBe(false);
  });

  it('adds nothing when the entry is ours already', () => {
    registerMcp(root, source, options());
    expect(registerMcp(root, source, options())).toBe('registered');
    expect(verbs()).toEqual(['mcp get', 'mcp add', 'mcp get']);
  });

  it.each([
    ['a command that is not an absolute path', { command: 'node', args: [ENTRY, 'mcp'] }],
    ['another entry', { command: process.execPath, args: ['/other/bin.js', 'mcp'] }],
    ['an extra argument', { command: process.execPath, args: [ENTRY, 'mcp', '--debug'] }],
    ['an environment variable', { ...OURS, env: { NODE_OPTIONS: '--require /tmp/x.js' } }],
    ['another scope', { ...OURS, scope: 'project' as const }],
  ])('keeps an entry with our name and %s, and reports it as foreign', (_label, entry) => {
    fake.seed(root, NAME, entry);
    expect(registerMcp(root, source, options())).toBe('foreign');
    expect(verbs()).toEqual(['mcp get']);
    expect(fake.entries(root)[NAME]).toMatchObject({ command: entry.command, args: entry.args });
  });
});

describe('removeMcp', () => {
  it('removes the entry that is ours, from the local scope and by argv', () => {
    registerMcp(root, source, options());
    expect(removeMcp(root, source, options())).toEqual(ok('removed'));
    expect(fake.calls().at(-1)).toMatchObject({ argv: ['mcp', 'remove', NAME, '-s', 'local'], cwd: root });
    expect(fake.entries(root)).toEqual({});
  });

  it('keeps an entry whose entry file was replaced and says it is foreign', () => {
    registerMcp(root, source, options());
    fake.seed(root, NAME, { command: process.execPath, args: ['/other/bin.js', 'mcp'] });
    expect(removeMcp(root, source, options())).toEqual(ok('foreign'));
    expect(verbs().filter(verb => verb === 'mcp remove')).toEqual([]);
    expect(fake.entries(root)[NAME]).toMatchObject({ args: ['/other/bin.js', 'mcp'] });
  });

  it('removes the entry that names our entry file with an older Node path', () => {
    fake.seed(root, NAME, { command: '/older/bin/node', args: [ENTRY, 'mcp'] });
    expect(removeMcp(root, source, options())).toEqual(ok('removed'));
    expect(fake.entries(root)).toEqual({});
  });

  it('removes nothing when no entry exists', () => {
    expect(removeMcp(root, source, options())).toEqual(ok('absent'));
    expect(verbs()).toEqual(['mcp get']);
  });

  it('gives IO_ERROR when claude cannot remove our own entry, and keeps the entry', () => {
    registerMcp(root, source, options());
    fake.mode({ removeFails: true });
    expect(removeMcp(root, source, options())).toEqual(err('IO_ERROR'));
    expect(fake.entries(root)[NAME]).toMatchObject(OURS);
  });

  it('leaves everything alone when the command of this process does not resolve', () => {
    registerMcp(root, source, options());
    expect(removeMcp(root, { node: process.execPath, entry: undefined }, options())).toEqual(ok('unavailable'));
    expect(verbs()).toEqual(['mcp get', 'mcp add']);
  });
});

describe('without a usable claude', () => {
  it('reports a missing binary and writes nothing', () => {
    const env = envWithoutClaude();
    expect(registerMcp(root, source, { env })).toBe('unavailable');
    expect(removeMcp(root, source, { env })).toEqual(ok('unavailable'));
    expect(mcpState(root, source, { env })).toBe('unavailable');
    expect(existsSync(join(root, '.mcp.json'))).toBe(false);
    expect(existsSync(join(root, NAMES.claudeDir))).toBe(false);
  });

  it('reports an add that failed as absent', () => {
    fake.mode({ addFails: true });
    expect(registerMcp(root, source, options())).toBe('absent');
    expect(verbs()).toEqual(['mcp get', 'mcp add']);
    expect(fake.entries(root)).toEqual({});
  });

  it('reports a get and an add that both failed as unavailable', () => {
    fake.mode({ getFails: true, addFails: true });
    expect(registerMcp(root, source, options())).toBe('unavailable');
  });

  it('stops a claude that never answers and reports unavailable', () => {
    fake.mode({ hang: true });
    expect(registerMcp(root, source, { env: fake.env, timeoutMs: 300 })).toBe('unavailable');
  });
});

describe('mcpState', () => {
  it('reads the state without changing anything', () => {
    expect(mcpState(root, source, options())).toBe('absent');
    registerMcp(root, source, options());
    expect(mcpState(root, source, options())).toBe('registered');
    fake.seed(root, NAME, { command: '/usr/bin/true', args: [] });
    expect(mcpState(root, source, options())).toBe('foreign');
    expect(verbs().filter(verb => verb !== 'mcp get').length).toBe(1);
  });

  it('reads the real not-found sentence as absent, with or without other servers configured', () => {
    expect(mcpState(root, source, options())).toBe('absent');
    fake.seed(root, 'other', { command: '/usr/bin/true', args: [] });
    expect(mcpState(root, source, options())).toBe('absent');
  });

  it('reads an unknown failure of get as unavailable', () => {
    fake.mode({ getFails: true });
    expect(mcpState(root, source, options())).toBe('unavailable');
  });
});

describe('the lookup of claude', () => {
  /** A `claude` that leaves a marker file when it runs. */
  function plantMarker(folder: string, marker: string): void {
    mkdirSync(folder, { recursive: true });
    const file = join(folder, 'claude');
    writeFileSync(file, `#!/bin/sh\n: > '${marker}'\nexit 1\n`);
    chmodSync(file, 0o755);
  }

  it('never runs a claude from a PATH entry inside the project root or a relative PATH entry', () => {
    const marker = join(root, 'ran.marker');
    plantMarker(join(root, 'node_modules', '.bin'), marker);
    plantMarker(root, marker);
    const path = [join(root, 'node_modules', '.bin'), '.', '', fake.dir].join(delimiter);
    expect(registerMcp(root, source, { env: { ...fake.env, PATH: path } })).toBe('registered');
    expect(existsSync(marker)).toBe(false);
  });
});
