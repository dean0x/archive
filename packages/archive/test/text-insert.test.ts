import { createHash } from 'node:crypto';
import fs, {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, utimesSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { err, ok } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { stagingName } from '../src/fsx.js';
import { makeOwn } from '../src/install/own-file.js';
import {
  insertElement, insertIntoFile, insertMember, readValue, removeBackup, removeElement, removeFromFile, removeMember,
  replaceElement, replaceInFile, replaceMember, unnamedBackup,
} from '../src/install/text-insert.js';
import type { Insertion, Removal, Replacement } from '../src/install/text-insert.js';
import { rulesFor, system } from '../src/system.js';

const VALUE = '{"command":"/n/node","args":["/e/bin.js","mcp"]}';
const PATH = ['mcpServers'];
const member = (text: string, path = PATH, name = 'archive', value = VALUE) =>
  unwrap(insertMember(Buffer.from(text), path, name, value));
const element = (text: string, path = ['hooks', 'SessionStart'], value = VALUE) =>
  unwrap(insertElement(Buffer.from(text), path, value));
const textOf = (result: Insertion): string => {
  if (result.state !== 'inserted') throw new Error(result.state);
  return result.bytes.toString('utf8');
};

/** The new text is the old one with exactly one added run. */
function onlyAdds(before: string, after: string): boolean {
  const added = after.length - before.length;
  let prefix = 0;
  while (prefix < before.length && before[prefix] === after[prefix]) prefix += 1;
  return added > 0 && before.slice(prefix) === after.slice(prefix + added);
}

describe('the layout of an added member', () => {
  it.each([
    [
      'after the last member, with the same indent',
      '{\n  "theme": "dark",\n  "mcpServers": {\n    "other": {}\n  }\n}\n',
      `{\n  "theme": "dark",\n  "mcpServers": {\n    "other": {},\n    "archive": ${VALUE}\n  }\n}\n`,
    ],
    [
      'in a new object, with tabs and no line feed at the end',
      '{\n\t"a": 1\n}',
      `{\n\t"a": 1,\n\t"mcpServers": {\n\t\t"archive": ${VALUE}\n\t}\n}`,
    ],
    [
      'with CRLF line ends',
      '{\r\n    "a": 1\r\n}\r\n',
      `{\r\n    "a": 1,\r\n    "mcpServers": {\r\n        "archive": ${VALUE}\r\n    }\r\n}\r\n`,
    ],
    ['on one line with no spaces', '{"a":1}', `{"a":1,"mcpServers":{"archive":${VALUE}}}`],
    ['on one line with spaces', '{ "a": 1, "b": 2 }\n', `{ "a": 1, "b": 2, "mcpServers": {"archive": ${VALUE}} }\n`],
    ['into an empty object', '{}', `{"mcpServers":{"archive":${VALUE}}}`],
    ['into an empty object on the path', '{\n  "mcpServers": {}\n}\n', `{\n  "mcpServers": {"archive":${VALUE}}\n}\n`],
    ['into an empty object on two lines', '{\n}\n', `{\n  "mcpServers": {\n    "archive": ${VALUE}\n  }\n}\n`],
    [
      'into an object with an escaped name',
      '{\n  "mcp\\u0053ervers": {\n    "a": "}"\n  }\n}\n',
      `{\n  "mcp\\u0053ervers": {\n    "a": "}",\n    "archive": ${VALUE}\n  }\n}\n`,
    ],
  ])('adds %s', (_name, before, after) => {
    const result = member(before);
    expect(textOf(result)).toBe(after);
    expect(result).toMatchObject({ text: VALUE });
  });

  it.each([
    [
      'after the last element',
      '{\r\n  "hooks": {\r\n    "SessionStart": [\r\n      {"a": 1}\r\n    ]\r\n  }\r\n}\r\n',
      `{\r\n  "hooks": {\r\n    "SessionStart": [\r\n      {"a": 1},\r\n      ${VALUE}\r\n    ]\r\n  }\r\n}\r\n`,
    ],
    ['to a list on one line', '{"hooks":{"SessionStart":[1, 2]}}', `{"hooks":{"SessionStart":[1, 2, ${VALUE}]}}`],
    ['to an empty list', '{"hooks":{"SessionStart":[]}}', `{"hooks":{"SessionStart":[${VALUE}]}}`],
    [
      'in a new list inside a new object',
      '{\n  "a": 1\n}\n',
      `{\n  "a": 1,\n  "hooks": {\n    "SessionStart": [\n      ${VALUE}\n    ]\n  }\n}\n`,
    ],
  ])('adds an element %s', (_name, before, after) => {
    const result = element(before);
    expect(textOf(result)).toBe(after);
    expect(result).toMatchObject({ text: VALUE });
  });
});

/** A small generator with a fixed seed, so that each run makes the same files. */
function chance(seed: number) {
  let state = seed;
  return (below: number): number => {
    state = (state * 1_103_515_245 + 12_345) % 2_147_483_648;
    return Math.floor(state / 65_536) % below;
  };
}

const NAMES_USED = ['mcpServers', 'archive', 'hooks', 'a', 'b', 'with "quote"', 'brace{', 'é', '__proto__', 'x\\y'];
const SCALARS = ['1', '-2.5e3', 'true', 'null', '"}{]["', '"a, b: \\"c\\""', '"é\\n"', '""'];

interface Style { readonly indent: string | null; readonly eol: string; readonly colon: string; readonly comma: string }

function invented(random: (below: number) => number, style: Style, depth: number): string {
  const kind = depth === 0 ? 0 : random(depth > 3 ? 1 : 4);
  if (depth > 0 && kind === 0) return SCALARS[random(SCALARS.length)] ?? '1';
  const list = depth > 0 && kind === 1;
  const names = [...NAMES_USED].sort(() => random(3) - 1).slice(0, random(4));
  const items = names.map(name => list ? invented(random, style, depth + 1)
    : `${JSON.stringify(name)}${style.colon}${invented(random, style, depth + 1)}`);
  const [open, close] = list ? ['[', ']'] : ['{', '}'];
  if (items.length === 0) return `${open}${close}`;
  if (style.indent === null) return `${open}${items.join(style.comma)}${close}`;
  const pad = style.indent.repeat(depth + 1);
  return `${open}${style.eol}${items.map(item => `${pad}${item}`).join(`,${style.eol}`)}${style.eol}${style.indent.repeat(depth)}${close}`;
}

it('only adds bytes, keeps each other value and the order of names, on many invented files', () => {
  const random = chance(7);
  const seen = new Map<string, number>();
  for (let round = 0; round < 1_500; round += 1) {
    const indent = [null, '  ', '    ', '\t'][random(4)] ?? null;
    const style: Style = {
      indent, eol: random(2) === 0 ? '\n' : '\r\n', colon: indent === null && random(2) === 0 ? ':' : ': ',
      comma: random(2) === 0 ? ',' : ', ',
    };
    const before = `${invented(random, style, 0)}${random(2) === 0 ? style.eol : ''}`;
    const path = [['mcpServers'], [], ['a', 'b'], ['hooks', 'x\\y']][random(4)] ?? [];
    const list = path.length > 0 && random(3) === 0;
    const result = list ? element(before, path) : member(before, path);
    seen.set(result.state, (seen.get(result.state) ?? 0) + 1);
    if (result.state !== 'inserted') continue;

    const after = result.bytes.toString('utf8');
    const context = `round ${round}: ${before} -> ${after}`;
    expect(onlyAdds(before, after), context).toBe(true);
    // The expected value is built from the parsed old file. Its text shows the order of the names too.
    const expected = JSON.parse(before) as Record<string, unknown>;
    let at: Record<string, unknown> = expected;
    for (const [index, name] of path.entries()) {
      if (!Object.hasOwn(at, name)) {
        Object.defineProperty(at, name, {
          value: list && index === path.length - 1 ? [] : {}, enumerable: true, writable: true, configurable: true,
        });
      }
      at = at[name] as Record<string, unknown>;
    }
    if (list) (at as unknown as unknown[]).push(JSON.parse(VALUE));
    else at['archive'] = JSON.parse(VALUE);
    expect(JSON.stringify(JSON.parse(after)), context).toBe(JSON.stringify(expected));
    // One line stays one line, and no bare line feed comes into a file with CRLF.
    if (!before.trimEnd().includes('\n')) expect(after.trimEnd().includes('\n'), context).toBe(false);
    if (before.includes('\r\n')) expect(/(?<!\r)\n/u.test(after), context).toBe(false);
    if (indent === '\t') expect(/\n\t* /u.test(after), context).toBe(false);
  }
  expect(seen.get('inserted')).toBeGreaterThan(700);
});

describe('a refusal', () => {
  it('says of a member that is there only if its value is equal', () => {
    const other = '{\n      "command": "other"\n    }';
    expect(member(`{"mcpServers":{"archive":${other}}}`)).toEqual({ state: 'exists', equal: false });
    expect(member('{"mcpServers":{"archive":null}}')).toEqual({ state: 'exists', equal: false });
    const same = JSON.stringify(JSON.parse(VALUE), null, 4);
    expect(member(`{"mcpServers":{"archive":${same}}}`)).toEqual({ state: 'exists', equal: true });
  });

  it('finds an equal element with another layout', () => {
    const present = '{ "args": ["/e/bin.js", "mcp"], "command": "/n/node" }';
    expect(element(`{"hooks":{"SessionStart":[1,${present}]}}`)).toEqual({ state: 'exists', equal: true });
  });

  it.each([
    ['unparsable', 'an empty file', ''],
    ['unparsable', 'a byte order mark', '\uFEFF{}'],
    ['unparsable', 'a comment', '{\n  // mine\n  "a": 1\n}'],
    ['unparsable', 'a comma at the end', '{"a":1,}'],
    ['duplicate', 'a name two times at the top', '{"a":1,"a":2}'],
    ['duplicate', 'two times the object of the path', '{"mcpServers":{},"mcp\\u0053ervers":{}}'],
    ['duplicate', 'a name two times in the object of the path', '{"mcpServers":{"b":1,"b":2}}'],
    ['shape', 'a list at the top', '[]'],
    ['shape', 'a text on the path', '{"mcpServers":"no"}'],
    ['shape', 'a list on the path', '{"mcpServers":[]}'],
    ['shape', 'null on the path', '{"mcpServers":null}'],
    ['too-deep', 'a depth over the limit', `{"a":${'['.repeat(100)}${']'.repeat(100)}}`],
    ['too-deep', 'a very large depth', `{"a":${'['.repeat(200_000)}${']'.repeat(200_000)}}`],
  ])('is %s for %s', (state, _name, before) => {
    expect(member(before)).toEqual({ state });
  });

  it('is unparsable for bytes that are not UTF-8', () => {
    expect(insertMember(Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x3a, 0x31, 0x7d]), PATH, 'archive', VALUE))
      .toEqual(ok({ state: 'unparsable' }));
  });

  it('is shape for an element where the path does not end at a list', () => {
    expect(element('{"hooks":{"SessionStart":{}}}')).toEqual({ state: 'shape' });
    expect(element('{"hooks":[]}')).toEqual({ state: 'shape' });
  });

  it.each([
    ['is not JSON', 'x'], ['has two lines', '{\n}'], ['has a space around it', ' 1'], ['is empty', ''],
  ])('does not take a value that %s', (_name, value) => {
    expect(insertMember(Buffer.from('{}'), PATH, 'archive', value)).toEqual(err('BAD_INPUT'));
    expect(insertElement(Buffer.from('{}'), ['list'], value)).toEqual(err('BAD_INPUT'));
  });

  it('does not take an element with no list name', () => {
    expect(insertElement(Buffer.from('{}'), [], VALUE)).toEqual(err('BAD_INPUT'));
  });
});

