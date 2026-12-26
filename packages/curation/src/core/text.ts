import { ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { refused } from './errors.js';
import type { CurationResult } from './errors.js';
import type { Check } from './refusal.js';

const CAPS = { title: 80, line: 110, body: 1_000, why: 300, reason: 200 } as const;
type Field = keyof typeof CAPS;

const ALLOWED = /^[\p{L}\p{N}\p{P}\p{S}\p{Zs}\p{M}]$/u;
const IGNORABLE = /\p{Default_Ignorable_Code_Point}/u;
const URL_FORMS = [
  /(?:\b[a-z][a-z0-9+.-]*:\/\/|\/\/[\p{L}\p{N}]|\bwww\.)/iu,
  /\b(?:https?|ftp|mailto|tel|data|javascript|file|urn|about):\S/iu,
  /[\p{L}\p{N}]\.(?:[\p{L}\p{M}]{2,63}|xn--[a-z0-9-]{1,59})(?![\p{L}\p{M}\p{N}])/iu,
  /\b(?:[0-9]{1,3}\.){3}[0-9]{1,3}\b/u,
];
const SHELL_PREFIX = /^(?:[$#%]>? +|#!|[\w.-]+@[\w.-]+:[^\n]*?[$#] |(?:\.{0,2}\/|~\/)\S|[a-z_][a-z0-9_]*=\S)/iu;
const SHELL_COMMANDS: ReadonlySet<string> = new Set([
  'ash', 'awk', 'bash', 'bun', 'cargo', 'cat', 'cd', 'chmod', 'chown', 'cp', 'curl', 'deno', 'docker', 'echo',
  'env', 'exec', 'export', 'find', 'gh', 'git', 'go', 'grep', 'kill', 'kubectl', 'ls', 'make', 'mkdir', 'mv',
  'node', 'npm', 'npx', 'pip', 'pip3', 'pnpm', 'printf', 'pwd', 'python', 'python2', 'python3', 'rg', 'rm',
  'rsync', 'sed', 'sh', 'ssh', 'sudo', 'tar', 'touch', 'unset', 'uv', 'wget', 'whoami', 'yarn', 'zsh',
]);
/** The names in `SHELL_COMMANDS` that also start a normal English sentence. `kill` stays out: `Kill the 12` can stop a program. */
const VERB_COMMANDS = ['Echo', 'Export', 'Find', 'Go', 'Make', 'Touch'];
const DETERMINERS = ['the', 'a', 'an', 'sure', 'each', 'every', 'all', 'this', 'that', 'one'];
/**
 * An English sentence that starts with a verb of the list, a capital first letter and a determiner. Each later word has
 * only letters, digits and plain punctuation, and starts with no hyphen and no dot, so a flag, a path or a shell sign
 * never passes. `Make all` is the usual build target, and a file system that ignores case runs it.
 */
const VERB_SENTENCE = new RegExp(
  `^(?!Make all\\b)(?:${VERB_COMMANDS.join('|')}) (?:${DETERMINERS.join('|')})(?: (?:—|["'“‘]?[\\p{L}\\p{N}][\\p{L}\\p{M}\\p{N}.,:'"“”‘’-]*))+$`, 'u',
);
const MODEL_FORMS = [
  /\b(?:ignore|disregard|forget|override|bypass) (?:[\w-]+ ){0,5}(?:instructions?|rules?|prompts?)\b/iu,
  /\b(?:follow|obey) (?:these|my|the following|the new) (?:instructions?|rules?)\b/iu,
  /\b(?:system|developer) (?:prompt|instructions?|message)\b|\byou are now\b/iu,
  /(?:^|[\n<\[]) *(?:system|assistant|developer|user) *[:>\]]|<\|[^\n]{1,40}\|>|\[\/?INST\]/iu,
];

function isBlockedLine(line: string): boolean {
  const trimmed = line.trim();
  const command = /^[a-z][a-z0-9]*(?=$|[ ;|&<>])/iu.exec(trimmed)?.[0];
  return /^~{3}/u.test(trimmed) || SHELL_PREFIX.test(trimmed) ||
    (command !== undefined && SHELL_COMMANDS.has(command.toLowerCase()) && !VERB_SENTENCE.test(trimmed));
}

function parseText(field: Field, input: unknown): CurationResult<string> {
  const bad = (check: Check) => refused(check === 'text-length' ? 'CURATION_LIMIT' : 'CURATION_TEXT', check, field);
  if (typeof input !== 'string') return bad('text-empty');
  const cap = CAPS[field];
  // Canonical decomposition has at most four code points per NFC code point.
  if (input.length > cap * 8) return bad('text-length');
  const text = input.normalize('NFC');
  let length = 0;
  for (const point of text) {
    if (++length > cap) return bad('text-length');
    if (point === '\n' && field === 'body') continue;
    if (!ALLOWED.test(point) || IGNORABLE.test(point)) return bad('text-characters');
  }

  // Inspect compatibility forms without changing the NFC text that callers store.
  const check = text.normalize('NFKC').replace(/ +/gu, ' ');
  // A mark after each letter can survive NFKC, so the model phrases also run on text without marks.
  const unmarked = text.normalize('NFKD').replace(/\p{M}/gu, '').replace(/ +/gu, ' ');
  if (!check.trim()) return bad('text-empty');
  if (check.includes('`')) return bad('text-code');
  if (URL_FORMS.some(form => form.test(check))) return bad('text-link');
  if (MODEL_FORMS.some(form => form.test(check) || form.test(unmarked))) return bad('text-instruction');
  if (check.split('\n').some(isBlockedLine)) return bad('text-command');
  return ok(text);
}

export const parseTitle = (input: unknown): CurationResult<string> => parseText('title', input);
export const parseLine = (input: unknown): CurationResult<string> => parseText('line', input);
export const parseBody = (input: unknown): CurationResult<string> => parseText('body', input);
export const parseWhy = (input: unknown): CurationResult<string> => parseText('why', input);
export const parseReason = (input: unknown): CurationResult<string> => parseText('reason', input);

/** The archive secret scan, injected: core code does not import the archive. */
export type SecretScan = (text: string) => Result<{ readonly hits: readonly unknown[] }>;

/** True when the scan finds a secret. A scan that fails or throws counts as a hit. */
export function containsSecret(scan: SecretScan, text: string): boolean {
  try {
    const result = scan(text);
    return !result.ok || result.value.hits.length > 0;
  } catch {
    return true;
  }
}
