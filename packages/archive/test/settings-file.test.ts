import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, err } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { checkActiveProject } from '../src/project.js';
import { HOOK_TIMEOUT_SECONDS } from '../src/install/hook-command.js';
import type { HookSpec } from '../src/install/hook-command.js';
import { mergeSettings, readSettings, removeSettings, settingsFile } from '../src/install/settings-file.js';

const replaceChild = fileURLToPath(new URL('../../../tests/helpers/replace-file-child.ts', import.meta.url));
const stop: HookSpec = { event: 'Stop', command: "'/n/node' '/e/bin.js' hook Stop", timeout: HOOK_TIMEOUT_SECONDS };
const start: HookSpec = { event: 'SessionStart', command: "'/n/node' '/e/bin.js' hook SessionStart", timeout: HOOK_TIMEOUT_SECONDS };
const KEYS = { autoMemoryEnabled: false, autoDreamEnabled: false };

let p: ProjectRef;
let file: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  file = join(p.root, NAMES.claudeDir, NAMES.settingsLocal);
});
afterEach(() => rmSync(p.root, { recursive: true }));

function plant(text: string | Buffer, mode = 0o600): void {
  mkdirSync(join(p.root, NAMES.claudeDir), { recursive: true });
  writeFileSync(file, text, { mode });
  chmodSync(file, mode);
}

const onDisk = () => readFileSync(file, 'utf8');

it('exports the one writer with a merge and a remove', () => {
  expect(Object.keys(settingsFile).sort()).toEqual(['merge', 'remove']);
});

it('creates the folder and the file when both are absent, and writes the keys and the hooks', () => {
  const result = unwrap(mergeSettings(p, { keys: KEYS, hooks: [stop] }));
  expect(result.changed).toBe(true);
  expect(JSON.parse(onDisk())).toEqual({
    ...KEYS, hooks: { Stop: [{ hooks: [{ type: 'command', command: stop.command, timeout: HOOK_TIMEOUT_SECONDS }] }] },
  });
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(readdirSync(join(p.root, NAMES.claudeDir))).toEqual([NAMES.settingsLocal]);
});

it('keeps every foreign key and hook entry, and changes no byte on a second merge', () => {
  const foreign = { permissions: { allow: ['Bash(ls)'] }, hooks: { Stop: [{ matcher: 'x', hooks: [{ type: 'command', command: 'echo mine' }] }] } };
  plant(JSON.stringify(foreign));
  unwrap(mergeSettings(p, { keys: KEYS, hooks: [stop, start] }));
  const settings = JSON.parse(onDisk());
  expect(settings.permissions).toEqual(foreign.permissions);
  expect(settings.hooks.Stop[0]).toEqual(foreign.hooks.Stop[0]);
  expect(settings.hooks.Stop).toHaveLength(2);
  const first = onDisk();
  const stat = statSync(file);
  expect(unwrap(mergeSettings(p, { keys: KEYS, hooks: [stop, start] })).changed).toBe(false);
  expect(onDisk()).toBe(first);
  expect(statSync(file).ino).toBe(stat.ino);
});

it('keeps the mode of an existing file', () => {
  plant('{}', 0o644);
  unwrap(mergeSettings(p, { keys: KEYS }));
  expect(statSync(file).mode & 0o777).toBe(0o644);
});

it('treats an empty file as an empty object and removes a byte order mark', () => {
  plant('');
  expect(unwrap(readSettings(p.root)).settings).toEqual({});
  plant(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"keep":1}')]));
  expect(unwrap(readSettings(p.root)).settings).toEqual({ keep: 1 });
  unwrap(mergeSettings(p, { keys: KEYS }));
  expect(onDisk().charCodeAt(0)).toBe('{'.charCodeAt(0));
  expect(JSON.parse(onDisk())).toEqual({ keep: 1, ...KEYS });
});

it.each([
  ['invalid JSON', '{"a":'],
  ['a comment', '{\n// note\n"a":1}'],
  ['an array', '[]'],
  ['a null value', 'null'],
  ['a string', '"text"'],
  ['bytes that are not UTF-8', Buffer.from([0x7b, 0xff, 0x7d])],
  ['a hooks value that is not an object', '{"hooks":[]}'],
  ['an event value that is not a list', '{"hooks":{"Stop":{}}}'],
])('gives SETTINGS_UNPARSABLE and changes no byte for %s', (_name, text) => {
  plant(text);
  const before = readFileSync(file);
  expect(mergeSettings(p, { keys: KEYS, hooks: [stop] })).toEqual(err('SETTINGS_UNPARSABLE'));
  expect(removeSettings(p, { unset: ['a'], hooks: [stop] })).toEqual(err('SETTINGS_UNPARSABLE'));
  expect(readFileSync(file).equals(before)).toBe(true);
});

