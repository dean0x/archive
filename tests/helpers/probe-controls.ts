import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The control of a probe check that says a value is not in the store: first that the program itself wrote the value into
 * its session files, by each way that the check claims, then that no file of the store holds it.
 */

const heldBy = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === 'object' && value !== null ? value as Readonly<Record<string, unknown>> : undefined;

/** What the raw rows hold for one call of a tool: each object with the id of the call, as one text. */
export function ofCall(value: unknown, id: string): string {
  const held = heldBy(value);
  if (held === undefined) return '';
  if (['id', 'callId', 'toolCallId'].some(key => held[key] === id)) return JSON.stringify(held);
  return Object.values(held).map(one => ofCall(one, id)).join('');
}

/** The messages of the raw rows that hold a prompt, each as a whole: with what the program put into it. */
export function messagesWith(value: unknown, prompt: string): string {
  const held = heldBy(value);
  if (held === undefined) return '';
  if (('content' in held || 'parts' in held) && JSON.stringify(held).includes(prompt)) return JSON.stringify(held);
  return Object.values(held).map(one => messagesWith(one, prompt)).join('');
}

/**
 * The ways by which the program did not write the value: each way gives what the program wrote for it, and the value. A
 * check claims a way only if this list does not name it, so one way can not stand for another.
 */
export const silentWays = (ways: Readonly<Record<string, readonly [raw: string, value: string]>>): readonly string[] =>
  Object.entries(ways).filter(([, [raw, value]]) => !raw.includes(value)).map(([way]) => way);

/** Does a file below a folder hold a text? A probe asks it of the whole store of a project. */
export const someFileHolds = (folder: string, needle: string): boolean =>
  readdirSync(folder, { recursive: true, withFileTypes: true })
    .filter(item => item.isFile())
    .some(item => readFileSync(join(item.parentPath, item.name)).includes(needle));
