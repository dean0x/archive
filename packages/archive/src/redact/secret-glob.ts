/**
 * Rule 7 for a glob. A shell or a search tool expands a glob to file names that the text does not show, so the rule
 * asks whether the glob can name a listed file. The answer errs to yes: a wrong yes drops one result, and a wrong no
 * keeps a secret file.
 *
 * A glob holds `*` (any text), `?` (one character), `[...]` (a class) and `{a,b}` (a group). The word is judged by its
 * last path component, in lower case. A component with no literal character, such as `*` or `????`, names no file.
 */

/** The path in lower case with `/` separators, without empty and `.` parts, and with each `..` applied. */
export function normalPath(path: string): string {
  const parts: string[] = [];
  for (const part of path.trim().replaceAll('\\', '/').toLowerCase().split('/')) {
    if (part === '' || part === '.') continue;
    if (part === '..' && parts.length > 0 && parts.at(-1) !== '..') parts.pop();
    else parts.push(part);
  }
  return parts.join('/');
}

/** The JSON form of a text with a space for each line break, tab and backslash. So a word does not start with their letter. */
export const withoutJsonEscapes = (json: string): string => json.replaceAll(/\\[nrt\\]/gu, ' ');

export interface ListedNames {
  /** Names that stand alone, such as `.npmrc`. */
  readonly exact: readonly string[];
  /** Names that start a longer name, such as `id_rsa`. */
  readonly prefixes: readonly string[];
  /** Names that end a longer name, such as `.pem`. */
  readonly suffixes: readonly string[];
  /** The listed path of two components. */
  readonly dockerConfig: string;
}

export type ListedPathTest = (path: string) => boolean;

/** A word longer than this is not parsed. It counts as a hit. */
export const MAX_GLOB_WORD_LENGTH = 1_024;
/** A word that expands to more names than this is not judged name by name. It counts as a hit. */
export const MAX_GLOB_VARIANTS = 64;
/** A word that opens more brace groups than this is not judged. It counts as a hit. */
export const MAX_GLOB_GROUPS = 64;
// A class that lists more members than this, or holds a range or a negation, stands for any one character.
const MAX_CLASS_MEMBERS = 4;
const MAX_EXPANSION_PASSES = 128;
// A name that ends a glob after a `*` or sits between two of them must hold more than a stray letter.
const MIN_TAIL_LENGTH = 2;
const MIN_MIDDLE_LENGTH = 3;
const ANY_ONE = '?';
const ANY_TEXT = '*';

type Kind = 'exact' | 'prefix' | 'suffix';

interface Stem {
  readonly text: string;
  readonly kind: Kind;
}

const hasLiteral = (text: string): boolean => /[^*?]/u.test(text);
const sameChar = (pattern: string | undefined, name: string | undefined): boolean => pattern === ANY_ONE || pattern === name;

/** The pattern and the name agree character by character from their starts, as far as the shorter one reaches. */
function alignedFromStart(pattern: string, name: string): boolean {
  const count = Math.min(pattern.length, name.length);
  for (let i = 0; i < count; i += 1) if (!sameChar(pattern[i], name[i])) return false;
  return true;
}

/** The pattern and the name agree character by character from their ends, as far as the shorter one reaches. */
function alignedFromEnd(pattern: string, name: string): boolean {
  const count = Math.min(pattern.length, name.length);
  for (let i = 1; i <= count; i += 1) if (!sameChar(pattern[pattern.length - i], name[name.length - i])) return false;
  return true;
}

/**
 * The whole text matches the pattern, where `*` is any text and `?` is one character. The loop ends because each
 * step moves `text` position or its restart mark forward, so it runs at most the pattern length times the text length.
 */
function globMatches(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && sameChar(pattern[p], text[t])) {
      p += 1;
      t += 1;
    } else if (pattern[p] === ANY_TEXT) {
      star = p;
      mark = t;
      p += 1;
    } else if (star >= 0) {
      mark += 1;
      p = star + 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === ANY_TEXT) p += 1;
  return p === pattern.length;
}

/** The text between the first brace group that has a top-level comma, and its bounds. */
function findBraceGroup(text: string): { readonly open: number; readonly close: number } | undefined {
  for (let open = text.indexOf('{'); open >= 0; open = text.indexOf('{', open + 1)) {
    let depth = 0;
    let comma = false;
    for (let i = open + 1; i < text.length; i += 1) {
      const char = text[i];
      if (char === '{') depth += 1;
      else if (char === ',' && depth === 0) comma = true;
      else if (char === '}' && depth > 0) depth -= 1;
      else if (char === '}') {
        if (comma) return { open, close: i };
        break;
      }
    }
  }
  return undefined;
}

function splitTopLevel(text: string): readonly string[] {
  const parts: string[] = [];
  let depth = 0;
  let from = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '{') depth += 1;
    else if (char === '}' && depth > 0) depth -= 1;
    else if (char === ',' && depth === 0) {
      parts.push(text.slice(from, i));
      from = i + 1;
    }
  }
  parts.push(text.slice(from));
  return parts;
}

/** The first class that has a closing bracket: its bounds and the characters between them. */
function findClass(text: string): { readonly open: number; readonly close: number; readonly body: string } | undefined {
  const open = text.indexOf('[');
  if (open < 0) return undefined;
  const negated = text[open + 1] === '!' || text[open + 1] === '^';
  // A closing bracket right after the opening one, or after its negation, is a member. If the first class has no
  // closing bracket, no later class has one.
  const close = text.indexOf(']', open + (negated ? 3 : 2));
  return close < 0 ? undefined : { open, close, body: text.slice(open + 1, close) };
}

