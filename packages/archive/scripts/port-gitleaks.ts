import { isUtf8 } from 'node:buffer';
import { createHash } from 'node:crypto';
import { openSync, closeSync, readSync, writeFileSync } from 'node:fs';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { isLinearPattern } from '../src/redact/linear-check.ts';
import { RULE_ACCOUNTING } from '../src/redact/rule-accounting.ts';
import type { RuleDisposition } from '../src/redact/rule-accounting.ts';
import type { GitleaksRule } from '../src/redact/rules.ts';
import { readRules } from './toml-read.ts';

const MAX_PATTERN = 4096;
const MAX_DEPTH = 32;
const TAG = /^v\d{1,6}\.\d{1,6}\.\d{1,6}$/;
const PIN = /^tag=(v\d{1,6}\.\d{1,6}\.\d{1,6})\nsha256=([a-f0-9]{64})\n$/;
const BOUNDS = /^\{\d{1,4}(?:,\d{0,4})?\}/;
const NAME = /^\(\?P<[a-zA-Z_][a-zA-Z_0-9]*>/;
const SPACE = ' \\t\\n\\f\\r';

// The upstream captures in these two patterns are format markers, not the value.
const WHOLE_MATCH = new Set(['jwt-base64', 'microsoft-teams-webhook']);

const PATTERN_OVERRIDES: ReadonlyMap<string, readonly [string, string]> = new Map([
  ['gitlab-session-cookie', ['_gitlab_session=[0-9a-z]{32}', '_gitlab_session=([0-9a-z]{32})']],
  ['pkcs12-file', [String.raw`(?i)(?:^|\/)[^\/]+\.p(?:12|fx)$`, String.raw`(?i)(?:^|\/)([^\/]+\.p(?:12|fx))$`]],
  ['aws-amazon-bedrock-api-key-short-lived', [
    'bedrock-api-key-YmVkcm9jay5hbWF6b25hd3MuY29t',
    'bedrock-api-key-YmVkcm9jay5hbWF6b25hd3MuY29t[A-Za-z0-9+/=_-]*',
  ]],
  ['sentry-org-token', [
    String.raw`\bsntrys_eyJpYXQiO[a-zA-Z0-9+/]{10,200}(?:LCJyZWdpb25fdXJs|InJlZ2lvbl91cmwi|cmVnaW9uX3VybCI6)[a-zA-Z0-9+/]{10,200}={0,2}_[a-zA-Z0-9+/]{43}(?:[^a-zA-Z0-9+/]|\z)`,
    String.raw`\b(sntrys_eyJpYXQiO[a-zA-Z0-9+/]{10,200}(?:LCJyZWdpb25fdXJs|InJlZ2lvbl91cmwi|cmVnaW9uX3VybCI6)[a-zA-Z0-9+/]{10,200}={0,2}_[a-zA-Z0-9+/]{43})(?:[^a-zA-Z0-9+/]|\z)`,
  ]],
]);

interface Mode {
  readonly fold: boolean;
  readonly dotAll: boolean;
}

function otherCase(char: string): string {
  return char === char.toUpperCase() ? char.toLowerCase() : char.toUpperCase();
}

function foldedExtra(first: string, last = first): string {
  const lo = first.toLowerCase();
  const hi = last.toLowerCase();
  return `${lo <= 'k' && 'k' <= hi ? 'K' : ''}${lo <= 's' && 's' <= hi ? 'ſ' : ''}`;
}

function escapeAt(pattern: string, i: number, inClass: boolean): Result<readonly [string, number]> {
  const char = pattern[i + 1];
  if (char === undefined) return err('BAD_INPUT');
  if (char === 's') return ok([inClass ? SPACE : `[${SPACE}]`, 2]);
  if (char === 'S' && !inClass) return ok([`[^${SPACE}]`, 2]);
  if (char === 'z' && !inClass) return ok(['$', 2]);
  if (char === 'x' && pattern.startsWith('\\x60', i)) return ok(['\\x60', 4]);
  if ('"#='.includes(char)) return ok([char, 2]);
  if (char === '-' && !inClass) return ok(['-', 2]);
  if ('bBdwfnrt\\.^$|?*+()[]{}/-'.includes(char)) return ok([`\\${char}`, 2]);
  return err('BAD_INPUT');
}

/** Rewrite only the reviewed tokens in the pin. Let Node validate the result. */
export function rewriteRe2(pattern: string): Result<{ readonly source: string; readonly groups: number }> {
  if (pattern.length === 0 || pattern.length > MAX_PATTERN || /[^\x20-\x7e]/.test(pattern)) return err('BAD_INPUT');
  let mode: Mode = { fold: false, dotAll: false };
  const stack: Mode[] = [];
  const out: string[] = [];
  let captures = 0;
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern.charAt(i);
    if (char === '\\') {
      const escaped = escapeAt(pattern, i, inClass);
      if (!escaped.ok) return escaped;
      out.push(escaped.value[0]);
      i += escaped.value[1] - 1;
    } else if (inClass) {
      const range = mode.fold ? /^[A-Za-z]-[A-Za-z]/.exec(pattern.slice(i))?.[0] : undefined;
      if (range !== undefined) {
        const lo = range.charAt(0);
        const hi = range.charAt(2);
        if (lo > hi || (lo === lo.toUpperCase()) !== (hi === hi.toUpperCase())) return err('BAD_INPUT');
        out.push(range, `${otherCase(lo)}-${otherCase(hi)}${foldedExtra(lo, hi)}`);
        i += 2;
      } else if (mode.fold && /^[a-z]$/i.test(char)) {
        out.push(char, otherCase(char), foldedExtra(char));
      } else {
        out.push(char);
        inClass = char !== ']';
      }
    } else if (char === '[') {
      if (pattern.startsWith('[[:', i)) {
        if (!pattern.startsWith('[[:alnum:]]', i)) return err('BAD_INPUT');
        out.push('[A-Za-z0-9]');
        i += '[[:alnum:]]'.length - 1;
      } else if (pattern.startsWith('[\\S]', i)) {
        out.push(`[^${SPACE}]`);
        i += 3;
      } else if (pattern.startsWith('[\\s\\S-]', i)) {
        out.push('[\\s\\S]');
        i += 6;
      } else {
        out.push('[');
        inClass = true;
      }
    } else if (char === '(') {
      if (pattern.startsWith('(?i)', i)) {
        mode = { ...mode, fold: true };
        i += 3;
        continue;
      }
      if (stack.length === MAX_DEPTH) return err('BAD_INPUT');
      stack.push(mode);
      if (pattern.startsWith('(?:', i)) {
        out.push('(?:');
        i += 2;
      } else if (pattern.startsWith('(?i:', i) || pattern.startsWith('(?-i:', i)) {
        mode = { ...mode, fold: pattern.charAt(i + 2) === 'i' };
        out.push('(?:');
        i += mode.fold ? 3 : 4;
      } else if (pattern.startsWith('(?s:', i)) {
        mode = { ...mode, dotAll: true };
        out.push('(?:');
        i += 3;
      } else {
        if (pattern.charAt(i + 1) === '?') {
          const name = NAME.exec(pattern.slice(i));
          if (name === null) return err('BAD_INPUT');
          i += name[0].length - 1;
        }
        out.push('(');
        captures += 1;
      }
    } else if (char === ')') {
      const parent = stack.pop();
      if (parent === undefined) return err('BAD_INPUT');
      mode = parent;
      out.push(char);
    } else if (char === '.') {
      out.push(mode.dotAll ? '[\\s\\S]' : '[^\\n]');
    } else if (char === '{') {
      const bounds = BOUNDS.exec(pattern.slice(i))?.[0];
      out.push(bounds ?? '\\{');
      if (bounds !== undefined) i += bounds.length - 1;
    } else if (char === '}' || char === ']') {
      out.push(`\\${char}`);
    } else if (mode.fold && /^[a-z]$/i.test(char)) {
      out.push(`[${char}${otherCase(char)}${foldedExtra(char)}]`);
    } else {
      out.push(char);
    }
  }
  if (inClass || stack.length > 0) return err('BAD_INPUT');
  const source = out.join('');
  try {
    new RegExp(source, 'du');
  } catch {
    return err('BAD_INPUT');
  }
  return ok({ source, groups: captures });
}