it('refuses a settings file that is a link, and a .claude folder that is a link, before any write', () => {
  const target = join(p.root, 'elsewhere.json');
  writeFileSync(target, '{}', { mode: 0o600 });
  mkdirSync(join(p.root, NAMES.claudeDir));
  symlinkSync(target, file);
  expect(mergeSettings(p, { keys: KEYS })).toEqual(err('SETTINGS_UNTRUSTED'));
  expect(readFileSync(target, 'utf8')).toBe('{}');
  rmSync(join(p.root, NAMES.claudeDir), { recursive: true });
  mkdirSync(join(p.root, 'real-claude'));
  symlinkSync(join(p.root, 'real-claude'), join(p.root, NAMES.claudeDir));
  expect(mergeSettings(p, { keys: KEYS })).toEqual(err('SETTINGS_UNTRUSTED'));
  expect(readdirSync(join(p.root, 'real-claude'))).toEqual([]);
});

it('gives CONCURRENT_CHANGE and leaves a file that a child process replaced before the rename', () => {
  plant('{"before":1}');
  const result = mergeSettings(p, { keys: KEYS }, {
    afterParse: () => {
      const run = spawnWithStdin(process.execPath, [replaceChild, file, '{"replaced":true}'], { input: '' });
      expect(run).toMatchObject({ kind: 'clean' });
    },
  });
  expect(result).toEqual(err('CONCURRENT_CHANGE'));
  expect(onDisk()).toBe('{"replaced":true}');
  expect(readdirSync(join(p.root, NAMES.claudeDir))).toEqual([NAMES.settingsLocal]);
});

it('gives CONCURRENT_CHANGE when the bytes change in place or a file appears after the parse', () => {
  plant('{"before":1}');
  expect(mergeSettings(p, { keys: KEYS }, { afterParse: () => writeFileSync(file, '{"before":2}') })).toEqual(err('CONCURRENT_CHANGE'));
  expect(onDisk()).toBe('{"before":2}');
  rmSync(file);
  expect(mergeSettings(p, { keys: KEYS }, { afterParse: () => writeFileSync(file, '{}', { mode: 0o600 }) })).toEqual(err('CONCURRENT_CHANGE'));
  expect(onDisk()).toBe('{}');
});

it('gives CONCURRENT_CHANGE when the .claude folder turns into a link before the rename', () => {
  plant('{}');
  mkdirSync(join(p.root, 'moved'));
  const result = mergeSettings(p, { keys: KEYS }, {
    afterParse: () => {
      rmSync(join(p.root, NAMES.claudeDir), { recursive: true });
      symlinkSync(join(p.root, 'moved'), join(p.root, NAMES.claudeDir));
    },
  });
  expect(result).toEqual(err('CONCURRENT_CHANGE'));
  expect(readdirSync(join(p.root, 'moved'))).toEqual([]);
});

it('gives CONCURRENT_CHANGE when the caller saw other bytes than the file holds now', () => {
  plant('{"a":1}');
  expect(mergeSettings(p, { keys: KEYS }, { expect: Buffer.from('{"a":2}') })).toEqual(err('CONCURRENT_CHANGE'));
  expect(mergeSettings(p, { keys: KEYS }, { expect: null })).toEqual(err('CONCURRENT_CHANGE'));
  expect(onDisk()).toBe('{"a":1}');
  expect(unwrap(mergeSettings(p, { keys: KEYS }, { expect: Buffer.from('{"a":1}') })).changed).toBe(true);
});

it('restores old values, deletes absent keys and removes only the exact hook entries', () => {
  const near = { type: 'command', command: `${stop.command} --extra`, timeout: 5 };
  const mine = { type: 'command', command: stop.command, timeout: 5 };
  const theirs = { type: 'command', command: 'echo theirs' };
  plant(JSON.stringify({
    keep: true, ...KEYS,
    hooks: {
      Stop: [{ hooks: [near, mine, theirs] }, { hooks: [mine] }, { hooks: 'odd' }],
      SessionStart: [{ hooks: [{ ...mine, command: start.command }] }],
    },
  }));
  unwrap(removeSettings(p, { restore: { autoMemoryEnabled: true }, unset: ['autoDreamEnabled'], hooks: [stop, start] }));
  expect(JSON.parse(onDisk())).toEqual({
    keep: true, autoMemoryEnabled: true,
    hooks: { Stop: [{ hooks: [near, theirs] }, { hooks: 'odd' }] },
  });
});

it('drops an empty hooks object after the last entry goes, and a second remove writes nothing', () => {
  unwrap(mergeSettings(p, { keys: KEYS, hooks: [stop] }));
  unwrap(removeSettings(p, { unset: Object.keys(KEYS), hooks: [stop] }));
  expect(JSON.parse(onDisk())).toEqual({});
  expect(unwrap(removeSettings(p, { unset: Object.keys(KEYS), hooks: [stop] })).changed).toBe(false);
});
