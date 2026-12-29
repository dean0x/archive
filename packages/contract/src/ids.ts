import { NAMES } from './names.js';
import { err, ok } from './result.js';
import type { Result } from './result.js';

declare const id: unique symbol;
export type SessionId = string & { readonly [id]: 'session' };
export type ProjectId = string & { readonly [id]: 'project' };
export type AgentId = string & { readonly [id]: 'agent' };
export type Checkout = 'p' | `l:${string}` | null;
export type Citation = { readonly sessionId: SessionId; readonly seq: number };

const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const PROJECT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const AGENT_ID = /^[A-Za-z0-9_-]{1,64}$/;
const CHECKOUT_NAME = /^[A-Za-z0-9._-]{1,64}$/;
const COMMIT_SHA = /^[0-9a-f]{40}$/;
const ITEM_ID = /^[A-Za-z0-9._:/-]{1,200}$/;
const SESSION_PREFIX = /^[0-9a-f]{8}$/;
const SOURCE_HASH = /^h:[0-9a-f]{32}$/;
const HASH = /^[0-9a-f]{64}$/;
const ANCHOR_SUFFIX = /^[a-z0-9-]{1,40}$/;
const QUEUE_STEM = /^([0-9]{1,16})-[A-Za-z0-9_-]+$/;
const STAGING_STEM = /^(.+)\.([1-9][0-9]{0,15})\.[A-Za-z0-9_-]+$/;
const NO_PATH_PARTS = /[/\\\u0000-\u001f\u007f]/;
const PLAIN_NATIVE_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/;
const ROW_TYPE_NAME = /^[A-Za-z0-9][A-Za-z0-9._:/-]{0,63}$/;

export function isSessionId(input: unknown): input is SessionId {
  return typeof input === 'string' && SESSION_ID.test(input);
}

export function isProjectId(input: unknown): input is ProjectId {
  return typeof input === 'string' && PROJECT_ID.test(input);
}

export function isAgentId(input: unknown): input is AgentId {
  return typeof input === 'string' && AGENT_ID.test(input);
}

export function isCheckout(input: unknown): input is Checkout {
  if (input === null || input === 'p') return true;
  if (typeof input !== 'string' || input.length > 66 || !input.startsWith('l:')) return false;
  const name = input.slice(2);
  return CHECKOUT_NAME.test(name) && name !== '.' && name !== '..';
}

export function isCommitSha(input: unknown): input is string {
  return typeof input === 'string' && COMMIT_SHA.test(input);
}

export function isItemId(input: unknown): input is string {
  return typeof input === 'string' && ITEM_ID.test(input);
}

export function isEventAgent(input: unknown): input is 'main' | `sub:${AgentId}` {
  if (input === 'main') return true;
  return typeof input === 'string' && input.length <= 68 && input.startsWith('sub:') && isAgentId(input.slice(4));
}

export function isHash(input: unknown): input is string {
  return typeof input === 'string' && HASH.test(input);
}

/** A native id of another agent as the store holds it: plain text of this form, else its keyed hash. */
export function isStoredNativeId(input: unknown): input is string {
  return typeof input === 'string' && (PLAIN_NATIVE_ID.test(input) || SOURCE_HASH.test(input));
}

/** The name of a row type as the store holds it. A keyed hash has this form too. */
export function isRowTypeName(input: unknown): input is string {
  return typeof input === 'string' && ROW_TYPE_NAME.test(input);
}

export function isFileComponent(input: string): boolean {
  return input.length > 0 && input.length <= 255 && input !== '.' && input !== '..' && !NO_PATH_PARTS.test(input);
}

function isDecimal(input: string): boolean {
  return /^(0|[1-9][0-9]{0,15})$/.test(input) && Number.isSafeInteger(Number(input));
}

export function isSourceUid(input: unknown): input is string {
  if (typeof input !== 'string' || input.length > 53) return false;
  const colon = input.lastIndexOf(':');
  const key = input.slice(0, colon);
  return colon > 0 && (isSessionId(key) || SOURCE_HASH.test(key)) && isDecimal(input.slice(colon + 1));
}

export function parseSessionId(input: unknown): Result<SessionId> {
  return isSessionId(input) ? ok(input) : err('BAD_INPUT');
}