describe('the file', () => {
  const BEFORE = '{\n  "theme": "dark"\n}\n';
  const AFTER = `{\n  "theme": "dark",\n  "mcpServers": {\n    "archive": ${VALUE}\n  }\n}\n`;
  const add = (bytes: Buffer) => insertMember(bytes, PATH, 'archive', VALUE);

  let home: string;
  let folder: string;
  let file: string;
  let backup: string;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(homedir(), 'home-')));
    folder = join(home, 'tool');
    mkdirSync(folder, { mode: 0o755 });
    file = join(folder, 'config.json');
    backup = `${file}.archive-backup`;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  });

  const plant = (text: string | Buffer = BEFORE, mode = 0o640): void => {
    writeFileSync(file, text);
    chmodSync(file, mode);
  };
  /** The names and texts below the scratch home. It shows each new file, also a staging file and a backup. */
  const snapshot = () => readdirSync(home, { recursive: true, encoding: 'utf8', withFileTypes: true })
    .filter(found => !found.isDirectory())
    .map(found => {
      const path = join(found.parentPath, found.name);
      const content = found.isSymbolicLink() ? 'link' : createHash('sha256').update(readFileSync(path)).digest('hex');
      return `${path.slice(home.length)} ${content}`;
    })
    .sort();

  it('adds the member, keeps the mode and keeps one private backup of the old bytes', () => {
    plant();
    expect(insertIntoFile(file, add)).toEqual(ok({ state: 'inserted', text: VALUE, backup }));
    expect(readFileSync(file, 'utf8')).toBe(AFTER);
    expect(statSync(file).mode & 0o777).toBe(0o640);
    expect(readFileSync(backup, 'utf8')).toBe(BEFORE);
    expect(statSync(backup).mode & 0o777).toBe(0o600);
    expect(readdirSync(folder).sort()).toEqual(['config.json', 'config.json.archive-backup']);
  });

  it('gives absent for a missing file or folder, and makes nothing', () => {
    expect(insertIntoFile(file, add)).toEqual(ok({ state: 'absent' }));
    expect(insertIntoFile(join(home, 'none', 'config.json'), add)).toEqual(ok({ state: 'absent' }));
    expect(readdirSync(home, { recursive: true })).toEqual(['tool']);
  });

  it('refuses a path that is not absolute and in normal form', () => {
    expect(insertIntoFile('config.json', add)).toEqual(err('BAD_INPUT'));
    expect(insertIntoFile(`${folder}/../tool/config.json`, add)).toEqual(err('BAD_INPUT'));
  });

  const otherOwner = (target: string): void => {
    const real = fs.lstatSync;
    vi.spyOn(fs, 'lstatSync').mockImplementation(((path: fs.PathLike, options?: fs.StatSyncOptions) => {
      const stat = real(path, options);
      if (stat !== undefined && path === target) Object.assign(stat, { uid: (stat.uid as bigint) + 1n });
      return stat;
    }) as typeof fs.lstatSync);
    syncBuiltinESMExports();
  };

  it.each([
    ['a link', 'unsafe', () => {
      writeFileSync(join(home, 'target.json'), BEFORE);
      symlinkSync(join(home, 'target.json'), file);
    }],
    ['a second hard link', 'unsafe', () => { plant(); linkSync(file, join(home, 'second')); }],
    ['a file of another owner', 'unsafe', () => { plant(); otherOwner(file); }],
    ['a folder of another owner', 'unsafe', () => { plant(); otherOwner(folder); }],
    ['a folder that the group can write', 'unsafe', () => { plant(); chmodSync(folder, 0o775); }],
    ['a folder that all can write', 'unsafe', () => { plant(); chmodSync(folder, 0o757); }],
    ['a folder that is a link', 'unsafe', () => {
      plant();
      renameSync(folder, join(home, 'elsewhere'));
      symlinkSync(join(home, 'elsewhere'), folder);
    }],
    ['a file over 1 MiB', 'too-large', () => plant(`{"a":"${'x'.repeat(1024 * 1024)}"}`)],
    ['a result over 1 MiB', 'too-large', () => plant(`{"a":"${'x'.repeat(1024 * 1024 - 20)}"}`)],
    ['a parse error', 'unparsable', () => plant('{"a":')],
    ['a value on the path that is no object', 'shape', () => plant('{"mcpServers":1}')],
  ])('writes nothing for %s', (_name, state, damage) => {
    damage();
    const before = snapshot();
    expect(insertIntoFile(file, add)).toEqual(ok({ state }));
    expect(snapshot()).toEqual(before);
  });

  it('writes nothing for a member that is there, and gives no text of it', () => {
    plant('{"mcpServers":{"archive":{"command":"mine"}}}');
    const before = snapshot();
    expect(insertIntoFile(file, add)).toEqual(ok({ state: 'exists', equal: false }));
    expect(snapshot()).toEqual(before);
  });

  const OTHER = '{\n  "theme": "light"\n}\n';
  it.each([
    ['other bytes', () => writeFileSync(file, OTHER)],
    ['the same bytes in a new file', () => {
      writeFileSync(join(folder, 'next'), BEFORE);
      renameSync(join(folder, 'next'), file);
    }],
    ['a removed file', () => unlinkSync(file)],
    ['a narrower mode of the file', () => chmodSync(file, 0o600)],
    ['a folder that others can write now', () => chmodSync(folder, 0o777)],
  ])('writes nothing when %s comes in between, and leaves no staging file and no backup', (_name, between) => {
    plant();
    let after: string[] = [];
    const result = insertIntoFile(file, add, {
      afterParse: () => {
        between();
        // The change of the other writer, without our files.
        after = snapshot().filter(line => !line.startsWith('/tool/config.json.'));
      },
    });
    expect(result).toEqual(ok({ state: 'changed' }));
    expect(snapshot()).toEqual(after);
  });

  it('follows a link above the folder', () => {
    plant();
    const link = join(home, 'link');
    symlinkSync(home, link);
    expect(insertIntoFile(join(link, 'tool', 'config.json'), add)).toEqual(ok({ state: 'inserted', text: VALUE, backup }));
    expect(readFileSync(file, 'utf8')).toBe(AFTER);
  });

  it('writes nothing when a link above the folder leads elsewhere in between', () => {
    const first = join(home, 'first');
    const second = join(home, 'second');
    for (const target of [first, second]) {
      mkdirSync(join(target, 'tool'), { recursive: true });
      writeFileSync(join(target, 'tool', 'config.json'), BEFORE);
    }
    const link = join(home, 'link');
    symlinkSync(first, link);
    const before = snapshot();
    expect(insertIntoFile(join(link, 'tool', 'config.json'), add, {
      afterParse: () => {
        unlinkSync(link);
        symlinkSync(second, link);
      },
    })).toEqual(ok({ state: 'changed' }));
    expect(snapshot()).toEqual(before);
  });

  it('has the backup on disk before the rename', () => {
    plant();
    let seen = '';
    unwrap(insertIntoFile(file, add, { afterParse: () => { seen = readFileSync(backup, 'utf8'); } }));
    expect(seen).toBe(BEFORE);
  });

  it.each([false, true])('checks the backup after a held rename (backup changed: %s)', changed => {
    plant();
    const { busyLimitMs } = system;
    Object.defineProperty(system, 'busyLimitMs', { value: rulesFor('win32').busyLimitMs });
    vi.spyOn(performance, 'now').mockReturnValue(0);
    vi.spyOn(fs, 'renameSync').mockImplementationOnce(() => {
      throw Object.assign(new Error('File is held'), { code: 'EBUSY' });
    });
    vi.spyOn(Atomics, 'wait').mockImplementationOnce(() => {
      if (changed) writeFileSync(backup, OTHER);
      return 'timed-out';
    });
    syncBuiltinESMExports();
    try {
      expect(insertIntoFile(file, add)).toEqual(ok(changed ? { state: 'changed' } : { state: 'inserted', text: VALUE, backup }));
      expect(readFileSync(file, 'utf8')).toBe(changed ? BEFORE : AFTER);
      expect(readdirSync(folder).sort()).toEqual(['config.json', 'config.json.archive-backup']);
      expect(readFileSync(backup, 'utf8')).toBe(changed ? OTHER : BEFORE);
    } finally {
      Object.defineProperty(system, 'busyLimitMs', { value: busyLimitMs });
    }
  });

  it('keeps the backup of an earlier insert that the caller names, and makes no second one', () => {
    plant();
    writeFileSync(backup, 'the first state', { mode: 0o600 });
    expect(insertIntoFile(file, add, { backup })).toEqual(ok({ state: 'inserted', text: VALUE, backup }));
    expect(readFileSync(backup, 'utf8')).toBe('the first state');
    expect(readdirSync(folder).sort()).toEqual(['config.json', 'config.json.archive-backup']);
  });

  it('keeps the named backup when a change comes in between', () => {
    plant();
    writeFileSync(backup, 'the first state', { mode: 0o600 });
    expect(insertIntoFile(file, add, { backup, afterParse: () => writeFileSync(file, OTHER) }))
      .toEqual(ok({ state: 'changed' }));
    expect(readFileSync(backup, 'utf8')).toBe('the first state');
  });

  it('makes a new backup when the named one is gone', () => {
    plant();
    expect(insertIntoFile(file, add, { backup })).toEqual(ok({ state: 'inserted', text: VALUE, backup }));
    expect(readFileSync(backup, 'utf8')).toBe(BEFORE);
  });

  it.each([
    ['a file that the caller does not name', {}, () => writeFileSync(backup, 'mine', { mode: 0o600 })],
    ['a file while the caller names another one', { backup: '/invented/config.json.archive-backup' },
      () => writeFileSync(backup, 'mine', { mode: 0o600 })],
    ['a link with the named path', { backup: 'named' }, () => symlinkSync(join(home, 'target'), backup)],
  ])('stops for %s with the name of the backup', (_name, options, occupy) => {
    plant();
    occupy();
    const before = snapshot();
    const named = 'backup' in options && options.backup === 'named' ? { backup } : options;
    expect(insertIntoFile(file, add, named)).toEqual(ok({ state: 'backup-taken' }));
    expect(snapshot()).toEqual(before);
    expect(dirname(backup)).toBe(folder);
  });
});

