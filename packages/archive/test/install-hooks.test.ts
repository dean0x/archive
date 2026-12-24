import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { HOOK_EVENTS, INSTALL_HOOKS_MAX, NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { archivePath } from '../src/guards.js';
import { hookEntries } from '../src/install/hook-command.js';
import type { HookSpec } from '../src/install/hook-command.js';
import { install, installHooks, ownedHooks, recordHooks } from '../src/install/install.js';
import { mergeSettings, readSettings, removeSettings } from '../src/install/settings-file.js';
import { checkActiveProject } from '../src/project.js';

let p: ProjectRef;
const folders: string[] = [];
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => {
  rmSync(p.root, { recursive: true });
  for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function entry(): string {
  const folder = join(homedir(), `install-hooks-entry-${folders.length}`);
  mkdirSync(folder, { recursive: true });
  folders.push(folder);
  const file = join(folder, 'bin.js');
  writeFileSync(file, '');
  return file;
}

const recordPath = () => join(p.root, archivePath(NAMES.install));
const readRecord = (): unknown => JSON.parse(readFileSync(recordPath(), 'utf8'));
const specsFor = (node: string, file: string): readonly HookSpec[] => unwrap(hookEntries(p.root, { node, entry: file }));
const commandsOf = (specs: readonly HookSpec[]) => specs.map(({ event, command }) => ({ event, command }));
const NODE = '/usr/local/bin/node';
const NEW_NODE = '/opt/node/bin/node';

function mergeOnly(specs: readonly HookSpec[]): void {
  unwrap(mergeSettings(p, { hooks: specs }));
}

function settingsHooks(): string[] {
  const hooks = readSettings(p.root);
  return Object.values((unwrap(hooks).settings['hooks'] ?? {}) as Record<string, { hooks: { command: string }[] }[]>)
    .flatMap(groups => groups.flatMap(group => group.hooks.map(hook => hook.command)));
}

it('records the exact hook commands next to the old values, and a second record changes no byte', () => {
  const specs = specsFor(NODE, entry());
  mkdirSync(join(p.root, NAMES.claudeDir));
  writeFileSync(recordPath(), '{"autoMemoryEnabled":true}\n', { mode: 0o600 });
  unwrap(install(p));
  expect(recordHooks(p, specs)).toEqual(ok(undefined));
  expect(readRecord()).toEqual({ autoMemoryEnabled: true, hooks: commandsOf(specs) });
  const before = snapshot(p.root);
  expect(recordHooks(p, specs)).toEqual(ok(undefined));
  expect(snapshot(p.root)).toEqual(before);
});

it('keeps the commands of an earlier node binary while the settings hold them, and drops them after they leave', () => {
  const file = entry();
  const first = specsFor(NODE, file);
  const second = specsFor(NEW_NODE, file);
  unwrap(install(p));
  unwrap(recordHooks(p, first));
  mergeOnly(first);
  unwrap(recordHooks(p, second));
  expect(readRecord()).toEqual({ nativeMemoryUntouched: true, hooks: [...commandsOf(first), ...commandsOf(second)] });
  mergeOnly(second);
  // The user removes the entries of the first run. The next record keeps only the entries that still exist.
  unwrap(removeSettings(p, { hooks: first }));
  unwrap(recordHooks(p, second));
  expect(readRecord()).toEqual({ nativeMemoryUntouched: true, hooks: commandsOf(second) });
});

it('replaces recorded commands, keeps foreign commands and preserves the native memory snapshot', () => {
  const file = entry();
  const first = specsFor(NODE, file);
  const next = specsFor(NEW_NODE, file);
  const foreign: HookSpec = { event: 'Stop', command: `'${NODE}' '${file}.other' hook Stop`, timeout: 5 };
  writeFileSync(recordPath(), '{"autoMemoryEnabled":true}\n', { mode: 0o600 });
  unwrap(recordHooks(p, first));
  mergeOnly([...first, foreign]);
  unwrap(installHooks(p, next));
  expect(settingsHooks().sort()).toEqual([...next.map(spec => spec.command), foreign.command].sort());
  expect(readRecord()).toEqual({ autoMemoryEnabled: true, hooks: commandsOf(next) });
});

it('refuses a list of recorded entries that goes over its limit', () => {
  unwrap(install(p));
  const specs: HookSpec[] = Array.from({ length: INSTALL_HOOKS_MAX + 1 }, (_, index) => ({
    event: 'Stop', command: `'/n/${index}' '/e' hook Stop`, timeout: 5,
  }));
  expect(recordHooks(p, specs)).toEqual(err('INPUT_TOO_LARGE'));
  expect(readRecord()).toEqual({ nativeMemoryUntouched: true });
});

it('keeps the previous record and hooks if the replacement cannot be read back', () => {
  const first = specsFor(NODE, entry());
  unwrap(install(p));
  unwrap(installHooks(p, first));
  const before = readFileSync(recordPath());
  const large = Array.from({ length: 20 }, (_, index): HookSpec => ({
    event: 'Stop', command: `'/n/${index}' '/${'x'.repeat(3_500)}' hook Stop`, timeout: 5,
  }));
  expect(installHooks(p, large)).toEqual(err('INPUT_TOO_LARGE'));
  expect(installHooks(p, specsFor(`/${'n'.repeat(4_096)}`, entry()))).toEqual(err('BAD_INPUT'));
  expect(readFileSync(recordPath()).equals(before)).toBe(true);
  expect(settingsHooks().sort()).toEqual(first.map(spec => spec.command).sort());
});

it('gives the recorded entries even when the hook command of this process does not resolve', () => {
  const specs = specsFor(NODE, entry());
  unwrap(install(p));
  unwrap(recordHooks(p, specs));
  mergeOnly(specs);
  const owned = unwrap(ownedHooks(p, { node: NODE, entry: undefined }));
  expect(commandsOf(owned)).toEqual(commandsOf(specs));
});

it('gives the recorded entries and the rebuilt entries of this process, with no repeat', () => {
  const file = entry();
  const recorded = specsFor(NODE, file);
  unwrap(install(p));
  unwrap(recordHooks(p, recorded));
  mergeOnly(recorded);
  const owned = unwrap(ownedHooks(p, { node: NEW_NODE, entry: file }));
  expect(commandsOf(owned)).toEqual([...commandsOf(recorded), ...commandsOf(specsFor(NEW_NODE, file))]);
  expect(commandsOf(unwrap(ownedHooks(p, { node: NODE, entry: file })))).toEqual(commandsOf(recorded));
});

it('falls back to the rebuilt entries when the record holds no hook list, and when there is no record', () => {
  const file = entry();
  const specs = specsFor(NODE, file);
  expect(commandsOf(unwrap(ownedHooks(p, { node: NODE, entry: file })))).toEqual(commandsOf(specs));
  unwrap(install(p));
  expect(commandsOf(unwrap(ownedHooks(p, { node: NODE, entry: file })))).toEqual(commandsOf(specs));
});

it('gives BAD_INPUT when nothing is recorded and the hook command of this process does not resolve', () => {
  unwrap(install(p));
  expect(ownedHooks(p, { node: NODE, entry: undefined })).toEqual(err('BAD_INPUT'));
});

it('gives SETTINGS_UNTRUSTED when only look-alike entries exist, and no entry when none exists', () => {
  const file = entry();
  unwrap(install(p));
  expect(ownedHooks(p, { node: NODE, entry: file }).ok).toBe(true);
  mergeOnly(specsFor(NEW_NODE, file));
  expect(ownedHooks(p, { node: NODE, entry: file })).toEqual(err('SETTINGS_UNTRUSTED'));
  // One owned entry among look-alikes is enough: the owned entry goes and the look-alikes stay foreign.
  mergeOnly(specsFor(NODE, file).slice(0, 1));
  expect(ownedHooks(p, { node: NODE, entry: file }).ok).toBe(true);
  expect(settingsHooks()).toHaveLength(HOOK_EVENTS.length + 1);
});

it('gives the code of an install record that fails its checks, before it looks at the settings', () => {
  const file = entry();
  unwrap(install(p));
  writeFileSync(recordPath(), '{"hooks":"Stop"}\n', { mode: 0o600 });
  expect(ownedHooks(p, { node: NODE, entry: file })).toEqual(err('UNTRUSTED_FILE'));
});
