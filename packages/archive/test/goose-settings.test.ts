import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { checkGooseSettings, judgeGooseSettings } from '../src/install/goose-settings.js';

const judge = (text: string) => judgeGooseSettings(Buffer.from(text));
const lines = (...all: string[]): string => `${all.join('\n')}\n`;

/** An extension as `goose configure` writes it. */
const WRITTEN = lines(
  'extensions:', '  archive:', '    enabled: true', '    type: stdio', '    name: archive', "    description: ''",
  '    cmd: npx', '    args:', '    - -y', "    - '@example/server'", '    envs: {}', '    env_keys: []',
  '    timeout: 300', '    cwd: null', '    bundled: null', 'GOOSE_MODE: auto',
);

const FULL = lines(
  'GOOSE_PROVIDER: invented', 'GOOSE_MODEL: invented-model-1', 'extensions:',
  '  developer:', '    enabled: true', '    type: builtin', '    name: developer', '    display_name: Developer',
  '    timeout: 300', '    bundled: true', '    available_tools:', '    - shell', '    - text_editor',
  '  docs:', '    enabled: false', '    type: stdio', '    name: docs', "    description: 'It''s for the docs: all'",
  '    cmd: /opt/invented/bin/docs', '    args:', '    - --port', "    - '8080'", '    envs:', '      DOCS_MODE: "quiet\\n"',
  'instructions: |-', '  Answer in short sentences.', '', '  - [keep] this & that: * as written', '  key: value',
  'recipes:', '- name: invented', '  steps:', '  - first', '  - second', '- name: other', '  steps: []',
  'plugins:', '  /Users/invented/.agents/plugins/notes:', '    enabled: true',
  "  '/Users/invented/with: colon':", '    enabled: false', 'GOOSE_MODE: smart_approve',
);

/** 32 maps, one in the other, and then one more. */
const nested = (levels: number): string =>
  lines(...Array.from({ length: levels }, (_, at) => `${' '.repeat(at)}k${at}:${at === levels - 1 ? ' 1' : ''}`));

describe('a settings file that Goose can write new without a loss', () => {
  it.each<[string, string]>([
    ['an empty file', ''],
    ['only empty lines', '\n\n'],
    ['one key', 'a: 1\n'],
    ['no line end at the end', 'a: 1'],
    ['CRLF', 'a: 1\r\nb:\r\n  c: 2\r\n'],
    ['a text of other letters', 'ß: é 漢 😀\n'],
    ['maps with other indents', lines('a:', '    b:', '          c: 1', '    d: 2', 'e: 3')],
    ['32 levels', nested(32)],
    ['a key with `_` first', '_a: 1\n'],
    ['a path as a key', '/Users/invented/.agents/plugins/a b: 1\n'],
    ['a `:` with no space in a key', 'a:b: 1\n'],
    ['a key of 1000 characters', `${'k'.repeat(1000)}: 1\n`],
    ['keys in quotes', lines("'a: b': 1", '"c d": 2', "'it''s': 3", "'1': 4", "'true': 5")],
    ['keys that begin with a word of YAML', lines('true_value: 1', 'yesterday: 2', 'none: 3', 'on_start: 4')],
    ['one key in two maps', lines('x:', '  a: 1', 'z:', '  a: 2', '  x: 3')],
    ['an empty list and an empty map', lines('a: []', 'b: {}')],
    ['plain texts', lines('a: x y - z', 'b: a:b', 'c: http://example.invalid/x', 'd: -5', 'e: -x', 'f: ?x', 'g: :x',
      'h: 1,2 [3] {4} & * ! | > % @')],
    ['texts in single quotes', lines("a: ''", "b: 'it''s'", "c: 'a: b'", "d: '[x] \\q'")],
    ['texts in double quotes', lines('a: ""', 'b: "a: b"', 'c: "\\\\ \\" \\/ \\n \\r \\t \\0 \\x41 \\u00e9 \\uE000"')],
    ['spaces after a value', 'a: 1   \nb:   \n  c: x  \n'],
    ['each block head', lines('a: |', '  x', 'b: |-', '  x', 'c: |+', '  x', 'd: >', '  x', 'e: >-', '  x', 'f: >+', '  x')],
    ['a block text with other lines', lines('a: |', '  one', '     two', '', '  - [x] & * : ? ---', '   ', '  ...', 'b: 1')],
    ['an empty line before the text of a block', lines('a: >-', '', '  x')],
    ['a block head with no text', lines('a: |', 'b: 1')],
    ['a block text in a list', lines('a:', '- |', '  x', '- y', '- k: |+', '    x', '  l: 1')],
    ['a key with nothing', lines('a:', 'b: 1')],
    ['a key with nothing at the end', 'a:\n'],
    ['a list at the indent of its key', lines('a:', '- x', '- y', 'b: 1')],
    ['a list with a deeper indent', lines('a:', '  - x', '  - y', 'b: 1')],
    ['maps in a list', lines('a:', '- b: 1', '  c: 2', '- d', "- 'e': 3", '  f:', '    g: 4', 'h: 5')],
    ['a list in a map of a list', lines('a:', '- args:', '  - x', '  name: y', '- args:', '    - z', 'b: 1')],
    ['more spaces after `-`', lines('a:', '-   b: 1', '    c: 2')],
    ['values in a list that are no key', lines('a:', '- "x: y"', '- -y', '- http://example.invalid', '- true', '- {}', '- []')],
    ['no plugins', 'plugins:\n'],
    ['no plugins, then a key', lines('plugins:', 'a: 1')],
    ['an empty map of plugins', 'plugins: {}\n'],
    ['plugins on and off', lines('plugins:', '  /a/b:', '    enabled: true', "  '/c d':", '    enabled: false', 'e: 1')],
    ['a `plugins` below the top', lines('a:', '  plugins:', '  - x')],
    ['the file that Goose wrote', WRITTEN],
    ['a full file', FULL],
    ['a full file with CRLF', FULL.replaceAll('\n', '\r\n')],
  ])('takes %s', (_name, text) => {
    expect(judge(text)).toBe('safe');
  });
});

