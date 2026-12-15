import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOOK_EVENTS, err } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import {
  HOOK_TIMEOUT_SECONDS, hookCommand, hookSpecs, isNearMatch, resolveHookParts, shellQuote,
} from '../src/install/hook-command.js';

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

function root(): string {
  const path = emptyRoot();
  roots.push(path);
  return path;
}

/** A cli entry file outside every project root, in its own folder under the test home. */
function entryIn(...parts: string[]): string {
  const base = mkdtempSync(join(homedir(), 'entry-'));
  roots.push(base);
  const folder = join(base, ...parts);
  mkdirSync(folder, { recursive: true });
  const file = join(folder, 'bin.js');
  writeFileSync(file, '');
  return file;
}

it('builds the canonical single-quoted command with a timeout for each of the six events', () => {
  const entry = entryIn('cli', 'dist');
  const parts = resolveHookParts(root(), { node: '/usr/local/bin/node', entry });
  if (!parts.ok) throw new Error(parts.error.code);
  const specs = hookSpecs(parts.value);
  expect(specs.map(spec => spec.event)).toEqual([...HOOK_EVENTS]);
  for (const spec of specs) {
    expect(spec.command).toBe(`'/usr/local/bin/node' '${parts.value.entry}' hook ${spec.event}`);
    expect(spec.timeout).toBe(HOOK_TIMEOUT_SECONDS);
  }
});

it('quotes a single quote inside a path as quote, backslash, quote, quote', () => {
  expect(shellQuote("/a/it's")).toBe("'/a/it'\\''s'");
  expect(hookCommand({ node: "/n'ode", entry: '/e/bin.js' }, 'Stop')).toBe("'/n'\\''ode' '/e/bin.js' hook Stop");
});

it('resolves the entry to a real path, so a link cannot change what a hook runs', () => {
  const entry = entryIn('real');
  const folder = mkdtempSync(join(homedir(), 'link-'));
  roots.push(folder);
  const link = join(folder, 'bin.js');
  symlinkSync(entry, link);
  const parts = resolveHookParts(root(), { node: '/usr/local/bin/node', entry: link });
  expect(parts.ok && parts.value.entry).toBe(realpathSync(entry));
});

it('refuses an entry in an npx cache', () => {
  const entry = entryIn('.npm', '_npx', 'abc123', 'node_modules', 'dist');
  expect(resolveHookParts(root(), { node: '/usr/local/bin/node', entry })).toEqual(err('BAD_INPUT'));
});

it('refuses an entry inside the project root', () => {
  const project = root();
  mkdirSync(join(project, 'dist'));
  const entry = join(project, 'dist', 'bin.js');
  writeFileSync(entry, '');
  expect(resolveHookParts(project, { node: '/usr/local/bin/node', entry })).toEqual(err('BAD_INPUT'));
});

it('refuses control characters in the node path, the entry path and a missing or relative entry', () => {
  const entry = entryIn('ok');
  const project = root();
  expect(resolveHookParts(project, { node: '/usr/local/bin/no\nde', entry })).toEqual(err('BAD_INPUT'));
  expect(resolveHookParts(project, { node: '/usr/local/bin/node', entry: undefined })).toEqual(err('BAD_INPUT'));
  expect(resolveHookParts(project, { node: '/usr/local/bin/node', entry: 'bin.js' })).toEqual(err('BAD_INPUT'));
  expect(resolveHookParts(project, { node: 'node', entry })).toEqual(err('BAD_INPUT'));
  const folder = join(mkdtempSync(join(homedir(), 'ctl-')), 'a\tb');
  roots.push(join(folder, '..'));
  mkdirSync(folder);
  const tabbed = join(folder, 'bin.js');
  writeFileSync(tabbed, '');
  expect(resolveHookParts(project, { node: '/usr/local/bin/node', entry: tabbed })).toEqual(err('BAD_INPUT'));
});

it('treats only the exact canonical string as the module command and reports a near match', () => {
  const parts = { node: '/usr/local/bin/node', entry: '/opt/archive/bin.js' };
  const exact = hookCommand(parts, 'Stop');
  expect(isNearMatch(exact, parts, 'Stop')).toBe(false);
  expect(isNearMatch(`${exact} --extra`, parts, 'Stop')).toBe(true);
  expect(isNearMatch(`/usr/local/bin/node /opt/archive/bin.js hook Stop`, parts, 'Stop')).toBe(true);
  expect(isNearMatch('echo something else', parts, 'Stop')).toBe(false);
});
