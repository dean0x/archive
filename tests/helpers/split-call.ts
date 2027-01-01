import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { ProjectRef } from '@internal/contract';
import type { FormSource } from '../../packages/archive/src/agents/form.js';
import { ingestSession } from '../../packages/archive/src/agents/ingest.js';
import { RULE_SAMPLES } from '../../packages/archive/test/fixtures/rule-samples.js';
import { linearRunner } from './agent-session.js';
import { unwrap } from './archive-project.js';

// A call of a listed file and its result in two slices of one read. Each reader test writes the steps in the form of
// its agent, and `storeInSlices` says what the store holds after the read.

export type SplitStep =
  | { readonly kind: 'say'; readonly text: string }
  | { readonly kind: 'call'; readonly id: string; readonly path: string }
  | { readonly kind: 'result'; readonly id: string; readonly output: string };

/** The count of prompts between the call and its result, and the size of a slice in bytes. */
export const SPLIT_CASES: readonly (readonly [number, number])[] = [[3, 1], [3, 700], [1_100, 5_000]];

/** No rule masks it, so only the rule for listed files keeps it out. */
const LISTED_TEXT = 'invented-marker-4821';
const MASKED_VALUE = (RULE_SAMPLES['age-secret-key'] as { readonly text: string }).text;

/** A call of `.env`, the prompts, its result, a clean call with its result, and a prompt with a masked value. */
export function splitSteps(between: number): readonly SplitStep[] {
  return [
    { kind: 'say', text: 'Invented start.' },
    { kind: 'call', id: 'c1', path: '.env' },
    ...Array.from({ length: between }, (_, n) => ({ kind: 'say', text: `Invented prompt ${n}.` }) as const),
    { kind: 'result', id: 'c1', output: LISTED_TEXT },
    { kind: 'call', id: 'c2', path: 'a.ts' },
    { kind: 'result', id: 'c2', output: 'Invented clean.' },
    { kind: 'say', text: `Invented value ${MASKED_VALUE} end` },
  ];
}

/** What `storeInSlices` gives when the call reaches its result across the slices. */
export const KEPT_NOTHING = Object.freeze({
  outcome: 'done', inSlices: true, listedText: false, maskedValue: false,
  dropMark: true, cleanText: true, redactionMark: true, addedByOneSlice: 0,
});

/**
 * Store the session that `made` reads in slices of `sliceBytes`, then read it again in one slice. The stored rows do not
 * depend on the size of a slice, so the second read adds nothing.
 */
export async function storeInSlices(p: ProjectRef, made: (sliceBytes: number) => FormSource, sliceBytes: number) {
  let chunks = 0;
  const source = made(sliceBytes);
  const done = unwrap(await ingestSession(p, {
    ...source,
    open: from => {
      const opened = source.open(from);
      if (!opened.ok) return opened;
      return { ok: true, value: { ...opened.value, next: () => { chunks += 1; return opened.value.next(); } } };
    },
  }, { runner: linearRunner }));
  const stored = readdirSync(p.root, { recursive: true, withFileTypes: true })
    .filter(item => item.isFile()).map(item => readFileSync(join(item.parentPath, item.name), 'latin1')).join('\n');
  const again = unwrap(await ingestSession(p, made(64 * 1024 * 1024), { runner: linearRunner }));
  return {
    outcome: done.outcome, inSlices: chunks > 2, listedText: stored.includes(LISTED_TEXT), maskedValue: stored.includes(MASKED_VALUE),
    dropMark: stored.includes('[DROPPED:secret-file]'), cleanText: stored.includes('Invented clean.'),
    redactionMark: stored.includes('[REDACTED:age-secret-key]'), addedByOneSlice: again.added,
  };
}