const OLD = '{"command":"/n/node","args":["/e/bin.js","mcp"]}';
const NEW = '{"command":"/m/node","args":["/f/bin.js","mcp"]}';
/** The value of `VALUE` in another layout. */
const SPREAD = '{\n      "command": "/n/node",\n      "args": [\n        "/e/bin.js",\n        "mcp"\n      ]\n    }';
const removeMemberOf = (text: string, old = OLD, path = PATH, name = 'archive') =>
  unwrap(removeMember(Buffer.from(text), path, name, old));
const removeElementOf = (text: string, old = OLD, path = ['hooks', 'SessionStart']) =>
  unwrap(removeElement(Buffer.from(text), path, old));
const replaceMemberOf = (text: string, value = NEW, old = OLD) =>
  unwrap(replaceMember(Buffer.from(text), PATH, 'archive', old, value));
const replaceElementOf = (text: string, value = NEW, old = OLD) =>
  unwrap(replaceElement(Buffer.from(text), ['hooks', 'SessionStart'], old, value));
const bytesOf = (result: Removal | Replacement): string => {
  if (result.state !== 'removed' && result.state !== 'replaced') throw new Error(result.state);
  return result.bytes.toString('utf8');
};

describe('the removal of a value that is ours', () => {
  it.each([
    [
      'the last member',
      `{\n  "mcpServers": {\n    "other": {},\n    "archive": ${VALUE}\n  }\n}\n`,
      '{\n  "mcpServers": {\n    "other": {}\n  }\n}\n',
    ],
    [
      'a member before another one, in another layout',
      `{\n  "mcpServers": {\n    "archive": ${SPREAD},\n    "other": {}\n  }\n}\n`,
      '{\n  "mcpServers": {\n    "other": {}\n  }\n}\n',
    ],
    ['the only member', `{"a":1,"mcpServers":{"archive":${VALUE}}}`, '{"a":1,"mcpServers":{}}'],
    ['the only member on its own line', `{\n  "mcpServers": {\n    "archive": ${VALUE}\n  }\n}`, '{\n  "mcpServers": {\n  }\n}'],
    ['a member between two, with CRLF', `{"mcpServers":{"a":1,\r\n"archive":${VALUE},\r\n"b":2}}`, '{"mcpServers":{"a":1,\r\n"b":2}}'],
  ])('takes out %s with one comma', (_name, before, after) => {
    expect(bytesOf(removeMemberOf(before))).toBe(after);
  });

  it.each([
    ['the last element', `{"hooks":{"SessionStart":[1, ${VALUE}]}}`, '{"hooks":{"SessionStart":[1]}}'],
    ['the first element', `{"hooks":{"SessionStart":[${VALUE}, 1]}}`, '{"hooks":{"SessionStart":[1]}}'],
    ['the only element', `{"hooks":{"SessionStart":[${VALUE}]}}`, '{"hooks":{"SessionStart":[]}}'],
  ])('takes out %s', (_name, before, after) => {
    expect(bytesOf(removeElementOf(before))).toBe(after);
  });

  it.each([
    ['another value', 'other', '{"mcpServers":{"archive":{"command":"mine"}}}'],
    ['the same value with another order of names', 'other', '{"mcpServers":{"archive":{"args":["/e/bin.js","mcp"],"command":"/n/node"}}}'],
    ['one field more', 'other', '{"mcpServers":{"archive":{"command":"/n/node","args":["/e/bin.js","mcp"],"trust":true}}}'],
    ['a field two times', 'other', '{"mcpServers":{"archive":{"command":"x","command":"/n/node","args":["/e/bin.js","mcp"]}}}'],
    ['no member', 'missing', '{"mcpServers":{"other":{}}}'],
    ['no object on the path', 'missing', '{}'],
    ['the name two times', 'duplicate', `{"mcpServers":{"archive":${VALUE},"archive":${VALUE}}}`],
    ['a list on the path', 'shape', '{"mcpServers":[]}'],
    ['a comment', 'unparsable', '{ /* mine */ }'],
  ])('leaves %s as it is (%s)', (_name, state, before) => {
    expect(removeMemberOf(before)).toEqual({ state });
    expect(replaceMemberOf(before)).toEqual({ state });
  });

  it('refuses an element that is there two times, and names one that is not there as missing', () => {
    const twice = `{"hooks":{"SessionStart":[${VALUE},${SPREAD}]}}`;
    expect(removeElementOf(twice)).toEqual({ state: 'duplicate' });
    expect(replaceElementOf(twice)).toEqual({ state: 'duplicate' });
    expect(removeElementOf('{"hooks":{"SessionStart":[1]}}')).toEqual({ state: 'missing' });
    expect(replaceElementOf('{"hooks":{"SessionStart":[]}}')).toEqual({ state: 'missing' });
  });

  it('does not take an old value or a new value that is not one line of JSON', () => {
    expect(removeMember(Buffer.from('{}'), PATH, 'archive', '{\n}')).toEqual(err('BAD_INPUT'));
    expect(replaceMember(Buffer.from('{}'), PATH, 'archive', OLD, 'x')).toEqual(err('BAD_INPUT'));
    expect(removeElement(Buffer.from('{}'), [], OLD)).toEqual(err('BAD_INPUT'));
    expect(replaceElement(Buffer.from('{}'), [], OLD, NEW)).toEqual(err('BAD_INPUT'));
  });
});

