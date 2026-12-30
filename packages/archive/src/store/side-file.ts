import { isUtf8 } from 'node:buffer';
import { SIDE_FILE_MAX_BYTES, SIDE_LIST_MAX, ok, parseJson, parseSideFile } from '@internal/contract';
import type { ProjectRef, PromptMark, Result, SeqRange, SessionHeader, SessionId, SideFile } from '@internal/contract';
import { readPrivate } from '../fsx.js';
import { guardPath, storePath } from '../guards.js';
import { pathsForHeader } from './paths.js';
import type { SessionPaths } from './paths.js';

/**
 * How the side file of a session of another agent is read, and what its facts mean. This module loads no redaction
 * rules, so the recall engine can use it. `agent-file.ts` writes the file.
 */

export interface StoredSideFile {
  readonly state: 'known';
  readonly side: SideFile;
  /** The whole document, with the fields that this version does not know. */
  readonly raw: Readonly<Record<string, unknown>>;
}

/**
 * `unknown`: the file is missing, damaged or too large, so the agent is not known. `later`: a later version wrote
 * it. A reader treats both as agent not known. A writer replaces the first and leaves the second.
 */
export type SideRecord = StoredSideFile | { readonly state: 'unknown' } | { readonly state: 'later' };

const UNKNOWN: SideRecord = Object.freeze({ state: 'unknown' });
const LATER: SideRecord = Object.freeze({ state: 'later' });

function decode(bytes: Buffer): SideRecord {
  if (!isUtf8(bytes)) return UNKNOWN;
  const json = parseJson(bytes.toString('utf8'));
  if (!json.ok || typeof json.value !== 'object' || json.value === null) return UNKNOWN;
  const raw = json.value as Readonly<Record<string, unknown>>;
  if (Number.isSafeInteger(raw.v) && (raw.v as number) > 1) return LATER;
  const side = parseSideFile(raw);
  return side.ok ? { state: 'known', side: side.value, raw } : UNKNOWN;
}

/** A link, another owner, another mode or a read error is an error, not an unknown agent. */
export function readSideFile(p: ProjectRef, paths: SessionPaths): Result<SideRecord> {
  const guard = guardPath(p, paths.side, 'read');
  if (!guard.ok) return guard;
  const bytes = readPrivate(storePath(p, paths.side), SIDE_FILE_MAX_BYTES);
  if (bytes.ok) return ok(decode(bytes.value));
  return bytes.error.code === 'NOT_FOUND' || bytes.error.code === 'INPUT_TOO_LARGE' ? ok(UNKNOWN) : bytes;
}

/** Ids of other agents have UUID version 8. Claude Code keeps its own ids. */
export const isOtherAgent = (id: SessionId): boolean => id.charAt(14) === '8';

/**
 * The side file of a session of another agent. A session of Claude Code has none. A side file that can not be read
 * says nothing: the agent is not known, and the session joins no family by it.
 */
export function sideOf(p: ProjectRef, header: SessionHeader): SideFile | undefined {
  if (!isOtherAgent(header.session_id)) return undefined;
  const paths = pathsForHeader(header);
  if (!paths.ok) return undefined;
  const record = readSideFile(p, paths.value);
  return record.ok && record.value.state === 'known' ? record.value.side : undefined;
}

export const within = (ranges: readonly SeqRange[], seq: number): boolean =>
  ranges.some(([first, last]) => seq >= first && seq <= last);

/**
 * A prompt that can be a message of a person, or one that another agent wrote. The mark `no` proves that no person
 * typed it here.
 */
export const isMessage = (mark: PromptMark, imported: boolean): boolean => mark !== 'no' || imported;

/**
 * The lists that are at their limit. Such a list can lack entries, so a session with one is in class 3 for lessons.
 * Test the file as it was read, not a cut copy.
 */
export function fullSideLists(side: SideFile): readonly (keyof typeof SIDE_LIST_MAX)[] {
  const names = Object.keys(SIDE_LIST_MAX) as (keyof typeof SIDE_LIST_MAX)[];
  return names.filter(name => side[name].length >= SIDE_LIST_MAX[name]);
}

/**
 * The file with only the entries up to `lastSeq`. A stop between the side file and the events leaves entries above
 * the event count of the session: a reader ignores them, and the next write replaces them. A prompt counts by the
 * seq of its first piece.
 */
export function sideFileUpTo(side: SideFile, lastSeq: number): SideFile {
  const cut = (ranges: readonly SeqRange[]): readonly SeqRange[] => ranges
    .filter(([first]) => first <= lastSeq)
    .map(([first, last]): SeqRange => [first, Math.min(last, lastSeq)]);
  return {
    ...side,
    imported: cut(side.imported),
    estimated: cut(side.estimated),
    undone: cut(side.undone),
    prompts: side.prompts.filter(([seq]) => seq <= lastSeq),
    replaced: side.replaced.filter(([old, present]) => old <= lastSeq && present <= lastSeq),
  };
}
