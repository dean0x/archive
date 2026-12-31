// Rollout files of Codex with invented text, for the tests of the scan and of the worker.
import { closeSync, createReadStream, createWriteStream, mkdirSync, openSync, writeFileSync, writeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { constants, createZstdCompress, zstdCompressSync } from 'node:zlib';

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

/** The events that one cycle of work gives: a prompt, an answer, a tool call and its result. */
export const EVENTS_PER_CYCLE = 4;

const WORDS = [
  'garden', 'lantern', 'report', 'check', 'harbor', 'window', 'ledger', 'river', 'signal', 'basket', 'copper', 'meadow',
  'parcel', 'kettle', 'ribbon', 'quarry', 'summit', 'pillow', 'anchor', 'timber', 'saddle', 'violet', 'marble', 'cradle',
];
const LOG_LINES = 997;
const RESULT_LINES = 128;

/** Words in an order that a number fixes, so a text of many cycles does not compress to almost nothing. */
const words = (seed: number, count: number): string => {
  let state = seed + 1;
  return Array.from({ length: count }, () => {
    state = (state * 48_271) % 2_147_483_647;
    return WORDS[state % WORDS.length] as string;
  }).join(' ');
};

const logLines = Array.from({ length: LOG_LINES }, (_, n) => `PASS test/${words(n, 3)} (${n % 41} tests) ${n % 907} ms`);

/**
 * About 8 KB of rows of one cycle. The prompt and the answer have no native id. The result is the bulk of the bytes,
 * as in a real session, and it holds an invented value that the redaction removes.
 */
export function workCycle(n: number): string {
  const call = `call_${n}`;
  const lines = Array.from({ length: RESULT_LINES }, (_, line) => logLines[(n * 31 + line * 7) % LOG_LINES] as string);
  const output = `Authorization: Bearer ${['sample', 'value', n].join('-')}\n${lines.join('\n')}`;
  return rolloutLine(AT, 'event_msg', { type: 'user_message', message: `Request ${n}: ${words(n, 30)}` }) +
    rolloutLine(AT, 'event_msg', { type: 'agent_message', message: `Answer ${n}: ${words(n + 1, 120)}` }) +
    rolloutLine(AT, 'response_item', {
      type: 'function_call', call_id: call, name: 'exec_command', arguments: JSON.stringify({ cmd: `npm test -- ${n}` }),
    }) +
    rolloutLine(AT, 'response_item', { type: 'function_call_output', call_id: call, output });
}

const CHUNK_CHARS = 4 * 1024 * 1024;

export interface LargeRollout {
  readonly path: string;
  readonly bytes: number;
  readonly events: number;
}

/** Write the rollout of one thread with cycles of work up to `atLeast` bytes, one chunk at a time. */
export function writeLargeRollout(home: string, id: string, spec: Rollout, atLeast: number): LargeRollout {
  const path = join(home, spec.below ?? 'sessions/2026/12/29', rolloutName(id, spec));
  mkdirSync(dirname(path), { recursive: true });
  const fd = openSync(path, 'w', 0o644);
  let bytes = 0;
  let cycles = 0;
  try {
    let chunk = rolloutText(id, { ...spec, prompts: [] });
    // Each turn adds a cycle, so the count of turns is at most `atLeast`.
    while (bytes + chunk.length < atLeast) {
      chunk += workCycle(cycles);
      cycles += 1;
      if (chunk.length >= CHUNK_CHARS) {
        bytes += writeSync(fd, chunk);
        chunk = '';
      }
    }
    if (chunk !== '') bytes += writeSync(fd, chunk);
  } finally {
    closeSync(fd);
  }
  return { path, bytes, events: cycles * EVENTS_PER_CYCLE };
}

/** Write the `.zst` form of a file next to the other sessions, as a stream, and give its path. */
export async function packRollout(from: string, to: string): Promise<void> {
  mkdirSync(dirname(to), { recursive: true });
  const packer = createZstdCompress({ params: { [constants.ZSTD_c_checksumFlag]: 1 } });
  await pipeline(createReadStream(from), packer, createWriteStream(to, { mode: 0o644 }));
}

/** Write the file of one thread below `home`, and give its path. */
export function writeRollout(home: string, id: string, spec: Rollout = {}): string {
  const path = join(home, spec.below ?? 'sessions/2026/12/29', rolloutName(id, spec));
  mkdirSync(dirname(path), { recursive: true });
  const text = rolloutText(id, spec);
  writeFileSync(path, spec.zst ? packed(text) : text);
  return path;
}
