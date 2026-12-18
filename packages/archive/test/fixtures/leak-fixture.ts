import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { ok } from '@internal/contract';
import { expect } from 'vitest';
import { bestOf } from '../../../../tests/helpers/best-of.js';
import { assistantEntry, resultEntry, text, toolUse, userEntry } from '../../../../tests/helpers/transcript.js';
import { PATH_GITLEAKS_RULES } from '../../src/redact/rules.js';
import { REDACTION_DROP, createRedactionRunner } from '../../src/redact/runner.js';
import type { ThreadRunner } from '../../src/redact/runner.js';
import { RULE_SAMPLES } from './rule-samples.js';

const workerEntry = new URL('../../dist/redact/worker-entry.js', import.meta.url);

/** Start the real thread before capture. Keep the product deadline for each probe. */
export async function warmLeakRunner(): Promise<ThreadRunner> {
  let runner: ThreadRunner | undefined;
  await bestOf(Number.POSITIVE_INFINITY, async () => {
    const trial = createRedactionRunner(workerEntry);
    try {
      const result = await trial.redact('ready', 64);
      if (result.ok && result.value.text === REDACTION_DROP.text) {
        expect(result).toEqual(ok(REDACTION_DROP));
        return false;
      }
      expect(result).toEqual(ok({ text: 'ready', redactions: 0, truncated: false }));
      runner = trial;
      return true;
    } finally {
      if (runner !== trial) trial.close();
    }
  });
  return runner ?? expect.unreachable('no redaction thread answered the warm-up probe');
}

/** One secret per rule: the byte forms that a leak would hold in a file. */
export interface Secret {
  readonly rule: string;
  /** The bytes that a leak holds: the value as it is, or as a JSON string holds it. */
  readonly forms: readonly string[];
}

export type Entry = Record<string, unknown> | string;
type Sample = (typeof RULE_SAMPLES)[string];

// A rule of the path kind judges a file name, never text. The name is no secret: the content of the file is.
export const PATH_RULES: ReadonlySet<string> = new Set(PATH_GITLEAKS_RULES.map(rule => rule.id));
export const SAMPLES = Object.entries(RULE_SAMPLES);
export const rawOf = (rule: string, { text: sample, span }: Sample): string =>
  PATH_RULES.has(rule) ? ['file', 'content', rule].join('-') : sample.slice(span[0], span[1]);

/** The raw value of a text rule is its hand-written secret span. The raw value of a path rule is a file content. */
export const SECRETS: readonly Secret[] = SAMPLES.map(([rule, sample]) => {
  const raw = rawOf(rule, sample);
  return { rule, forms: [...new Set([raw, JSON.stringify(raw).slice(1, -1)])] };
});

/** The rules whose raw value is found in the files of a folder, by a byte comparison. */
export function leaksIn(folder: string): string[] {
  return leaksOf(readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => readFileSync(join(entry.parentPath, entry.name))));
}

export function leaksOf(files: readonly Buffer[]): string[] {
  return SECRETS
    .filter(secret => secret.forms.some(form => files.some(bytes => bytes.includes(form))))
    .map(secret => secret.rule);
}

/** Four entries for each rule. Each entry gives one event. The first entry is a user prompt, as a session starts. */
export function entriesFor(cwd: string): { readonly entries: Entry[]; readonly textEvents: number; readonly droppedEvents: number } {
  const entries: Entry[] = [];
  let n = 0;
  let textEvents = 0;
  let droppedEvents = 0;
  SAMPLES.forEach(([rule, sample], index) => {
    const id = `toolu_${index}`;
    if (PATH_RULES.has(rule)) {
      // Read the file and print it: both results are dropped, whatever the content is.
      const content = rawOf(rule, sample);
      entries.push(
        userEntry((n += 1), `Use ${rule}`, {}, cwd),
        assistantEntry((n += 1), [toolUse(id, 'Read', { file_path: sample.text })], {}, cwd),
        resultEntry((n += 1), id, content, cwd),
        assistantEntry((n += 1), [toolUse(`${id}b`, 'Bash', { command: `cat ${sample.text}` })], {}, cwd),
        resultEntry((n += 1), `${id}b`, content, cwd),
      );
      droppedEvents += 2;
    } else {
      entries.push(
        userEntry((n += 1), `Use ${rule}:\n${sample.text}`, {}, cwd),
        assistantEntry((n += 1), [text(sample.text)], {}, cwd),
        assistantEntry((n += 1), [toolUse(id, 'Bash', { command: sample.text })], {}, cwd),
        resultEntry((n += 1), id, sample.text, cwd),
      );
      textEvents += 4;
    }
  });
  return { entries, textEvents, droppedEvents };
}

/** A line that is not valid JSON, and an entry of an unknown type: both hold every sample. */
export function brokenEntries(): Entry[] {
  const all = SAMPLES.map(([rule, sample]) => (PATH_RULES.has(rule) ? '' : sample.text)).join('\n');
  return [`{"type":"user","message":${all}`, { type: 'unknown-type', note: all }];
}

/** Every raw value in one string, for input that a hook or a command must not repeat. */
export const hostile = (): string => SECRETS.map(secret => secret.forms[0]).join(' ');
