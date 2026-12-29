import type { Writable } from 'node:stream';
import { ERROR_MESSAGES, NAMES, err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { recheckProject } from '../project.js';
import { createFrameReader } from './frames.js';
import { INSTRUCTIONS, SEARCH_TOOL, SHOW_TOOL, TOOLS } from './instructions.js';
import { RPC, failed, isId, isObject, succeeded } from './rpc.js';
import type { Dispatch, Id, Json, McpOffer, McpSession } from './rpc.js';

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

const SERVER_INFO = { name: NAMES.mcpServer, title: 'Session archive recall', version: '1.0.0' } as const;

export interface RecallTools {
  readonly search: (input: unknown) => Promise<Result<string>>;
  readonly show: (input: unknown) => Promise<Result<string>>;
}

export interface McpStreams {
  readonly input: AsyncIterable<Uint8Array | string>;
  readonly output: Writable;
}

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
function createDispatcher(offer: McpOffer): Dispatch {
  let initialized = false;

  function initialize(id: Id, params: unknown): Json {
    if (!isObject(params) || typeof params['protocolVersion'] !== 'string' || !isObject(params['capabilities']) ||
      !isObject(params['clientInfo'])) return failed(id, RPC.invalidParams);
    initialized = true;
    const requested = params['protocolVersion'];
    const protocolVersion = SUPPORTED_PROTOCOL_VERSIONS.find(version => version === requested) ?? SUPPORTED_PROTOCOL_VERSIONS[0];
    const { capabilities, instructions } = offer.hello(params['capabilities']);
    return succeeded(id, {
      protocolVersion, capabilities, serverInfo: SERVER_INFO, ...(instructions === undefined ? {} : { instructions }),
    });
  }

  async function callTool(id: Id, params: unknown): Promise<Json> {
    if (!isObject(params) || typeof params['name'] !== 'string') return failed(id, RPC.invalidParams);
    const { name } = params;
    const args = params['arguments'] ?? {};
    if ((name !== SEARCH_TOOL && name !== SHOW_TOOL) || !isObject(args)) return failed(id, RPC.invalidParams);
    try {
      const called = offer.call(name, args);
      return called === undefined ? failed(id, RPC.invalidParams) : toolReply(id, await called);
    } catch {
      return failed(id, RPC.internal);
    }
  }

  return async function dispatch(message: unknown): Promise<Json | undefined> {
    if (!isObject(message)) return failed(null, RPC.invalidRequest);
    const { id, method, params } = message;
    if (message['jsonrpc'] !== '2.0') return failed(isId(id) ? id : null, RPC.invalidRequest);
    if (typeof method !== 'string') {
      // A response to a request of the server. The session takes each one that it waits for before this step.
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
        return params === undefined || isObject(params) ? succeeded(id, { tools: offer.tools() }) : failed(id, RPC.invalidParams);
      case 'tools/call':
        return initialized ? callTool(id, params) : failed(id, RPC.invalidRequest);
      default:
        return failed(id, RPC.methodNotFound);
    }
  };
}

/** The session of the entry of Claude Code: both tools, the fixed instructions, no request of its own and no wait. */
function recallSession(tools: RecallTools): McpSession {
  const dispatch = createDispatcher({
    hello: () => ({ capabilities: { tools: {} }, instructions: INSTRUCTIONS }),
    tools: () => TOOLS,
    call: (name, args) => (name === SEARCH_TOOL ? tools.search(args) : tools.show(args)),
  });
  return {
    async receive(message) {
      const reply = await dispatch(message);
      return reply === undefined ? [] : [reply];
    },
    wait: () => undefined,
    expired: async () => [],
    written: () => undefined,
    close: async () => [],
  };
}

async function handleLine(session: McpSession, bytes: Buffer): Promise<readonly Json[]> {
  const text = decode(bytes);
  if (!text.ok) return [failed(null, RPC.parse)];
  if (text.value.trim() === '') return [];
  const parsed = parseJson(text.value);
  return parsed.ok ? session.receive(parsed.value) : [failed(null, RPC.parse)];
}

/** Write one message and wait for it to flush. A closed output gives `false`. */
function send(output: Writable, message: Json): Promise<boolean> {
  return new Promise(resolve => {
    output.write(`${JSON.stringify(message)}\n`, error => resolve(error === null || error === undefined));
  });
}

const TIME_UP = Symbol('time-up');

/**
 * Serve one session over newline-delimited JSON-RPC (contract 11). Messages are handled one at a time, in order.
 * Nothing but protocol messages goes to the output. The returned promise ends at the end of the input, when the input
 * breaks, or when the output closes. It never rejects.
 */
async function serve(session: McpSession, streams: McpStreams): Promise<void> {
  const reader = createFrameReader();
  const ignore = (): void => undefined;
  streams.output.on('error', ignore);
  const write = async (replies: readonly Json[]): Promise<boolean> => {
    for (const reply of replies) {
      if (!(await send(streams.output, reply))) return false;
    }
    session.written();
    return true;
  };
  let input: AsyncIterator<Uint8Array | string> | undefined;
  let ended = false;
  try {
    input = streams.input[Symbol.asyncIterator]();
    let next: Promise<IteratorResult<Uint8Array | string>> | undefined;
    // One turn for each chunk of the input and each wait that ends.
    for (let open = true; open;) {
      next ??= input.next();
      const wait = session.wait();
      const step = wait === undefined ? await next
        : wait.due ? TIME_UP : await Promise.race([next, wait.over.then((): typeof TIME_UP => TIME_UP)]);
      if (step === TIME_UP) {
        open = await write(await session.expired());
        continue;
      }
      next = undefined;
      if (step.done === true) {
        ended = true;
        break;
      }
      const chunk = step.value;
      for (const frame of reader.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)) {
        open = await write(frame.kind === 'too-long' ? [failed(null, RPC.invalidRequest)] : await handleLine(session, frame.bytes));
        if (!open) break;
      }
    }
  } catch {
    // A broken input ends the session the way the end of input does.
  } finally {
    try {
      await write(await session.close());
    } catch {
      // The end of a session never fails the server.
    }
    // Let go of an input that did not end. A read that still waits holds this back, so nothing waits for it.
    if (!ended) void input?.return?.().catch(ignore);
    streams.output.off('error', ignore);
  }
}

/** Serve the two recall tools of one project (contract 11). */
export async function serveMcp(tools: RecallTools, streams: McpStreams): Promise<void> {
  await serve(recallSession(tools), streams);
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

/**
 * The module of the server for another agent. It loads SQLite for the lock of the files that it reads, so only that
 * server loads it: the entry of Claude Code stays as light as it is.
 */
export const loadAgent = (): Promise<typeof import('./agent.js')> => import('./agent.js');

/**
 * Serve another agent. `open` gives its session over the dispatcher of the server. A project that may not be served is
 * no failure: that session is quiet.
 */
export async function startAgentMcpServer(
  open: (dispatcher: (offer: McpOffer) => Dispatch) => Result<McpSession>, streams: McpStreams,
): Promise<Result<void>> {
  if (!isStreams(streams)) return err('BAD_INPUT');
  const session = open(createDispatcher);
  if (!session.ok) return session;
  await serve(session.value, streams);
  return ok(undefined);
}