describe('a settings file with a comment', () => {
  it.each<[string, string]>([
    ['on its own line', '# mine\na: 1\n'],
    ['after a value', 'a: 1 # mine\n'],
    ['that is a `#` in a text', 'a: "#"\n'],
    ['that is a `#` in a block text', lines('a: |', '  #x')],
    ['in a file that has another fault', 'a:\t#\n'],
  ])('is not safe with a comment %s', (_name, text) => {
    expect(judge(text)).toBe('comment');
  });
});

describe('a settings file in a form that is not proven', () => {
  it.each<[string, string]>([
    ['a tab', 'a:\t1\n'],
    ['a tab in a block text', lines('a: |', '  x\ty')],
    ['a BOM', '\uFEFFa: 1\n'],
    ['a control character', 'a: \u0001\n'],
    ['DEL', 'a: \u007f\n'],
    ['a lone CR', 'a: 1\rb: 2\n'],
    ['two CR at a line end', 'a: 1\r\r\n'],
    ['U+0085', 'a: \u0085\n'],
    ['U+2028', 'a: \u2028\n'],
    ['U+2029', 'a: \u2029\n'],
    ['a sign that YAML refuses', 'a: \uFFFE\n'],
    ['a list at the top', '- a\n'],
    ['a text at the top', 'hello\n'],
    ['an indented top', '  a: 1\n'],
    ['an empty map as the file', '{}\n'],
    ['33 levels', nested(33)],
    ['a line at no level', lines('a:', '    b: 1', '  c: 2')],
    ['a deeper line with no open key', lines('a: 1', '  b: 2')],
    ['a digit first in a key', '1: a\n'],
    ['a `-` first in a key', '-a: 1\n'],
    ['a `.` first in a key', '.a: 1\n'],
    ['a space before the `:`', 'a : 1\n'],
    ['no space after the `:`', 'a:1\n'],
    ['a key of 1001 characters', `${'k'.repeat(1001)}: 1\n`],
    ['a long key in quotes', `'${'k'.repeat(1001)}': 1\n`],
    ...['true', 'False', 'NULL', 'Yes', 'no', 'ON', 'Off', 'y', 'N']
      .map((word): [string, string] => [`the key ${word}`, `${word}: 1\n`]),
    ['a backslash in a key in double quotes', '"a\\n": 1\n'],
    ['a backslash in a key in single quotes', "'a\\b': 1\n"],
    ['a space after a key in quotes', "'a' : 1\n"],
    ['text after a key in quotes', "'a'b: 1\n"],
    ['one key two times', 'a: 1\na: 2\n'],
    ['one key with and without quotes', "'a': 1\na: 2\n"],
    ['one key in two forms of quotes', '"a": 1\n\'a\': 2\n'],
    ['one key two times in a deeper map', lines('x:', '  a: 1', '  a: 2')],
    ['one key two times in a map of a list', lines('x:', '- a: 1', '  a: 2')],
    ...['[a]', '{a: 1}', '{ }', '[', ']x', '}', ',x', '&a x', '*a', '!!str x', '|2', '|x', '> x', "'open", '"open', "'a' b",
      '"a" b', '%x', '@x', '`x', '- x', '? x', ': x', '-', '?', ':', 'a: b', 'x:', '"\\q"', '"\\uD800"', '"\\x4"', '"a\\"',
      '[] x'].map((value): [string, string] => [`the value ${value}`, `a: ${value}\n`]),
    ['a text on two lines', lines('a: x', '  more')],
    ['a text below its key', lines('a:', '  just text')],
    ['a text of a list on two lines', lines('a:', '- x', '  more')],
    ['a quoted text on two lines', lines('a: "x', '  y"')],
    ['a list in a list', lines('a:', '- - x')],
    ['a `-` alone', lines('a:', '-')],
    ['a `-` with a space alone', lines('a:', '- ')],
    ['a `-` with no space', lines('a:', '-x')],
    ['a key at the wrong column of a list', lines('a:', '- b: 1', ' c: 2')],
    ['a text at the indent of a list', lines('a:', '- x', 'b')],
    ['a list with no open key', lines('a: 1', '- x')],
    ['a list at the indent of a deeper map', lines('a:', '  b: 1', '- x')],
    ['a line of spaces before the text of a block', lines('a: |', '  ', '  x')],
    ['a line in a block text that is less deep', lines('a: |', '    x', '  y')],
    ['a block text that is not below its key', lines('a:', '- k: |', '  x')],
    ['a document start', '---\na: 1\n'],
    ['a document end', 'a: 1\n...\n'],
    ['a complex key', lines('? a', ': b')],
    ['an anchor on a key', '&a x: 1\n'],
    ['a merge key', '<<: *x\n'],
    ['plugins as a list in one line', 'plugins: []\n'],
    ['plugins as a text', 'plugins: x\n'],
    ['plugins as a block text', lines('plugins: |', '  x')],
    ['plugins as a list', lines('plugins:', '- a')],
    ['plugins as a deeper list', lines('plugins:', '  - a')],
    ['a plugin as a text', lines('plugins:', '  a: true')],
    ['a plugin with nothing', lines('plugins:', '  a:')],
    ['a plugin with nothing, then a key', lines('plugins:', '  a:', 'b: 1')],
    ['a plugin with nothing, then a plugin', lines('plugins:', '  a:', '  b:', '    enabled: true')],
    ['a plugin as an empty map', lines('plugins:', '  a: {}')],
    ['`True` for enabled', lines('plugins:', '  a:', '    enabled: True')],
    ['`yes` for enabled', lines('plugins:', '  a:', '    enabled: yes')],
    ['a text for enabled', lines('plugins:', '  a:', "    enabled: 'true'")],
    ['another key in a plugin', lines('plugins:', '  a:', '    enabled: true', '    x: 1')],
    ['no key enabled in a plugin', lines('plugins:', '  a:', '    other: true')],
    ['a list in a plugin', lines('plugins:', '  a:', '  - enabled: true')],
    ['a quoted `plugins` of another form', "'plugins': x\n"],
  ])('is not safe with %s', (_name, text) => {
    expect(judge(text)).toBe('form');
  });

  it('is not safe with bytes that are no UTF-8', () => {
    expect(judgeGooseSettings(Buffer.from([0x61, 0x3a, 0x20, 0xff, 0x0a]))).toBe('form');
  });
});

