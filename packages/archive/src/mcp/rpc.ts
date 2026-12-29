import type { Result } from '@internal/contract';

// The JSON-RPC shapes that the parts of the server share.

export type Id = string | number;
export type Json = null | boolean | number | string | readonly Json[] | { readonly [key: string]: Json };
export type Message = Readonly<Record<string, unknown>>;

/** The standard JSON-RPC errors. The texts are fixed: an error never repeats a word of the input. */
export const RPC = {
  parse: { code: -32700, message: 'Parse error' },
  invalidRequest: { code: -32600, message: 'Invalid Request' },
  methodNotFound: { code: -32601, message: 'Method not found' },
  invalidParams: { code: -32602, message: 'Invalid params' },
  internal: { code: -32603, message: 'Internal error' },
} as const;

type RpcError = (typeof RPC)[keyof typeof RPC];

export const failed = (id: Id | null, error: RpcError): Json => ({ jsonrpc: '2.0', id, error });
export const succeeded = (id: Id, result: Json): Json => ({ jsonrpc: '2.0', id, result });
export const isObject = (value: unknown): value is Message => typeof value === 'object' && value !== null && !Array.isArray(value);
export const isId = (value: unknown): value is Id => typeof value === 'string' || (typeof value === 'number' && Number.isFinite(value));

/** The reply to one message of the client, or `undefined` for a message that gets none. */
export type Dispatch = (message: unknown) => Promise<Json | undefined>;

/** What a server offers to its client. */
export interface McpOffer {
  /** The fields of the `initialize` reply that depend on the server. `client` holds the capabilities of the client. */
  hello(client: Message): { readonly capabilities: Json; readonly instructions?: string };
  tools(): Json;
  /** `undefined`: the server serves no such call. */
  call(name: string, args: Message): Promise<Result<string>> | undefined;
}

/** One client. The serve loop reads the input and writes what each step gives, in order. */
export interface McpSession {
  receive(message: unknown): Promise<readonly Json[]>;
  /** A wait that ends by itself: `over` resolves when its time is up, and `due` is true from then on. */
  wait(): { readonly due: boolean; readonly over: Promise<void> } | undefined;
  /** What to write when the time of the wait is up. */
  expired(): Promise<readonly Json[]>;
  /** The messages of a step are written. */
  written(): void;
  /** One time, at the end of the input or of the output: what is still to write. */
  close(): Promise<readonly Json[]>;
}

/** Run `fire` one time after `ms`. The result stops it. A timer never keeps the process alive. */
export type Timer = (ms: number, fire: () => void) => () => void;
