// Sessions of other agents with invented text, stored through the ingest. For the tests of copies and of forget.
import { readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { isDeepStrictEqual } from 'node:util';
import { parseAddedAgent, parseAgentKey } from '@internal/contract';
import type { PromptMark, ProjectRef, SessionId } from '@internal/contract';
import type { FormRow, FormSession } from '../../packages/archive/src/agents/form.js';
import { ingestSession } from '../../packages/archive/src/agents/ingest.js';
import type { IngestOptions, IngestResult } from '../../packages/archive/src/agents/ingest.js';
import { toolUseOf } from '../../packages/archive/src/agents/tools.js';
import { storePath } from '../../packages/archive/src/guards.js';
import { createIndexer } from '../../packages/archive/src/index/writer.js';
import { redactText } from '../../packages/archive/src/redact/engine.js';
import type { RedactionRunner } from '../../packages/archive/src/redact/runner.js';
import { findHeader } from '../../packages/archive/src/store/headers.js';
import { STATE_PATH, pathsForHeader } from '../../packages/archive/src/store/paths.js';
import { raiseRecordGeneration } from '../../packages/archive/src/store/state.js';
import { unwrap } from './archive-project.js';
import { formSource } from './form-source.js';

export const AGENT_TIME = '2026-12-20T09:00:00.000Z';

export const linearRunner: RedactionRunner = {
  redact: (text, cap) => Promise.resolve(redactText(text, cap)),
  close: () => undefined,
};

export interface Said {
  readonly mark?: PromptMark;
  readonly imported?: boolean;
  readonly sub?: string;
}

const common = (sub: string | undefined) =>
  ({ nativeId: null, part: 0, time: { at: AGENT_TIME, exact: true }, sub: sub ?? null, replaces: null }) as const;

export const said = (text: string, { mark = 'later', imported = false, sub }: Said = {}): FormRow =>
  ({ ...common(sub), type: 'prompt', text, mark, imported });

export const replied = (text: string, { imported = false, sub }: Said = {}): FormRow =>
  ({ ...common(sub), type: 'answer', text, imported });

const toolCalled = (callId: string, tool: string, input: unknown, { imported = false, sub }: Said): FormRow => {
  const use = toolUseOf(unwrap(parseAgentKey('codex')), tool, input);
  return { ...common(sub), type: 'tool_call', callId, tool, use, input, imported };
};

export const called = (callId: string, command: string, said: Said = {}): FormRow =>
  toolCalled(callId, 'exec_command', { cmd: command }, said);

/** A call of Codex `write_stdin`, with its arguments as the text that Codex stores. */
export const polled = (callId: string, sessionId: unknown, chars = '', said: Said = {}): FormRow =>
  toolCalled(callId, 'write_stdin', JSON.stringify({ session_id: sessionId, chars, yield_time_ms: 10_000 }), said);

/** The result of a Codex command that still runs: its header names the session. */
export const running = (sessionId: number, output = ''): string =>
  `Chunk ID: 00ab12\nWall time: 0.2500 seconds\nProcess running with session ID ${sessionId}\n` +
  `Original token count: 0\nOutput:\n${output}`;

export const resulted = (callId: string, text: string, { imported = false, sub }: Said = {}): FormRow =>
  ({ ...common(sub), type: 'tool_result', callId, text, imported });

export const gone = ({ imported = false, sub }: Said = {}): FormRow =>
  ({ ...common(sub), type: 'dropped', what: 'picture', imported });

export interface AgentSpec {
  /** A source key, or an added name for `way: 'add'`. */
  readonly agent: string;
  readonly nativeId: string;
  readonly rows: readonly FormRow[];
  readonly way?: FormSession['way'];
  readonly copyOf?: { readonly agent: string; readonly nativeId: string };
  /** The native id of the session that started this one as a subagent. */
  readonly parent?: string;
  readonly startedAt?: string;
  /** The most rows of one chunk. */
  readonly chunk?: number;
}

export function agentSource(folder: string, spec: AgentSpec): ReturnType<typeof formSource> {
  const { agent, nativeId, rows, way = 'reader', copyOf, parent = null, startedAt = AGENT_TIME, chunk } = spec;
  return formSource({
    session: {
      agent: way === 'add' ? unwrap(parseAddedAgent(agent)) : unwrap(parseAgentKey(agent)), way, nativeId, folder,
      startedAt: { at: startedAt, exact: true },
      productVersion: null, gitBranch: null, parent,
      copyOf: copyOf === undefined ? null : { agent: unwrap(parseAgentKey(copyOf.agent)), nativeId: copyOf.nativeId },
    },
    reader: way === 'add' ? null : '1', files: { main: rows }, ...(chunk === undefined ? {} : { chunk }),
  });
}

export async function agentSession(p: ProjectRef, spec: AgentSpec, options: Partial<IngestOptions> = {}): Promise<IngestResult> {
  return unwrap(await ingestSession(p, agentSource(p.root, spec), { runner: linearRunner, ...options }));
}

/** Each stored file that a write of the session can touch: its inode, its time and its text. */
export function storedFiles(p: ProjectRef, sessionId: SessionId): Readonly<Record<string, readonly [number, number, string]>> {
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, sessionId))));
  const { events, side, source, header } = paths;
  return Object.fromEntries(Object.entries({ events, side, source, header, state: STATE_PATH }).map(([name, path]) => {
    const file = storePath(p, path);
    const { ino, mtimeMs } = statSync(file);
    return [name, [ino, mtimeMs, readFileSync(file, 'utf8')] as const];
  }));
}

/** The names of the files of `storedFiles` that were written since `before`. */
export function writtenSince(
  p: ProjectRef, sessionId: SessionId, before: ReturnType<typeof storedFiles>,
): readonly string[] {
  return Object.entries(storedFiles(p, sessionId))
    .filter(([name, now]) => !isDeepStrictEqual(before[name], now))
    .map(([name]) => name);
}

/**
 * Store a session and take its files away again. `put` puts them back and raises the record generation, as the write of
 * a reader does. A test uses it at a step that can not wait for a reader.
 */
export async function agentSessionLater(
  p: ProjectRef, spec: AgentSpec,
): Promise<{ readonly sessionId: SessionId; readonly put: () => void }> {
  const { sessionId } = await agentSession(p, spec, { indexer: createIndexer() });
  const paths = unwrap(pathsForHeader(unwrap(findHeader(p, sessionId))));
  const files = [paths.header, paths.events, paths.source, paths.side].map(path => {
    const file = storePath(p, path);
    const bytes = readFileSync(file);
    rmSync(file);
    return { file, bytes };
  });
  return {
    sessionId,
    put: () => {
      unwrap(raiseRecordGeneration(p));
      for (const { file, bytes } of files) writeFileSync(file, bytes, { mode: 0o600 });
    },
  };
}