describe('the time of the check', () => {
  const MB = 1024 * 1024;
  const many = Array.from({ length: 100_000 }, (_, at) => `k${at}: v`).join('\n').slice(0, MB - 4);

  it.each<[string, string, string]>([
    ['1 MB of lines', many, 'safe'],
    ['1 MB of spaces in a line', `a: x${' '.repeat(MB)}y\n`, 'safe'],
    ['1 MB of quotes', `a: '${"''".repeat(MB / 2)}'\n`, 'safe'],
    ['1 MB of escapes', `a: "${'\\n'.repeat(MB / 2)}"\n`, 'safe'],
  ])('is short for %s', (_name, text, expected) => {
    const start = performance.now();
    expect(judge(text)).toBe(expected);
    expect(performance.now() - start).toBeLessThan(2_000);
  });
});

/** Numbers of a fixed seed (mulberry32), so that each run makes the same files. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return below => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296) * below);
  };
}

/** A made file, and the lines of it that hold a key with a value on the line. */
interface Made {
  readonly lines: string[];
  readonly scalars: number[];
}

const VALUES = ['1', 'true', 'plain words', "'it''s'", '"a\\nb"', '[]', '{}', 'http://example.invalid'];

/** A file of good parts: each map starts with two keys with a value, then maps, lists, block texts and plugins. */
function makeGood(next: (below: number) => number): Made {
  const made: Made = { lines: [], scalars: [] };
  const scalar = (indent: string, key: string): void => {
    made.scalars.push(made.lines.length);
    made.lines.push(`${indent}${key}: ${VALUES[next(VALUES.length)]}`);
  };
  const map = (indent: string, depth: number): void => {
    scalar(indent, 'first');
    scalar(indent, 'second');
    for (let at = 0; at < 1 + next(3); at += 1) {
      const key = `key${at}`;
      const kind = next(depth < 3 ? 4 : 3);
      if (kind === 0) scalar(indent, key);
      else if (kind === 1) made.lines.push(`${indent}${key}:`, `${indent}- item`, `${indent}- name: x`, `${indent}  more: y`);
      else if (kind === 2) made.lines.push(`${indent}${key}: |-`, `${indent}  text`, `${indent}  more text`);
      else {
        made.lines.push(`${indent}${key}:`);
        map(`${indent}  `, depth + 1);
      }
    }
  };
  map('', 0);
  made.lines.push('plugins:', '  /invented/a:', '    enabled: true');
  return made;
}