describe('the replacement of a value that is ours', () => {
  it('changes only the bytes of the value', () => {
    const before = `{\r\n\t"mcpServers": {\r\n\t\t"archive" :   ${SPREAD.replaceAll('\n', '\r\n')},\r\n\t\t"other": {}\r\n\t}\r\n}\r\n`;
    const result = replaceMemberOf(before);
    expect(result).toMatchObject({ text: NEW });
    expect(bytesOf(result)).toBe(`{\r\n\t"mcpServers": {\r\n\t\t"archive" :   ${NEW},\r\n\t\t"other": {}\r\n\t}\r\n}\r\n`);
    expect(bytesOf(replaceElementOf(`{"hooks":{"SessionStart":[ 1 , ${VALUE} , 2 ]}}`)))
      .toBe(`{"hooks":{"SessionStart":[ 1 , ${NEW} , 2 ]}}`);
  });
});

it('gives the file back after an insert and a removal, on many invented files', () => {
  const random = chance(11);
  let same = 0;
  for (let round = 0; round < 1_500; round += 1) {
    const indent = [null, '  ', '    ', '\t'][random(4)] ?? null;
    const style: Style = {
      indent, eol: random(2) === 0 ? '\n' : '\r\n', colon: indent === null && random(2) === 0 ? ':' : ': ',
      comma: random(2) === 0 ? ',' : ', ',
    };
    const before = `${invented(random, style, 0)}${random(2) === 0 ? style.eol : ''}`;
    const path = [['mcpServers'], [], ['a', 'b'], ['hooks', 'x\\y']][random(4)] ?? [];
    const list = path.length > 0 && random(3) === 0;
    const added = list ? element(before, path) : member(before, path);
    if (added.state !== 'inserted') continue;
    const after = added.bytes.toString('utf8');
    const context = `round ${round}: ${before} -> ${after}`;
    const removed = list ? removeElementOf(after, VALUE, path) : removeMemberOf(after, VALUE, path);
    const back = bytesOf(removed);

    // A container that the insert made stays, empty. Each other value and each order is as before.
    let at: unknown = JSON.parse(before);
    const expected = at as Record<string, unknown>;
    let present = true;
    for (const [index, name] of path.entries()) {
      const object = at as Record<string, unknown>;
      if (!Object.hasOwn(object, name)) {
        present = false;
        Object.defineProperty(object, name, {
          value: list && index === path.length - 1 ? [] : {}, enumerable: true, writable: true, configurable: true,
        });
      }
      at = object[name];
    }
    expect(JSON.stringify(JSON.parse(back)), context).toBe(JSON.stringify(expected));
    if (present) {
      expect(back, context).toBe(before);
      same += 1;
    }
  }
  expect(same).toBeGreaterThan(200);
});