/** The texts that replace the first group or class of the text, or undefined if it has none. */
function expandOnce(text: string): readonly string[] | undefined {
  const cls = findClass(text);
  if (cls !== undefined) {
    const members = [...new Set(cls.body)];
    const any = /^[!^]/u.test(cls.body) || cls.body.includes('-') || members.length > MAX_CLASS_MEMBERS;
    const options = any ? [ANY_ONE] : members;
    return options.map(option => `${text.slice(0, cls.open)}${option}${text.slice(cls.close + 1)}`);
  }
  const group = findBraceGroup(text);
  if (group === undefined) return undefined;
  const { open, close } = group;
  return splitTopLevel(text.slice(open + 1, close)).map(option => `${text.slice(0, open)}${option}${text.slice(close + 1)}`);
}

/** The names that the groups and classes of a word stand for, or undefined if there are too many. */
function variantsOf(word: string): readonly string[] | undefined {
  const done: string[] = [];
  let pending: readonly string[] = [word];
  for (let pass = 0; pending.length > 0; pass += 1) {
    if (pass > MAX_EXPANSION_PASSES) return undefined;
    const next: string[] = [];
    for (const text of pending) {
      const parts = expandOnce(text);
      if (parts === undefined) done.push(text);
      else next.push(...parts);
      if (done.length + next.length > MAX_GLOB_VARIANTS) return undefined;
    }
    pending = next;
  }
  return done;
}

/**
 * Build the test of a word that holds a glob character. `isListed` judges a name that holds no `*` or `?`.
 */
export function createGlobTest(listed: ListedNames, isListed: ListedPathTest): (word: string) => boolean {
  const anchored: readonly Stem[] = [
    ...listed.exact.map(text => ({ text, kind: 'exact' as const })),
    ...listed.prefixes.map(text => ({ text, kind: 'prefix' as const })),
    ...listed.suffixes.map(text => ({ text, kind: 'suffix' as const })),
  ];
  // A glob can stand in front of a name and hide its dot: `*npmrc`.
  const bare = anchored.filter(stem => stem.text.startsWith('.')).map(stem => ({ ...stem, text: stem.text.slice(1) }));
  const named: readonly Stem[] = [...anchored, ...bare];
  const [dockerDir = '', dockerFile = ''] = listed.dockerConfig.split('/');

  /** The component has no `*`. It must be a whole listed name. */
  function wholeName(name: string): boolean {
    if (!/[*?]/u.test(name)) return isListed(name);
    return hasLiteral(name) && anchored.some(stem => {
      if (stem.kind === 'exact') return name.length === stem.text.length && alignedFromStart(name, stem.text);
      if (stem.kind === 'prefix') return name.length >= stem.text.length && alignedFromStart(name, stem.text);
      return name.length >= stem.text.length && alignedFromEnd(name, stem.text);
    });
  }

  /** The text before the first `*`: it starts the name. */
  function startsName(head: string): boolean {
    return hasLiteral(head) && anchored.some(stem => {
      if (stem.kind === 'suffix') return false;
      return (stem.kind === 'prefix' || head.length <= stem.text.length) && alignedFromStart(head, stem.text);
    });
  }

  /** The text after the last `*`: it ends the name or holds a whole listed name. */
  function endsName(tail: string): boolean {
    if (!hasLiteral(tail) || tail.length < MIN_TAIL_LENGTH) return false;
    return named.some(stem => {
      if (stem.kind === 'suffix') return alignedFromEnd(tail, stem.text);
      if (stem.kind === 'prefix' && tail.length >= stem.text.length && alignedFromStart(tail, stem.text)) return true;
      return tail.length <= stem.text.length && alignedFromEnd(tail, stem.text);
    });
  }

  /** The text between two `*`: it starts a listed name. */
  function insideName(middle: string): boolean {
    return hasLiteral(middle) && middle.length >= MIN_MIDDLE_LENGTH && named.some(stem =>
      (stem.kind === 'prefix' || middle.length <= stem.text.length) && alignedFromStart(middle, stem.text));
  }

  function namesDockerConfig(components: readonly string[]): boolean {
    const [dir = '', file = ''] = components.slice(-2);
    return components.length >= 2 && globMatches(dir, dockerDir) && globMatches(file, dockerFile) &&
      (hasLiteral(dir) || hasLiteral(file));
  }

  function variantNamesFile(variant: string): boolean {
    // A glob with a `/` at its end names folders. Many patterns of `sed` have this form too.
    if (variant.endsWith('/')) return false;
    const components = normalPath(variant).split('/');
    const name = components.at(-1) ?? '';
    if (name === '') return false;
    if (namesDockerConfig(components)) return true;
    const parts = name.split(ANY_TEXT);
    if (parts.length === 1) return wholeName(name);
    const [head = '', ...rest] = parts;
    const tail = rest.pop() ?? '';
    return startsName(head) || endsName(tail) || rest.some(insideName);
  }

  return word => {
    if (word.length > MAX_GLOB_WORD_LENGTH || word.split('{').length - 1 > MAX_GLOB_GROUPS) return true;
    return splitTopLevel(word).some(part => {
      const variants = variantsOf(part);
      return variants === undefined || variants.some(variantNamesFile);
    });
  };
}