/** Generation is complete only if the input and accounting contain the same ids. */
export function generateRules(
  text: string, tag: string, accounting: ReadonlyMap<string, RuleDisposition> = RULE_ACCOUNTING,
  report?: (id: string) => void,
): Result<string> {
  if (!TAG.test(tag)) return err('BAD_INPUT');
  const upstream = readRules(text);
  if (!upstream.ok) return upstream;
  const lines: string[] = [];
  for (const { pattern, ...rule } of upstream.value) {
    const disposition = accounting.get(rule.id);
    const override = PATTERN_OVERRIDES.get(rule.id);
    const port = override !== undefined && override[0] !== pattern ? err('BAD_INPUT') : rewriteRe2(override?.[1] ?? pattern);
    if (disposition === undefined || !port.ok || rule.secretGroup > port.value.groups
      || (rule.target === 'path' && (rule.id !== 'pkcs12-file' || disposition !== 'runner-only'))
      || (disposition === 'linear' && !isLinearPattern(port.value.source))) {
      report?.(rule.id);
      return err('BAD_INPUT');
    }
    const keywords = rule.target === 'path' ? ['.p12', '.pfx'] : rule.keywords;
    let secretGroup: GitleaksRule['secretGroup'] = 'first';
    if (rule.secretGroup > 0) secretGroup = rule.secretGroup;
    else if (WHOLE_MATCH.has(rule.id)) secretGroup = 0;
    const output: GitleaksRule = { ...rule, keywords, secretGroup, disposition, source: port.value.source };
    lines.push(`  ${JSON.stringify(output)},`);
  }
  if (accounting.size !== lines.length) return err('BAD_INPUT');
  return ok([
    '// Generated by npm run gen:rules. Do not edit.',
    "import type { GitleaksRule } from './rules.js';", '',
    `export const GENERATED_RULESET_ID = 'gitleaks-${tag}';`,
    'export const GENERATED_RULES: readonly GitleaksRule[] = [', ...lines, '];', '',
  ].join('\n'));
}