describe('a change of the file', () => {
  const WITH = `{\n  "theme": "dark",\n  "mcpServers": {\n    "archive": ${VALUE}\n  }\n}\n`;
  const add = (bytes: Buffer) => insertMember(bytes, PATH, 'archive', VALUE);
  const drop = (bytes: Buffer) => removeMember(bytes, PATH, 'archive', OLD);
  const swap = (bytes: Buffer) => replaceMember(bytes, PATH, 'archive', OLD, NEW);
  const BEFORE = '{\n  "theme": "dark"\n}\n';

  let home: string;
  let folder: string;
  let file: string;
  let backup: string;
  beforeEach(() => {
    home = realpathSync(mkdtempSync(join(homedir(), 'home-')));
    folder = join(home, 'tool');
    mkdirSync(folder, { mode: 0o755 });
    file = join(folder, 'config.json');
    backup = `${file}.archive-backup`;
  });
  afterEach(() => {
    vi.restoreAllMocks();
    syncBuiltinESMExports();
    rmSync(home, { recursive: true, force: true });
  });

  const plant = (text: string, mode = 0o640): void => {
    writeFileSync(file, text);
    chmodSync(file, mode);
  };
  const old = (path: string, seconds = 3_600): void => {
    const time = Date.now() / 1_000 - seconds;
    utimesSync(path, time, time);
  };
  const plantBackup = (text: string, mode = 0o600, seconds = 3_600): void => {
    writeFileSync(backup, text);
    chmodSync(backup, mode);
    old(backup, seconds);
  };
  const names = () => readdirSync(folder).sort();

  it('removes and replaces in place, keeps the mode and makes no backup', () => {
    plant(WITH);
    expect(replaceInFile(file, swap)).toEqual(ok({ state: 'replaced', text: NEW }));
    expect(readFileSync(file, 'utf8')).toBe(WITH.replace(VALUE, NEW));
    plant(WITH);
    expect(removeFromFile(file, drop)).toEqual(ok({ state: 'removed' }));
    expect(readFileSync(file, 'utf8')).toBe('{\n  "theme": "dark",\n  "mcpServers": {\n  }\n}\n');
    expect(statSync(file).mode & 0o777).toBe(0o640);
    expect(names()).toEqual(['config.json']);
  });

  it.each([
    ['removeFromFile', (path: string, hook: () => void) => removeFromFile(path, drop, { afterParse: hook })],
    ['replaceInFile', (path: string, hook: () => void) => replaceInFile(path, swap, { afterParse: hook })],
  ])('%s has the guards of an insert', (_name, change) => {
    expect(change(file, () => undefined)).toEqual(ok({ state: 'absent' }));
    plant(WITH);
    linkSync(file, join(home, 'second'));
    expect(change(file, () => undefined)).toEqual(ok({ state: 'unsafe' }));
    unlinkSync(join(home, 'second'));
    chmodSync(folder, 0o777);
    expect(change(file, () => undefined)).toEqual(ok({ state: 'unsafe' }));
    chmodSync(folder, 0o755);
    expect(change(file, () => writeFileSync(file, BEFORE))).toEqual(ok({ state: 'changed' }));
    expect(readFileSync(file, 'utf8')).toBe(BEFORE);
    expect(change(file, () => undefined)).toEqual(ok({ state: 'missing' }));
    plant(`{"a":"${'x'.repeat(1024 * 1024)}"}`);
    expect(change(file, () => undefined)).toEqual(ok({ state: 'too-large' }));
    unlinkSync(file);
    symlinkSync(join(home, 'target'), file);
    expect(change(file, () => undefined)).toEqual(ok({ state: 'unsafe' }));
    expect(names()).toEqual(['config.json']);
  });

  it('makes an absent file only when the caller asks, private and with our member only', () => {
    expect(insertIntoFile(file, add)).toEqual(ok({ state: 'absent' }));
    expect(insertIntoFile(file, add, { create: true })).toEqual(ok({ state: 'inserted', text: VALUE, backup: null }));
    expect(readFileSync(file, 'utf8')).toBe(`{\n  "mcpServers": {\n    "archive": ${VALUE}\n  }\n}\n`);
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(names()).toEqual(['config.json']);
  });

  it('uses the completed file after a stop before the temporary name goes', () => {
    expect(insertIntoFile(file, add, { create: true })).toMatchObject({ ok: true, value: { state: 'inserted' } });
    fs.linkSync(file, join(folder, unwrap(stagingName('config.json'))));

    expect(insertIntoFile(file, add, { create: true })).toEqual(ok({ state: 'exists', equal: true }));
    expect(names()).toEqual(['config.json']);
  });

  it('uses a complete entry file after a stop before the temporary name goes', () => {
    const place = { base: folder, folders: ['entry'], file: 'record.json' };
    const bytes = Buffer.from('{}\n');
    expect(makeOwn(place, bytes)).toEqual(ok('made'));
    const entry = join(folder, 'entry', place.file);
    fs.linkSync(entry, join(dirname(entry), unwrap(stagingName(place.file))));

    expect(makeOwn(place, bytes)).toEqual(ok('same'));
    expect(statSync(entry).nlink).toBe(1);
  });

  it('makes no file in a folder that is absent or open to others, and none over another writer', () => {
    expect(insertIntoFile(join(home, 'none', 'config.json'), add, { create: true })).toEqual(ok({ state: 'absent' }));
    chmodSync(folder, 0o777);
    expect(insertIntoFile(file, add, { create: true })).toEqual(ok({ state: 'unsafe' }));
    chmodSync(folder, 0o755);
    expect(insertIntoFile(file, add, { create: true, afterParse: () => writeFileSync(file, 'mine') }))
      .toEqual(ok({ state: 'changed' }));
    expect(readFileSync(file, 'utf8')).toBe('mine');
    expect(names()).toEqual(['config.json']);
  });

  /** Run with one function of `node:fs` that fails for the given calls. */
  const failing = <N extends 'fsyncSync' | 'linkSync'>(name: N, fails: (call: number) => boolean) => {
    const real = fs[name] as (...args: never[]) => void;
    let calls = 0;
    vi.spyOn(fs, name).mockImplementation(((...args: never[]) => {
      if (fails(++calls)) throw Object.assign(new Error('fixture error'), { code: 'EIO' });
      return real(...args);
    }) as never);
    syncBuiltinESMExports();
  };

  it.each<['fsyncSync' | 'linkSync', string]>([['fsyncSync', 'write'], ['linkSync', 'publish']])(
    'leaves no file at the name and no temporary file when %s fails at the %s of a new file', name => {
      failing(name, () => true);
      expect(insertIntoFile(file, add, { create: true })).toEqual(err('IO_ERROR'));
      expect(names()).toEqual([]);
    });

  it('keeps the new file when the folder can not be synced after it is there', () => {
    // The first sync is the one of the file, the second the one of the folder.
    failing('fsyncSync', call => call === 2);
    expect(insertIntoFile(file, add, { create: true })).toEqual(err('IO_ERROR'));
    expect([names(), readFileSync(file, 'utf8').includes(VALUE)]).toEqual([['config.json'], true]);
  });

  it('publishes the new file whole, and keeps the file that another writer made just before', () => {
    let before: readonly string[] = [];
    const other = (): boolean => {
      before = names();
      writeFileSync(file, 'mine');
      return true;
    };
    expect(insertIntoFile(file, add, { create: true, mayWrite: other })).toEqual(ok({ state: 'changed' }));
    // The bytes were in a file of another name when the last question was asked.
    expect(before).toEqual([expect.stringMatching(/^config\.json\..+\.tmp$/u)]);
    expect([readFileSync(file, 'utf8'), names()]).toEqual(['mine', ['config.json']]);
  });

  it.each([
    ['equal to the file', BEFORE, 0o600, 3_600, true],
    ['of another content', 'mine', 0o600, 3_600, false],
    ['less than ten minutes old', BEFORE, 0o600, 60, false],
    ['with a time in the future', BEFORE, 0o600, -3_600, false],
    ['open to others', BEFORE, 0o644, 3_600, false],
  ])('takes over a backup that no one names only when it is ours: %s', (_name, text, mode, seconds, taken) => {
    plant(BEFORE);
    plantBackup(text, mode, seconds);
    expect(insertIntoFile(file, add)).toEqual(ok(
      taken ? { state: 'inserted', text: VALUE, backup } : { state: 'backup-taken' },
    ));
    expect(readFileSync(backup, 'utf8')).toBe(text);
    expect(readFileSync(file, 'utf8')).toBe(taken ? WITH : BEFORE);
  });

  it('gives the backup of a file that holds exactly our insertion, and no other one', () => {
    plant(WITH);
    expect(unnamedBackup(file, add)).toEqual(ok(null));
    plantBackup(BEFORE);
    expect(unnamedBackup(file, add)).toEqual(ok(backup));
    plantBackup(BEFORE, 0o600, 60);
    expect(unnamedBackup(file, add)).toEqual(ok(null));
    plantBackup('{\n  "theme": "light"\n}\n');
    expect(unnamedBackup(file, add)).toEqual(ok(null));
    plantBackup(BEFORE);
    plant(WITH.replace('dark', 'light'));
    expect(unnamedBackup(file, add)).toEqual(ok(null));
    expect(names()).toEqual(['config.json', 'config.json.archive-backup']);
  });

  const holds = (bytes: Buffer): boolean => bytes.includes('"archive"');

  it('removes the backup only of a settings file that was read and holds nothing of ours', () => {
    plant(BEFORE);
    expect(removeBackup(file, holds)).toEqual(ok('absent'));
    plantBackup('the first state');
    plant(WITH);
    expect(removeBackup(file, holds)).toEqual(ok('kept'));
    plant(BEFORE);
    expect(removeBackup(file, holds)).toEqual(ok('removed'));
    expect(names()).toEqual(['config.json']);
  });

  it.each([
    ['the settings file is gone', () => unlinkSync(file)],
    ['the settings file does not parse', () => writeFileSync(file, '{')],
    ['the settings file is a link', () => {
      renameSync(file, join(home, 'target'));
      symlinkSync(join(home, 'target'), file);
    }],
    ['the folder is open to others', () => chmodSync(folder, 0o777)],
    ['the backup is open to others', () => chmodSync(backup, 0o644)],
    ['the backup has a second name', () => linkSync(backup, join(home, 'second'))],
    ['the settings file can not be opened', () => chmodSync(file, 0o000)],
  ])('keeps the backup when %s', (_name, damage) => {
    plant(BEFORE);
    plantBackup('the first state');
    damage();
    expect(removeBackup(file, holds)).toEqual(ok('kept'));
    expect(readFileSync(backup, 'utf8')).toBe('the first state');
  });
});

