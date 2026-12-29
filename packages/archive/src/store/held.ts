import { err, ok, parseHeldLine } from '@internal/contract';
import type { HeldLine, ProjectRef, Result } from '@internal/contract';
import { appendPrivate, truncateToLastNewline } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { scanJsonl } from './jsonl.js';
import { HELD_PATH } from './paths.js';

/**
 * `held.jsonl`: the keyed digests of the first prompts of each forgotten session, and each held session that the
 * person let in. Lines are only added.
 */

const MAX_HELD_LINES = 1_000_000;

export interface HeldList {
  /** The digests of each forgotten session, one list for each line. */
  readonly forgotten: readonly (readonly string[])[];
  /** The sessions that are not held back. */
  readonly letIn: ReadonlySet<string>;
}

/**
 * A missing file holds nothing. A damaged line, or a line of a later version, gives an error and no list: a caller
 * then lets no new session in. An incomplete last line is not read.
 */
export function readHeld(p: ProjectRef): Result<HeldList> {
  const forgotten: (readonly string[])[] = [];
  const letIn = new Set<string>();
  let lines = 0;
  const scanned = scanJsonl(p, HELD_PATH, parseHeldLine, line => {
    lines += 1;
    if (lines > MAX_HELD_LINES) return err('INPUT_TOO_LARGE');
    if ('let_in' in line) letIn.add(line.let_in);
    else forgotten.push(line.digests);
    return ok(true);
  });
  return scanned.ok || scanned.error.code === 'NOT_FOUND' ? ok({ forgotten, letIn }) : scanned;
}

/**
 * Append the lines and flush them. Call it under the main lock. An incomplete last line of an earlier crash is cut
 * first, so the new lines start clean. No complete line changes.
 */
export function appendHeld(p: ProjectRef, lines: readonly HeldLine[]): Result<void> {
  if (lines.length === 0) return ok(undefined);
  const parsed: HeldLine[] = [];
  for (const line of lines) {
    const checked = parseHeldLine(line);
    if (!checked.ok) return checked;
    parsed.push(checked.value);
  }
  const guard = guardPath(p, HELD_PATH, 'write');
  if (!guard.ok) return guard;
  const path = storePath(p, HELD_PATH);
  const repaired = truncateToLastNewline(path);
  if (!repaired.ok) return repaired;
  return appendPrivate(path, parsed.map(line => `${JSON.stringify(line)}\n`).join(''));
}