function readBounded(path: URL, maxBytes: number): Result<Buffer> {
  try {
    const fd = openSync(path, 'r');
    try {
      const bytes = Buffer.alloc(maxBytes + 1);
      let used = 0;
      for (let pass = 0; pass <= maxBytes && used < bytes.length; pass += 1) {
        const count = readSync(fd, bytes, used, bytes.length - used, null);
        if (count === 0) return ok(bytes.subarray(0, used));
        used += count;
      }
      return err('INPUT_TOO_LARGE');
    } finally {
      closeSync(fd);
    }
  } catch {
    return err('IO_ERROR');
  }
}

export function checkPin(pin: string, rules: Buffer): Result<string> {
  const match = PIN.exec(pin);
  const tag = match?.[1];
  const actual = createHash('sha256').update(rules).digest('hex');
  return tag !== undefined && actual === match?.[2] ? ok(tag) : err('BAD_INPUT');
}

/** `--check` never writes the output file. */
function run(args: readonly string[]): Result<void> {
  const check = args.length === 1 && args[0] === '--check';
  if (args.length > 0 && !check) return err('BAD_INPUT');
  const input = readBounded(new URL('../vendor/gitleaks/gitleaks.toml', import.meta.url), 512 * 1024);
  if (!input.ok) return input;
  const pin = readBounded(new URL('../vendor/gitleaks/PIN', import.meta.url), 256);
  if (!pin.ok) return pin;
  const tag = checkPin(pin.value.toString('utf8'), input.value);
  if (!tag.ok) return tag;
  if (!isUtf8(input.value)) return err('BAD_INPUT');
  const generated = generateRules(input.value.toString('utf8'), tag.value, RULE_ACCOUNTING,
    id => console.error(`Cannot port gitleaks rule: ${id}`));
  if (!generated.ok) return generated;
  const output = new URL('../src/redact/rules.generated.ts', import.meta.url);
  if (check) {
    const current = readBounded(output, 2 * 1024 * 1024);
    if (!current.ok || !current.value.equals(Buffer.from(generated.value))) {
      console.error('Run npm run gen:rules to update the generated rules.');
      return err('CONCURRENT_CHANGE');
    }
  } else {
    try {
      writeFileSync(output, generated.value);
    } catch {
      return err('IO_ERROR');
    }
  }
  return ok(undefined);
}

if (import.meta.main) {
  const outcome = run(process.argv.slice(2));
  if (!outcome.ok) {
    console.error(`Cannot generate rules: ${outcome.error.code}`);
    process.exitCode = 1;
  }
}