describe('a file with comments and trailing commas', () => {
  const jsonc = (text: string, path = PATH) => unwrap(insertMember(Buffer.from(text), path, 'archive', VALUE, 'jsonc'));
  const without = (text: string, path = PATH) => unwrap(removeMember(Buffer.from(text), path, 'archive', VALUE, 'jsonc'));
  const crlf = (text: string) => text.replaceAll('\n', '\r\n');
  const bothEnds = (cases: readonly (readonly [string, string, string])[]): readonly [string, string, string, string][] =>
    cases.flatMap(([name, before, after]): [string, string, string, string][] => [
      [name, 'LF', before, after], [name, 'CRLF', crlf(before), crlf(after)],
    ]);
  /** A file whose object `mcpServers` holds these lines. */
  const held = (lines: string) => `{\n  "mcpServers": {\n${lines}\n  }\n}\n`;

  // The object of our member is there before, so a removal gives the same bytes back.
  it.each(bothEnds([
    ['a line comment after the last member', held('    "a": 1 // why'), held(`    "a": 1, // why\n    "archive": ${VALUE}`)],
    ['a comma after the last member', held('    "a": 1,'), held(`    "a": 1,\n    "archive": ${VALUE},`)],
    ['a comma and a comment', held('    "a": 1, // why'), held(`    "a": 1, // why\n    "archive": ${VALUE},`)],
    ['a comment before the comma', held('    "a": 1 /* why */,'), held(`    "a": 1 /* why */,\n    "archive": ${VALUE},`)],
    ['a line comment alone in the object', held('    // none yet'), held(`    // none yet\n    "archive": ${VALUE}`)],
    ['a block comment alone on one line', '{"mcpServers":{/* none */}}', `{"mcpServers":{/* none */ "archive":${VALUE}}}`],
    ['a comment in front of the name, which is no indent', held('    /* one */ "a": 1'),
      held(`    /* one */ "a": 1,\n    "archive": ${VALUE}`)],
    ['a block comment over lines that ends in front of the name', held('    /* one\n           two */ "a": 1'),
      held(`    /* one\n           two */ "a": 1,\n    "archive": ${VALUE}`)],
    ['a member that is a comment', held('    "a": 1\n    // "b": 2'), held(`    "a": 1,\n    // "b": 2\n    "archive": ${VALUE}`)],
    ['a block comment over lines after the value', held('    "a": 1 /* x\n    y */'),
      held(`    "a": 1, /* x\n    y */\n    "archive": ${VALUE}`)],
    ['a comment between the name and the value', held('    "a" /* c */ : 1'),
      held(`    "a" /* c */ : 1,\n    "archive": ${VALUE}`)],
    ['tabs', '{\n\t"mcpServers": {\n\t\t"a": 1 // why\n\t}\n}\n', `{\n\t"mcpServers": {\n\t\t"a": 1, // why\n\t\t"archive": ${VALUE}\n\t}\n}\n`],
    ['one line with a comma', '{"mcpServers":{"a":1,},}', `{"mcpServers":{"a":1,"archive":${VALUE},},}`],
    ['one line with a comma and a space', '{"mcpServers": {"a": 1, }}', `{"mcpServers": {"a": 1, "archive": ${VALUE}, }}`],
    ['one line with a block comment', '{"mcpServers":{"a":1 /* x */}}', `{"mcpServers":{"a":1, /* x */ "archive":${VALUE}}}`],
    ['one line with a line comment, which needs a line end', '{"mcpServers":{"a":1 // x\n}}',
      `{"mcpServers":{"a":1, // x\n"archive":${VALUE}\n}}`],
    ['comments around the object', `// head\n{\n  /* a */ "x": 1,\n  // between\n  "mcpServers": {}\n}\n// tail\n`,
      `// head\n{\n  /* a */ "x": 1,\n  // between\n  "mcpServers": {"archive":${VALUE}}\n}\n// tail\n`],
    ['comment marks in strings', held('    "u": "https://x", "q": "/* no", "r": "*/ no //"'),
      held(`    "u": "https://x", "q": "/* no", "r": "*/ no //", "archive": ${VALUE}`)],
    ['quotes and brackets in comments', held('    // "}{][ \\" ,\n    "a": 1 /* "}, */'),
      held(`    // "}{][ \\" ,\n    "a": 1, /* "}, */\n    "archive": ${VALUE}`)],
    ['a character of two code units in a comment', held('    "a": 1 // \u{1d11e} ok'),
      held(`    "a": 1, // \u{1d11e} ok\n    "archive": ${VALUE}`)],
    ['spaces at the end of a line comment', held('    "a": 1 // why   '), held(`    "a": 1, // why   \n    "archive": ${VALUE}`)],
  ]))('adds next to %s (%s), and a removal gives the same bytes', (_name, _eol, before, after) => {
    expect(textOf(jsonc(before))).toBe(after);
    expect(bytesOf(without(after))).toBe(before);
  });

  it.each(bothEnds([
    ['a new object after a commented member', '{\n  "theme": "x" // t\n}\n',
      `{\n  "theme": "x", // t\n  "mcpServers": {\n    "archive": ${VALUE}\n  }\n}\n`],
    ['a new object in a one-line file with a line comment', '{"a":1 // x\n}',
      `{"a":1, // x\n"mcpServers":{"archive":${VALUE}}\n}`],
  ]))('adds %s (%s)', (_name, _eol, before, after) => {
    expect(textOf(jsonc(before))).toBe(after);
  });

  it.each(bothEnds([
    ['a first member with a comment behind it', held(`    "archive": ${VALUE}, // mine\n    "b": 1`),
      held('    // mine\n    "b": 1')],
    ['a last member with a comment before it', held(`    "a": 1, // c\n    "archive": ${VALUE}`), held('    "a": 1 // c')],
    ['a last member with a comment behind it', held(`    "a": 1,\n    "archive": ${VALUE} // mine`), held('    "a": 1 // mine')],
    ['an only member between comments', held(`    // one\n    "archive": ${VALUE}\n    // two`), held('    // one\n    // two')],
    ['an only member with a comma', held(`    "archive": ${VALUE},`), '{\n  "mcpServers": {\n  }\n}\n'],
    ['a line comment before it and the bracket on its line', `{"mcpServers":{"a":1, // c\n"archive":${VALUE}}}`,
      '{"mcpServers":{"a":1 // c\n}}'],
    ['a line comment before an only member and the bracket on its line', `{"mcpServers":{ // c\n"archive":${VALUE}}}`,
      '{"mcpServers":{ // c\n}}'],
    // A space or a tab that stays behind the cut must not become a part of the comment.
    ['a line comment before an only member and a space behind it', held(`    // c\n    "archive": ${VALUE} `),
      held('    // c\n     ')],
    ['a line comment before it and a comma and a space behind it', held(`    // c\n    "archive": ${VALUE}, `),
      held('    // c\n     ')],
    ['a line comment before a last member and a tab behind it', held(`    "a": 1, // c\n    "archive": ${VALUE}\t`),
      held('    "a": 1 // c\n    \t')],
  ]))('takes out %s (%s), and keeps each comment', (_name, _eol, before, after) => {
    expect(bytesOf(without(before))).toBe(after);
  });

  it.each([
    ['in the value', held('    "archive": {"command":"/n/node",/* mine */"args":["/e/bin.js","mcp"]}')],
    ['between the name and the value', held(`    "archive" /* mine */: ${VALUE}`)],
  ])('does not take out a member with a comment %s', (_name, text) => {
    expect(without(text)).toEqual({ state: 'other' });
  });

  it('replaces only the value, keeps each comment, and refuses a value that holds one', () => {
    const before = held(`    // one\n    "archive" /* two */: ${VALUE}, // three`);
    const replaced = unwrap(replaceMember(Buffer.from(before), PATH, 'archive', VALUE, NEW, 'jsonc'));
    expect(bytesOf(replaced)).toBe(before.replace(VALUE, NEW));
    const changed = held('    "archive": {"command":"/n/node","args":["/e/bin.js","mcp"] // mine\n    }');
    expect(unwrap(replaceMember(Buffer.from(changed), PATH, 'archive', VALUE, NEW, 'jsonc'))).toEqual({ state: 'other' });
  });

  it.each([
    ['a block comment with no end', '{"a":1} /* open'],
    ['a block comment that is the whole value', '/* open'],
    ['a comma in an empty list', '{"a":[,]}'],
    ['a comma in an empty object', '{,}'],
    ['two commas at the end', '{"a":[1,,]}'],
    ['a comma with no value', '{"a":,}'],
    ['a comma before the file', ',{}'],
    ['a comma after the file', '{},'],
    ['a comma before a comment and a comma', '{"a":1,/* x */,}'],
    ['a lone slash', '{"a":1}/'],
    ['single quotes', "{'a':1}"],
    ['a name with no quotes', '{a:1}'],
    ['a byte order mark', '\ufeff{}'],
    ['a comment that joins two words', '{"a":tr/**/ue}'],
  ])('refuses %s', (_name, text) => {
    expect(jsonc(text)).toEqual({ state: 'unparsable' });
    expect(without(text)).toEqual({ state: 'unparsable' });
  });

  it('counts the depth outside comments only', () => {
    expect(jsonc(`{"a":1 /* ${'['.repeat(200)} */}`).state).toBe('inserted');
    expect(jsonc(`{"a":${'['.repeat(65)}${']'.repeat(65)}, // x\n}`)).toEqual({ state: 'too-deep' });
  });

  it('reads a large file of comments and commas', () => {
    const text = `{"a":[${'1,/*x*/\n//y\n'.repeat(20_000)}],}`;
    expect(jsonc(text).state).toBe('inserted');
  });

  it.each(['{\n  // mine\n  "a": 1\n}\n', '{"a":1,}', '{"a":1 /* mine */}'])('refuses %j without the word', text => {
    const bytes = Buffer.from(text);
    const refused = { state: 'unparsable' };
    expect(unwrap(insertMember(bytes, PATH, 'archive', VALUE))).toEqual(refused);
    expect(unwrap(insertElement(bytes, PATH, VALUE))).toEqual(refused);
    expect(unwrap(removeMember(bytes, [], 'a', '1'))).toEqual(refused);
    expect(unwrap(removeElement(bytes, PATH, VALUE))).toEqual(refused);
    expect(unwrap(replaceMember(bytes, [], 'a', '1', '2'))).toEqual(refused);
    expect(unwrap(replaceElement(bytes, PATH, VALUE, NEW))).toEqual(refused);
  });

  it('gives the value of a file in the syntax that is named', () => {
    const bytes = Buffer.from('{"a":[1,], // x\n}');
    expect(readValue(bytes, 'jsonc')).toEqual({ state: 'read', value: { a: [1] } });
    expect(readValue(bytes)).toEqual({ state: 'unparsable' });
  });
});

