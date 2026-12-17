import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { expect } from 'vitest';
import type { McpStreams } from '../../packages/archive/src/mcp/server.js';

export const MARKER = 'ZZ_INPUT_MARKER';

export const initialize = (version: string) => ({
  jsonrpc: '2.0', id: 1, method: 'initialize',
  params: { protocolVersion: version, capabilities: {}, clientInfo: { name: 'test', version: '1' } },
});
export const ping = (id: number) => ({ jsonrpc: '2.0', id, method: 'ping' });
export const call = (id: number, name: string, args?: unknown) => ({
  jsonrpc: '2.0', id, method: 'tools/call', params: { name, ...(args === undefined ? {} : { arguments: args }) },
});
export const line = (message: unknown) => `${JSON.stringify(message)}\n`;

/** The chunks arrive one by one, so a test sets exactly where each chunk ends. */
export async function* chunked(chunks: readonly (string | Uint8Array)[]): AsyncGenerator<Uint8Array> {
  for (const chunk of chunks) yield typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
}

/** Collect the lines that a server writes. Every line must be one JSON value. */
export function collect(output: PassThrough): () => unknown[] {
  let text = '';
  output.setEncoding('utf8').on('data', (piece: string) => { text += piece; });
  return () => text.split('\n').filter(part => part !== '').map(part => JSON.parse(part) as unknown);
}

/** Run a server over the chunks until the end of its input, and return what it wrote. */
export async function converse(
  serve: (streams: McpStreams) => Promise<unknown>, chunks: readonly (string | Uint8Array)[],
): Promise<unknown[]> {
  const output = new PassThrough();
  const replies = collect(output);
  await serve({ input: chunked(chunks), output });
  output.end();
  await once(output, 'end');
  return replies();
}

/** Wait for a live stream: a bounded number of short turns of the event loop. */
export async function until(condition: () => boolean): Promise<void> {
  for (let turn = 0; turn < 400 && !condition(); turn += 1) await new Promise(resolve => setTimeout(resolve, 5));
  expect(condition()).toBe(true);
}

const isRecord = (value: unknown): value is Readonly<Record<string, unknown>> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/** The text and the error mark of the reply to a `tools/call`. A reply of any other shape fails the test. */
export function toolResult(reply: unknown): { readonly text: string; readonly isError: boolean } {
  const result = isRecord(reply) ? reply['result'] : undefined;
  const content = isRecord(result) ? result['content'] : undefined;
  const first: unknown = Array.isArray(content) && content.length === 1 ? content[0] : undefined;
  if (!isRecord(first) || first['type'] !== 'text' || typeof first['text'] !== 'string') {
    throw new Error('the reply is not a tool result with one text block');
  }
  return { text: first['text'], isError: isRecord(result) && result['isError'] === true };
}
