import { RPC, failed, isId, isObject } from './rpc.js';
import type { Dispatch, Json, McpSession, Message, Timer } from './rpc.js';

/**
 * The roots of a client. A client that declares them is asked for them, and its tool messages wait for the answer.
 * No root of this project in the answer makes the server quiet for good. A client that gives no roots is served.
 */

const ROOTS_WAIT_MS = 5_000;
const MAX_HELD = 64;
const MAX_ROOTS = 100;
const MAX_URI_CHARS = 4_096;
const REQUEST_ID = /^roots-([1-9][0-9]{0,8})$/u;

export interface RootsGateOptions {
  readonly dispatch: Dispatch;
  /** True for a `file:` address of a folder of the project of the server. */
  readonly agrees: (uri: string) => boolean;
  /** No root agrees: the server is quiet from then on. */
  readonly refuse: () => void;
  /** A wait ended and the server serves. */
  readonly settled: () => void;
  readonly after: Timer;
}

export interface RootsGate extends Omit<McpSession, 'written'> {
  /** The client declared the capability `roots`. */
  declare(): void;
  /** True while tool messages wait for the roots. */
  waiting(): boolean;
}

interface Wait {
  readonly held: Message[];
  timer?: { readonly over: Promise<void>; readonly cancel: () => void };
  due: boolean;
}

const isNotice = (message: unknown, method: string): boolean =>
  isObject(message) && message['jsonrpc'] === '2.0' && message['method'] === method && !Object.hasOwn(message, 'id');

const isToolRequest = (message: unknown): message is Message => isObject(message) && Object.hasOwn(message, 'id') &&
  (message['method'] === 'tools/list' || message['method'] === 'tools/call');

/** A wrong form of an answer counts as "no root agrees". */
function verdictOf(answer: Message, agrees: (uri: string) => boolean): 'serve' | 'refuse' {
  if (Object.hasOwn(answer, 'error')) return Object.hasOwn(answer, 'result') ? 'refuse' : 'serve';
  const result = answer['result'];
  const roots: unknown = isObject(result) ? result['roots'] : undefined;
  if (!Array.isArray(roots) || roots.length > MAX_ROOTS) return 'refuse';
  const uris: string[] = [];
  for (const root of roots as unknown[]) {
    const uri = isObject(root) ? root['uri'] : undefined;
    if (typeof uri !== 'string' || uri.length > MAX_URI_CHARS) return 'refuse';
    uris.push(uri);
  }
  return uris.length === 0 || uris.some(agrees) ? 'serve' : 'refuse';
}

export function createRootsGate(options: RootsGateOptions): RootsGate {
  let declared = false;
  let refused = false;
  let asked = 0;
  let wait: Wait | undefined;

  const one = async (message: unknown): Promise<readonly Json[]> => {
    const reply = await options.dispatch(message);
    return reply === undefined ? [] : [reply];
  };

  /** The time of a wait starts one time: a later request of the same wait does not start it again. */
  function arm(waiting: Wait): void {
    if (waiting.timer !== undefined) return;
    let end = (): void => undefined;
    const over = new Promise<void>(resolve => { end = resolve; });
    const cancel = options.after(ROOTS_WAIT_MS, () => {
      waiting.due = true;
      end();
    });
    waiting.timer = { over, cancel };
  }

  function ask(): Json {
    asked += 1;
    wait ??= { held: [], due: false };
    arm(wait);
    return { jsonrpc: '2.0', id: `roots-${asked}`, method: 'roots/list' };
  }

  /** End the wait and answer what it holds, in order. */
  async function release(): Promise<readonly Json[]> {
    if (wait === undefined) return [];
    const { held, timer } = wait;
    wait = undefined;
    timer?.cancel();
    if (!refused) options.settled();
    const replies: Json[] = [];
    for (const message of held) replies.push(...await one(message));
    return replies;
  }

  function refuse(): void {
    refused = true;
    options.refuse();
  }

  /** The number of the request that the message answers, else 0. */
  function answered(message: unknown): number {
    if (!isObject(message) || message['jsonrpc'] !== '2.0' || typeof message['method'] === 'string') return 0;
    if (!Object.hasOwn(message, 'result') && !Object.hasOwn(message, 'error')) return 0;
    const id = message['id'];
    const number = Number(typeof id === 'string' ? REQUEST_ID.exec(id)?.[1] ?? 0 : 0);
    return number <= asked ? number : 0;
  }

  return {
    declare() {
      if (declared) return;
      declared = true;
      wait = { held: [], due: false };
    },
    waiting: () => wait !== undefined,
    async receive(message) {
      if (!declared || refused) return one(message);
      const number = answered(message);
      if (number > 0) {
        // A late answer counts too: it can only take the service away.
        if (verdictOf(message as Message, options.agrees) === 'refuse') refuse();
        else if (number !== asked) return [];
        return release();
      }
      if (isNotice(message, 'notifications/initialized')) return asked === 0 ? [ask()] : [];
      if (isNotice(message, 'notifications/roots/list_changed')) return asked === 0 ? [] : [ask()];
      if (wait !== undefined && isToolRequest(message)) {
        if (wait.held.length >= MAX_HELD) return [failed(isId(message['id']) ? message['id'] : null, RPC.invalidRequest)];
        wait.held.push(message);
        // A client that sends a tool message has finished its handshake, also without the notice.
        return asked === 0 ? [ask()] : [];
      }
      return one(message);
    },
    wait: () => (wait?.timer === undefined ? undefined : { due: wait.due, over: wait.timer.over }),
    expired: release,
    async close() {
      if (wait === undefined) return [];
      refuse();
      return release();
    },
  };
}