export function parseProjectId(input: unknown): Result<ProjectId> {
  return isProjectId(input) ? ok(input) : err('BAD_INPUT');
}

export function parseAgentId(input: unknown): Result<AgentId> {
  return isAgentId(input) ? ok(input) : err('BAD_INPUT');
}

export function parseCheckout(input: unknown): Result<Checkout> {
  return isCheckout(input) ? ok(input) : err('BAD_INPUT');
}

export function parseCommitSha(input: unknown): Result<string> {
  return isCommitSha(input) ? ok(input) : err('BAD_INPUT');
}

function citationParts(input: unknown): readonly [string, number] | undefined {
  if (typeof input !== 'string' || input.length > 53) return undefined;
  const hash = input.indexOf('#');
  const seq = input.slice(hash + 1);
  if (hash < 0 || seq === '0' || !isDecimal(seq)) return undefined;
  return [input.slice(0, hash), Number(seq)];
}

export function isCitation(input: unknown): input is string {
  const parts = citationParts(input);
  return parts !== undefined && isSessionId(parts[0]);
}

export function isRecallCitation(input: unknown): input is string {
  const parts = citationParts(input);
  return parts !== undefined && (isSessionId(parts[0]) || SESSION_PREFIX.test(parts[0]));
}

export function parseCitation(input: unknown): Result<Citation> {
  const parts = citationParts(input);
  return parts !== undefined && isSessionId(parts[0])
    ? ok({ sessionId: parts[0], seq: parts[1] }) : err('BAD_INPUT');
}

export function parseFeedbackId(input: unknown): Result<string> {
  if (typeof input !== 'string' || input.length > 19 || !input.startsWith('fb-')) return err('BAD_INPUT');
  const seq = input.slice(3);
  return seq !== '0' && isDecimal(seq) ? ok(input) : err('BAD_INPUT');
}

export function parseAnchorSiblingName(input: unknown): Result<string> {
  const { anchor, anchorPrefix, gitStoreDir } = NAMES;
  if (typeof input !== 'string' || input.length > anchorPrefix.length + 40 ||
    input === anchor || input === gitStoreDir || !input.startsWith(anchorPrefix) || !ANCHOR_SUFFIX.test(input.slice(anchorPrefix.length))) {
    return err('BAD_INPUT');
  }
  return ok(input);
}

export function subagentFileId(input: string): AgentId | undefined {
  const { subagentPrefix, jsonlSuffix } = NAMES;
  if (input.length > subagentPrefix.length + 64 + jsonlSuffix.length ||
    !input.startsWith(subagentPrefix) || !input.endsWith(jsonlSuffix)) return undefined;
  const agentId = input.slice(subagentPrefix.length, -jsonlSuffix.length);
  return isAgentId(agentId) ? agentId : undefined;
}

export function parseSubagentFileName(input: unknown): Result<AgentId> {
  const agentId = typeof input === 'string' ? subagentFileId(input) : undefined;
  return agentId === undefined ? err('BAD_INPUT') : ok(agentId);
}

export function parseIndexName(input: unknown): Result<number> {
  const { indexPrefix, databaseSuffix } = NAMES;
  if (typeof input !== 'string' || input.length > indexPrefix.length + 16 + databaseSuffix.length ||
    !input.startsWith(indexPrefix) || !input.endsWith(databaseSuffix)) return err('BAD_INPUT');
  const generation = input.slice(indexPrefix.length, -databaseSuffix.length);
  return isDecimal(generation) ? ok(Number(generation)) : err('BAD_INPUT');
}

export function parseQueueName(input: unknown): Result<string> {
  if (typeof input !== 'string' || !isFileComponent(input) || !input.endsWith(NAMES.jsonSuffix)) return err('BAD_INPUT');
  const time = QUEUE_STEM.exec(input.slice(0, -NAMES.jsonSuffix.length))?.[1];
  return time !== undefined && Number.isSafeInteger(Number(time)) ? ok(input) : err('BAD_INPUT');
}

export function parseStagingName(input: unknown): Result<string> {
  if (typeof input !== 'string' || !isFileComponent(input) || !input.endsWith(NAMES.stagingSuffix)) return err('BAD_INPUT');
  const stem = input.slice(0, -NAMES.stagingSuffix.length);
  return STAGING_STEM.test(stem) ? ok(input) : err('BAD_INPUT');
}
