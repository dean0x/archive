// Sessions of other agents with invented text, stored through the ingest. For the tests of copies and of forget.
import { parseAddedAgent, parseAgentKey } from '@internal/contract';
import type { PromptMark, ProjectRef } from '@internal/contract';
import type { FormRow, FormSession } from '../../packages/archive/src/agents/form.js';
import { ingestSession } from '../../packages/archive/src/agents/ingest.js';
import type { IngestOptions, IngestResult } from '../../packages/archive/src/agents/ingest.js';
import { toolUseOf } from '../../packages/archive/src/agents/tools.js';
import { redactText } from '../../packages/archive/src/redact/engine.js';
import type { RedactionRunner } from '../../packages/archive/src/redact/runner.js';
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

export const called = (callId: string, command: string, { imported = false, sub }: Said = {}): FormRow => {
  const input = { cmd: command };
  const use = toolUseOf(unwrap(parseAgentKey('codex')), 'exec_command', input);
  return { ...common(sub), type: 'tool_call', callId, tool: 'exec_command', use, input, imported };
};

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
  readonly startedAt?: string;
  /** The most rows of one chunk. */
  readonly chunk?: number;
}

export function agentSource(folder: string, spec: AgentSpec): ReturnType<typeof formSource> {
  const { agent, nativeId, rows, way = 'reader', copyOf, startedAt = AGENT_TIME, chunk } = spec;
  return formSource({
    session: {
      agent: way === 'add' ? unwrap(parseAddedAgent(agent)) : unwrap(parseAgentKey(agent)), way, nativeId, folder,
      startedAt: { at: startedAt, exact: true },
      productVersion: null, gitBranch: null,
      copyOf: copyOf === undefined ? null : { agent: unwrap(parseAgentKey(copyOf.agent)), nativeId: copyOf.nativeId },
    },
    reader: way === 'add' ? null : '1', files: { main: rows }, ...(chunk === undefined ? {} : { chunk }),
  });
}

export async function agentSession(p: ProjectRef, spec: AgentSpec, options: Partial<IngestOptions> = {}): Promise<IngestResult> {
  return unwrap(await ingestSession(p, agentSource(p.root, spec), { runner: linearRunner, ...options }));
}
