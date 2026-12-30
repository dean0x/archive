// Rollout files of Codex with invented text, for the tests of the scan and of the worker.
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { constants, zstdCompressSync } from 'node:zlib';

const AT = '2026-12-29T09:00:00.000Z';

/** An id in the form of Codex, one for each number. */
export const thread = (n: number): string => `01a2c23b-2c5c-7af0-8aa7-${n.toString(16).padStart(12, '0')}`;

export interface Rollout {
  readonly cwd?: string;
  readonly at?: string;
  readonly prompts?: readonly string[];
  readonly parent?: string;
  readonly fork?: string;
  /** For a revert file. */
  readonly revert?: string;
  readonly zst?: boolean;
  /** The folder of the file below the Codex home. */
  readonly below?: string;
}

export const rolloutLine = (at: string, type: string, payload: Record<string, unknown>): string =>
  `${JSON.stringify({ timestamp: at, type, payload })}\n`;

export function rolloutText(
  id: string, { cwd = '/invented', at = AT, prompts = ['Invented request.'], parent, fork, revert }: Rollout,
): string {
  const meta = rolloutLine(at, 'session_meta', {
    id, session_id: id, timestamp: at, cwd, originator: 'archive_probe', source: 'vscode', history_mode: 'legacy',
    cli_version: '0.180.0', git: { branch: 'main' },
    ...(parent === undefined ? {} : { parent_thread_id: parent }),
    ...(fork === undefined ? {} : { forked_from_id: fork }),
    ...(revert === undefined ? {} : { history_base: { thread_id: id, end_ordinal_exclusive: 1 } }),
  });
  return meta + prompts.map(message => rolloutLine(at, 'event_msg', { type: 'user_message', message })).join('');
}

export const rolloutName = (id: string, spec: Rollout): string =>
  `rollout-2026-12-29T09-00-00-${id}${spec.revert === undefined ? '' : `_${spec.revert}`}.jsonl${spec.zst ? '.zst' : ''}`;

const packed = (text: string): Buffer => zstdCompressSync(text, { params: { [constants.ZSTD_c_checksumFlag]: 1 } });

/** Write the file of one thread below `home`, and give its path. */
export function writeRollout(home: string, id: string, spec: Rollout = {}): string {
  const path = join(home, spec.below ?? 'sessions/2026/12/29', rolloutName(id, spec));
  mkdirSync(dirname(path), { recursive: true });
  const text = rolloutText(id, spec);
  writeFileSync(path, spec.zst ? packed(text) : text);
  return path;
}