describe('a file of good parts with one fault', () => {
  const pick = <T,>(all: readonly T[], next: (below: number) => number): T => all[next(all.length)] as T;
  const changed = ({ lines: all }: Made, at: number, line: (old: string) => readonly string[]): string =>
    lines(...all.slice(0, at), ...line(all[at] as string), ...all.slice(at + 1));
  const FAULTS: Readonly<Record<string, (made: Made, next: (below: number) => number) => string>> = {
    comment: (made, next) => changed(made, next(made.lines.length), old => [`${old} # x`]),
    'double key': (made, next) => changed(made, pick(made.scalars, next), old => [old, old]),
    tab: (made, next) => changed(made, next(made.lines.length), old => [`${old}\t`]),
    'open quote': (made, next) =>
      changed(made, pick(made.scalars, next), old => [old.replace(/: .*$/u, next(2) === 0 ? ": 'x" : ': "x')]),
    // A line after a key with a value in the same map: one space more is below no open key.
    'wrong indent': (made, next) => changed(made, pick(made.scalars.filter(at => made.scalars.includes(at - 1) &&
      /^ */u.exec(made.lines[at] as string)?.[0] === /^ */u.exec(made.lines[at - 1] as string)?.[0]), next),
    old => [` ${old}`]),
  };

  it('is never safe, and the file without the fault is', () => {
    const next = numbers(20_261_231);
    const wrong: string[] = [];
    for (let round = 0; round < 300; round += 1) {
      const made = makeGood(next);
      if (judge(lines(...made.lines)) !== 'safe') wrong.push(`${round}: good`);
      for (const [fault, add] of Object.entries(FAULTS)) {
        if (judge(add(made, next)) === 'safe') wrong.push(`${round}: ${fault}`);
      }
    }
    expect(wrong).toEqual([]);
  });
});

