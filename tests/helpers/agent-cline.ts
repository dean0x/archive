// Sessions of Cline with invented text, in the form of its files: `<id>/<id>.messages.json` with the manifest
// `<id>/<id>.json` beside it, and one more document for each helper session. It loads no application code, so a child
// process can write a document with it.
import { mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type Raw = Record<string, unknown>;

export const CLINE_SESSION = '1798534800000_ab12c';
export const CLINE_START = '2026-12-29T09:00:00.000Z';
export const CLINE_VERSION = '3.0.77';

export const clineText = (text: string): Raw => ({ type: 'text', text });

/** The form of a prompt: the tag that Cline puts around each input of a turn. */
export const typedText = (text: string, mode = 'act'): string => `<user_input mode="${mode}">${text}</user_input>`;

export const clineUser = (id: string | undefined, content: unknown, more: Raw = {}): Raw =>
  ({ ...(id === undefined ? {} : { id }), role: 'user', content, ts: Date.parse(CLINE_START) + 1_000, ...more });

export const clineAnswer = (id: string | undefined, content: unknown, more: Raw = {}): Raw =>
  ({ ...clineUser(id, content, more), role: 'assistant' });

export const clinePrompt = (id: string | undefined, text: string, more: Raw = {}): Raw =>
  clineUser(id, [clineText(typedText(text))], more);

export const clineCall = (id: string, name: string, input: unknown): Raw => ({ type: 'tool_use', id, name, input });

export const clineResult = (callId: string, content: unknown): Raw =>
  ({ type: 'tool_result', tool_use_id: callId, name: 'invented', content });

export interface ClineSpec {
  readonly id?: string;
  readonly cwd: string;
  readonly messages?: readonly Raw[];
  readonly startedAt?: string;
  /** Members of the manifest that replace the ones of a session of a person. */
  readonly manifest?: Raw;
  /** Members of `metadata` of the manifest. */
  readonly metadata?: Raw;
  /** Members of the document. */
  readonly document?: Raw;
}

export const sessionFolder = (sessions: string, id = CLINE_SESSION): string => join(sessions, id);
export const manifestPath = (sessions: string, id = CLINE_SESSION): string =>
  join(sessionFolder(sessions, id), `${id}.json`);
export const documentPath = (sessions: string, id = CLINE_SESSION, name = id): string =>
  join(sessionFolder(sessions, id), `${name}.messages.json`);

export function manifestOf({ id = CLINE_SESSION, cwd, startedAt = CLINE_START, manifest = {}, metadata = {} }: ClineSpec): Raw {
  return {
    version: 1, session_id: id, source: 'cli', pid: 4242, started_at: startedAt, status: 'completed', interactive: true,
    provider: 'invented', model: 'invented/model', cwd, workspace_root: cwd, prompt: typedText('Invented first prompt.'),
    metadata: { title: 'Invented', sessionHistoryOrigin: { mode: 'user', version: CLINE_VERSION }, ...metadata },
    ...manifest,
  };
}

export function documentOf({ id = CLINE_SESSION, messages = [], document = {} }: Partial<ClineSpec>): Raw {
  return {
    version: 1, updated_at: CLINE_START, agent: 'lead', sessionId: id,
    origin: { source: 'cli', mode: 'user', sessionId: id, version: CLINE_VERSION }, messages, ...document,
  };
}

/** The bytes of a document as Cline writes them: two spaces for each level. */
export const documentText = (spec: Partial<ClineSpec>): string => `${JSON.stringify(documentOf(spec), null, 2)}\n`;

/** Give a file an old time, so that a reader does not take it for one that is written just now. */
export const age = (path: string): void => utimesSync(path, new Date(), new Date('2026-01-01T00:00:00Z'));

/** Write the document of a session, or of a helper with `name`, in place. */
export function writeDocument(sessions: string, spec: Partial<ClineSpec>, name?: string): string {
  const id = spec.id ?? CLINE_SESSION;
  mkdirSync(sessionFolder(sessions, id), { recursive: true });
  const path = documentPath(sessions, id, name ?? id);
  writeFileSync(path, documentText(spec));
  return path;
}

/** Write the manifest and the document of one session, and give the path of the document. */
export function writeCline(sessions: string, spec: ClineSpec): string {
  const id = spec.id ?? CLINE_SESSION;
  mkdirSync(sessionFolder(sessions, id), { recursive: true });
  writeFileSync(manifestPath(sessions, id), JSON.stringify(manifestOf(spec), null, 2));
  return writeDocument(sessions, spec);
}