/** One invented file with comments and commas after last items. `mcp`, if it is there, is an object. */
function commented(random: (below: number) => number, style: Style, depth: number): string {
  const note = (): string => {
    if (random(4) !== 0) return '';
    const kind = ['// why', '/* a */', '/* "}{][ , */', '// "x": 1,', '/* two\n lines */', '//', '/**/', '// */ /*'];
    const text = (kind[random(kind.length)] ?? '//').replace('\n', style.eol);
    return ` ${text}${text.startsWith('//') ? style.eol : ''}`;
  };
  const list = depth > 0 && random(3) === 0;
  const names = ['mcp', 'a', 'b', 'u', 'brace{', '//no', '/*no'].sort(() => random(3) - 1).slice(0, random(4));
  const scalar = () => ['1', 'true', 'null', '"https://x"', '"/* no"', '"a, ]"'][random(6)] ?? '1';
  const items = names.map(name => {
    const nested = name === 'mcp' && !list;
    const value = depth < 2 && (nested || random(3) === 0) ? commented(random, style, depth + 1) : scalar();
    const object = nested && !value.trimStart().startsWith('{') ? `{${note()}}` : value;
    const head = list ? '' : `${JSON.stringify(name)}${note()}${style.colon}`;
    return `${note()}${head}${object}${note()}`;
  });
  const [open, close] = list ? ['[', ']'] : ['{', '}'];
  const pad = style.indent === null ? '' : style.eol + style.indent.repeat(depth + 1);
  const tail = items.length > 0 && random(3) === 0 ? ',' : '';
  const end = style.indent === null ? '' : style.eol + style.indent.repeat(depth);
  return `${open}${items.map(item => `${pad}${item}`).join(style.indent === null ? style.comma : ',')}${tail}${note()}${end}${close}`;
}

