import type { Writable } from 'node:stream';
import { CLI_COMMAND_NAME, ERROR_MESSAGES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { recheckProject } from '../project.js';
import { createFrameReader } from './frames.js';
import { INSTRUCTIONS, SEARCH_TOOL, SHOW_TOOL, TOOLS } from './instructions.js';

/**
 * The protocol versions of the `initialize` handshake that the server speaks, newest first. Claude Code 2.1.x opens a
 * stdio server with a `server/discover` probe for revision 2026-07-28. It treats any error that is not a modern one as
 * a legacy server and then sends `initialize` with 2025-11-25. Older clients send 2025-06-18. The revision 2026-07-28
 * is not served: the probe gets "Method not found". Sources:
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/transports/stdio (Backward Compatibility),
 * https://modelcontextprotocol.io/specification/2026-07-28/basic/versioning (Protocol Version Negotiation),
 * https://code.claude.com/docs/en/env-vars (MCP_PROTOCOL_NEGOTIATION).
 */
export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18'] as const;

const SERVER_INFO = { name: CLI_COMMAND_NAME, title: 'Session archive recall', version: '1.0.0' } as const;

type Id = string | number;
type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
type Message = Readonly<Record<string, unknown>>;

/** The standard JSON-RPC errors. The texts are fixed: an error never repeats a word of the input. */
const RPC = {
  parse: { code: -32700, message: 'Parse error' },
  invalidRequest: { code: -32600, message: 'Invalid Request' },
  methodNotFound: { code: -32601, message: 'Method not found' },
  invalidParams: { code: -32602, message: 'Invalid params' },
  internal: { code: -32603, message: 'Internal error' },
} as const;

type RpcError = (typeof RPC)[keyof typeof RPC];

export interface RecallTools {
  readonly search: (input: unknown) => Promise<Result<string>>;
  readonly show: (input: unknown) => Promise<Result<string>>;
}

export interface McpStreams {
  readonly input: AsyncIterable<Uint8Array | string>;
  readonly output: Writable;
}

const failed = (id: Id | null, error: RpcError): Json => ({ jsonrpc: '2.0', id, error });
const succeeded = (id: Id, result: Json): Json => ({ jsonrpc: '2.0', id, result });
const isObject = (value: unknown): value is Message => typeof value === 'object' && value !== null && !Array.isArray(value);
const isId = (value: unknown): value is Id => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

const decoder = new TextDecoder('utf-8', { fatal: true });

function decode(bytes: Buffer): Result<string> {
  try {
    return ok(decoder.decode(bytes));
  } catch {
    return err('BAD_INPUT');
  }
}

function parseJson(text: string): Result<unknown> {
  try {
    return ok(JSON.parse(text));
  } catch {
    return err('BAD_INPUT');
  }
}

/** A tool failure is a result that holds its code and the fixed message of the code (contract 11.2). */
function toolReply(id: Id, outcome: Result<string>): Json {
  if (outcome.ok) return succeeded(id, { content: [{ type: 'text', text: outcome.value }] });
  const { code } = outcome.error;
  return succeeded(id, { content: [{ type: 'text', text: `${code}: ${ERROR_MESSAGES[code]}` }], isError: true });
}

/**
 * One session of the legacy handshake. The server holds one fact: whether `initialize` came. A request other than
 * `initialize` and `ping` waits for it, so a client of a newer era that skips the handshake fails the same way every time.
 */
function createDispatcher(tools: RecallTools): (message: unknown) => Promise<Json | undefined> {
  let initialized = false;

  function initialize(id: Id, params: unknown): Json {
    if (!isObject(params) || typeof params['protocolVersion'] !== 'string' || !isObject(params['capabilities']) ||
      !isObject(params['clientInfo'])) return failed(id, RPC.invalidParams);
    initialized = true;
    const requested = params['protocolVersion'];
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.find(version => version === requested) ?? SUPPORTED_PROTOCOL_VERSIONS[0];
    return succeeded(id, { protocolVersion, capabilities: { tools: {} }, serverInfo: SERVER_INFO, instructions: INSTRUCTIONS });
  }

  async function callTool(id: Id, params: unknown): Promise<Json> {
    if (!isObject(params) || typeof params['name'] !== 'string') return failed(id, RPC.invalidParams);
    const { name } = params;
    const args = params['arguments'] ?? {};
    if ((name !== SEARCH_TOOL && name !== SHOW_TOOL) || !isObject(args)) return failed(id, RPC.invalidParams);
    try {
      return toolReply(id, await (name === SEARCH_TOOL ? tools.search(args) : tools.show(args)));
    } catch {
      return failed(id, RPC.internal);
    }
  }

  return async function dispatch(message: unknown): Promise<Json | undefined> {
    if (!isObject(message)) return failed(null, RPC.invalidRequest);
    const { id, method, params } = message;
    if (message['jsonrpc'] !== '2.0') return failed(isId(id) ? id : null, RPC.invalidRequest);
    if (typeof method !== 'string') {
      // A response to a request of the server. The server sends no request, so nothing waits for it.
      const response = isId(id) && (Object.hasOwn(message, 'result') || Object.hasOwn(message, 'error'));
      return response ? undefined : failed(isId(id) ? id : null, RPC.invalidRequest);
    }
    // A notification never gets a reply, whatever its method or params.
    if (!Object.hasOwn(message, 'id')) return undefined;
    if (!isId(id)) return failed(null, RPC.invalidRequest);
    switch (method) {
      case 'initialize':
        return initialize(id, params);
      case 'ping':
        return succeeded(id, {});
      case 'tools/list':
        if (!initialized) return failed(id, RPC.invalidRequest);
        return params === undefined || isObject(params) ? succeeded(id, { tools: TOOLS }) : failed(id, RPC.invalidParams);
      case 'tools/call':
        return initialized ? callTool(id, params) : failed(id, RPC.invalidRequest);
      default:
        return failed(id, RPC.methodNotFound);
    }
  };
}

async function handleLine(dispatch: (message: unknown) => Promise<Json | undefined>, bytes: Buffer): Promise<Json | undefined> {
  const text = decode(bytes);
  if (!text.ok) return failed(null, RPC.parse);
  if (text.value.trim() === '') return undefined;
  const parsed = parseJson(text.value);
  return parsed.ok ? dispatch(parsed.value) : failed(null, RPC.parse);
}

/** Write one message and wait for it to flush. A closed output gives `false`. */
function send(output: Writable, message: Json): Promise<boolean> {
  return new Promise(resolve => {
    output.write(`${JSON.stringify(message)}\n`, error => resolve(error === null || error === undefined));
  });
}

/**
 * Serve the two recall tools over newline-delimited JSON-RPC (contract 11). Messages are handled one at a time, in
 * order. Nothing but protocol messages goes to the output. The returned promise ends at the end of the input, when the
 * input breaks, or when the output closes. It never rejects.
 */
export async function serveMcp(tools: RecallTools, streams: McpStreams): Promise<void> {
  const reader = createFrameReader();
  const dispatch = createDispatcher(tools);
  const ignore = (): void => undefined;
  streams.output.on('error', ignore);
  try {
    for await (const chunk of streams.input) {
      for (const frame of reader.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)) {
        const reply = frame.kind === 'too-long' ? failed(null, RPC.invalidRequest) : await handleLine(dispatch, frame.bytes);
        if (reply !== undefined && !(await send(streams.output, reply))) return;
      }
    }
  } catch {
    // A broken input ends the session the way the end of input does.
  } finally {
    streams.output.off('error', ignore);
  }
}

/** The shape of the streams, read once at the public entry. A value that throws when read is not a stream. */
function isStreams(value: unknown): value is McpStreams {
  try {
    if (!isObject(value)) return false;
    const { input, output } = value;
    return isObject(input) && typeof Reflect.get(input, Symbol.asyncIterator) === 'function' &&
      isObject(output) && typeof output['write'] === 'function' && typeof output['on'] === 'function' && typeof output['off'] === 'function';
  } catch {
    return false;
  }
}

/**
 * Serve one project. The project must still be active when the server starts. The result is `ok` when the session
 * ended at the end of its input. The caller gives the tools, which check the project again on every call.
 */
export async function startMcpServer(p: ProjectRef, tools: RecallTools, streams: McpStreams): Promise<Result<void>> {
  if (!isStreams(streams)) return err('BAD_INPUT');
  const project = recheckProject(p);
  if (!project.ok) return project;
  await serveMcp(tools, streams);
  return ok(undefined);
}