describe('the settings files of a Goose', () => {
  const made: string[] = [];
  let home: string;
  const scratch = (): string => {
    const path = realpathSync(mkdtempSync(join(homedir(), 'goose-settings-')));
    made.push(path);
    return path;
  };
  beforeEach(() => { home = scratch(); });
  afterEach(() => {
    for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  const put = (path: string, content: string): void => {
    mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
    writeFileSync(path, content);
  };
  const usual = (base = home): string => join(base, '.config/goose/config.yaml');
  const moved = (base: string): string => join(base, 'config/config.yaml');
  const ofXdg = (base: string): string => join(base, 'goose/config.yaml');
  const check = (env: NodeJS.ProcessEnv = {}) => checkGooseSettings(env, home);

  it('is absent with none of the files, and safe with a file that is good', () => {
    expect(check()).toBe('absent');
    expect(check({ GOOSE_PATH_ROOT: scratch() })).toBe('absent');
    put(usual(), WRITTEN);
    expect(check()).toBe('safe');
  });

  it.each([['.config', 0], ['XDG_CONFIG_HOME', 1]])('is safe with only the file of %s', (_name, which) => {
    const xdg = scratch();
    put([usual(), ofXdg(xdg)][which] as string, 'a: 1\n');
    expect(check({ XDG_CONFIG_HOME: xdg })).toBe('safe');
  });

  it.each<[string, string]>([['# mine\n', 'comment'], ['a: [x]\n', 'form']])('judges the file in `.config`', (text, expected) => {
    put(usual(), text);
    expect(check()).toBe(expected);
    expect(check({ GOOSE_PATH_ROOT: '', XDG_CONFIG_HOME: '' })).toBe(expected);
  });

  it('judges only the file below GOOSE_PATH_ROOT when that is set', () => {
    const root = scratch();
    put(usual(), '# mine\n');
    put(ofXdg(root), '# mine\n');
    const env = { GOOSE_PATH_ROOT: root, XDG_CONFIG_HOME: root };
    expect(check(env)).toBe('absent');
    put(moved(root), 'a: [x]\n');
    expect(check(env)).toBe('form');
  });

  it('judges the file of XDG_CONFIG_HOME and the file in `.config`, because Goose can start without the variable', () => {
    const xdg = scratch();
    const env = { XDG_CONFIG_HOME: xdg };
    put(usual(), 'a: 1\n');
    put(ofXdg(xdg), '# mine\n');
    expect(check(env)).toBe('comment');
    put(ofXdg(xdg), 'a: 1\n');
    put(usual(), '# mine\n');
    expect(check(env)).toBe('comment');
    put(usual(), 'a: 1\n');
    expect(check(env)).toBe('safe');
  });

  it.each(['GOOSE_PATH_ROOT', 'XDG_CONFIG_HOME'])('can not read with a %s that is no home path', name => {
    expect(check({ [name]: 'not/absolute' })).toBe('unreadable');
  });

  it.each<[string, () => void]>([
    ['a link', () => {
      const target = join(scratch(), 'config.yaml');
      put(target, 'a: 1\n');
      mkdirSync(dirname(usual()), { recursive: true });
      symlinkSync(target, usual());
    }],
    ['in a folder that is a link', () => {
      const target = scratch();
      put(join(target, 'config.yaml'), 'a: 1\n');
      mkdirSync(join(home, '.config'), { recursive: true });
      symlinkSync(target, dirname(usual()));
    }],
    ['a folder', () => { mkdirSync(usual(), { recursive: true }); }],
    ['in a folder that others can write', () => {
      put(usual(), 'a: 1\n');
      chmodSync(dirname(usual()), 0o777);
    }],
    ['larger than 1 MB', () => put(usual(), `a: ${'x'.repeat(1024 * 1024)}\n`)],
  ])('can not read a file that is %s', (_name, plant) => {
    plant();
    expect(check()).toBe('unreadable');
  });

  it('gives no text of a file in its answer', () => {
    const PRIVATE = 'invented-private-words';
    const answers = [`# ${PRIVATE}\n`, `${PRIVATE}: [${PRIVATE}]\n`, `${PRIVATE}: 1\n`].map(text => {
      put(usual(), text);
      return check();
    });
    expect(answers).toEqual(['comment', 'form', 'safe']);
    expect(JSON.stringify(answers).includes(PRIVATE)).toBe(false);
  });
});