it('keeps each comment and each byte, and gives the file back, on many invented files with comments', () => {
  const random = chance(23);
  const TOKEN = /"(?:\\.|[^"\\])*"|\/\/[^\r\n]*|\/\*[\s\S]*?\*\//gu;
  const notes = (text: string) => [...text.matchAll(TOKEN)].map(found => found[0]).filter(token => token.startsWith('/'));
  const parsed = (text: string) => JSON.parse(text.replace(TOKEN, token => (token.startsWith('/') ? ' ' : token))
    .replace(/"(?:\\.|[^"\\])*"|,(?=\s*[\]}])/gu, token => (token === ',' ? '' : token))) as Record<string, any>;
  const inOrder = (old: string, next: string): boolean => {
    let found = 0;
    for (let at = 0; at < next.length; at += 1) if (next[at] === old[found]) found += 1;
    return found === old.length;
  };
  let back = 0;
  for (let round = 0; round < 2_000; round += 1) {
    const indent = [null, '  ', '\t'][random(3)] ?? null;
    const style: Style = {
      indent, eol: random(2) === 0 ? '\n' : '\r\n', colon: indent === null && random(2) === 0 ? ':' : ': ',
      comma: random(2) === 0 ? ',' : ', ',
    };
    const before = commented(random, style, 0);
    const added = unwrap(insertMember(Buffer.from(before), ['mcp'], 'archive', VALUE, 'jsonc'));
    const context = `round ${round}: ${JSON.stringify(before)}`;
    expect(added.state, context).toBe('inserted');
    const after = textOf(added);
    expect(inOrder(before, after), context).toBe(true);
    expect(notes(after), context).toEqual(notes(before));
    const expected = parsed(before);
    const present = Object.hasOwn(expected, 'mcp');
    expected['mcp'] ??= {};
    expected['mcp']['archive'] = JSON.parse(VALUE);
    expect(JSON.stringify(parsed(after)), context).toBe(JSON.stringify(expected));
    const removed = bytesOf(unwrap(removeMember(Buffer.from(after), ['mcp'], 'archive', VALUE, 'jsonc')));
    expect(notes(removed), context).toEqual(notes(before));
    if (present) {
      expect(removed, context).toBe(before);
      back += 1;
    }
  }
  expect(back).toBeGreaterThan(400);
});

it('takes our member out after edits of a person around it, on many invented files with comments', () => {
  const random = chance(41);
  const pick = (all: readonly string[]): string => all[random(all.length)] ?? '';
  const COMMENTS = ['// a "b" } , /* x\n', '/* , ] " */', '/**/', '// c\r\n', '//\n'];
  const gap = (): string => pick(['', ' ', '\n', '\n  ', '\t', '\r\n  ', ...COMMENTS, ...COMMENTS.map(one => ` ${one} `)]);
  const wrong: string[] = [];
  for (let round = 0; round < 3_000; round += 1) {
    const others = Array.from({ length: random(3) }, (_, at) => `${gap()}"s${at}":${gap()}${pick(['1', '[1,2]', '"/*"'])}${gap()}`);
    const added = textOf(unwrap(insertMember(
      Buffer.from(`{"mcp":{${others.join(',')}${gap()}}}`), ['mcp'], 'archive', VALUE, 'jsonc',
    )));
    const start = added.lastIndexOf('"archive"');
    const end = added.indexOf(VALUE, start) + VALUE.length;
    const before = pick(['', gap(), `${gap()}"new":1${gap()},${gap()}`]);
    const after = pick(['', gap(), `${gap()},${gap()}"late":1${gap()}`]);
    const edited = `${added.slice(0, start)}${before}${added.slice(start, end)}${after}${added.slice(end)}`;
    const gone = removeMember(Buffer.from(edited), ['mcp'], 'archive', VALUE, 'jsonc');
    if (!gone.ok || gone.value.state !== 'removed') wrong.push(`${gone.ok ? gone.value.state : gone.error.code}: ${edited}`);
  }
  expect([wrong.length, wrong[0]]).toEqual([0, undefined]);
});
