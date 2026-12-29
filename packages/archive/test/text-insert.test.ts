import { createHash } from 'node:crypto';
import fs, {
  chmodSync, linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync,
} from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { err, ok } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { insertElement, insertIntoFile, insertMember } from '../src/install/text-insert.js';
import type { Insertion } from '../src/install/text-insert.js';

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
