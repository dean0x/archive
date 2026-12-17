import { PassThrough } from 'node:stream';
import { err, ok } from '@internal/contract';
import { expect, it } from 'vitest';
import {
  MARKER, call, collect, converse as converseWith, initialize as initializeFor, line, ping, until,
} from '../../../tests/helpers/mcp-wire.js';
import { MAX_LINE_BYTES, createFrameReader } from '../src/mcp/frames.js';
import { SUPPORTED_PROTOCOL_VERSIONS, serveMcp } from '../src/mcp/server.js';
import type { RecallTools } from '../src/mcp/server.js';

const tools: RecallTools = {
  search: async input => ok(`found ${JSON.stringify(input)}`),
  show: async () => err('NOT_FOUND'),
};

const NEWEST = SUPPORTED_PROTOCOL_VERSIONS[0];
const initialize = (version: string = NEWEST) => initializeFor(version);
const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: '2.0', id, error: { code, message } });
const converse = (chunks: readonly (string | Uint8Array)[], recall: RecallTools = tools) =>
  converseWith(streams => serveMcp(recall, streams), chunks);

it('pins the newest protocol version first', () => {
  expect(SUPPORTED_PROTOCOL_VERSIONS).toEqual(['2025-11-25', '2025-06-18']);
});

it.each(SUPPORTED_PROTOCOL_VERSIONS)('answers initialize with the same version when it is %s', async version => {
  const [reply] = await converse([line(initialize(version))]);
  expect(reply).toMatchObject({ jsonrpc: '2.0', id: 1, result: { protocolVersion: version, capabilities: { tools: {} } } });
});

it.each(['2024-11-05', '2025-03-26', '2026-07-28', '1900-01-01', 'not a version'])(
  'answers initialize for the unsupported version %s with the newest pinned version', async version => {
    const [reply] = await converse([line(initialize(version))]);
    expect(reply).toMatchObject({ id: 1, result: { protocolVersion: NEWEST } });
  },
);

it('reads a request that arrives in pieces, with a character cut in the middle', async () => {
  const bytes = Buffer.from(line({ ...initialize(), params: { ...initialize().params, clientInfo: { name: 'é', version: '1' } } }));
  const cut = bytes.indexOf(0xc3) + 1;
  const replies = await converse([bytes.subarray(0, 10), bytes.subarray(10, cut), bytes.subarray(cut)]);
  expect(replies).toHaveLength(1);
  expect(replies[0]).toMatchObject({ id: 1, result: { protocolVersion: NEWEST } });
});

it('answers the requests of one chunk in order, and a slow one does not let a later one pass', async () => {
  const slow: RecallTools = { ...tools, search: async () => { await new Promise(resolve => setTimeout(resolve, 30)); return ok('slow'); } };
  const replies = await converse([line(initialize()) + line(call(2, 'search', { query: 'x' })) + line(ping(3))], slow);
  expect(replies.map(reply => (reply as { id: number }).id)).toEqual([1, 2, 3]);
});

it('gives no reply to a notification, whatever its method or params', async () => {
  const replies = await converse([
    line(initialize()),
    line({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    line({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 1 } }),
    line({ jsonrpc: '2.0', method: 'notifications/unknown', params: 5 }),
    line({ jsonrpc: '2.0', method: 'tools/call', params: 5 }),
    line({ jsonrpc: '2.0', method: 'no/such/method' }),
    line({ jsonrpc: '2.0', id: 8, result: {} }),
    line(ping(9)),
  ]);
  expect(replies.map(reply => (reply as { id: number }).id)).toEqual([1, 9]);
});

it('ignores blank lines', async () => {
  expect(await converse(['\n', '  \r\n', line(ping(2))])).toEqual([{ jsonrpc: '2.0', id: 2, result: {} }]);
});

it('exits at the end of input and drops a last line that has no newline', async () => {
  expect(await converse([])).toEqual([]);
  expect(await converse([line(ping(1)), JSON.stringify(ping(2))])).toEqual([{ jsonrpc: '2.0', id: 1, result: {} }]);
});

it.each([
  ['a line that is no JSON', ['{nope\n'], rpcError(null, -32700, 'Parse error')],
  ['a line that is no UTF-8', [Buffer.from([0x7b, 0xff, 0xfe, 0x7d, 0x0a])], rpcError(null, -32700, 'Parse error')],
  ['a JSON value that is no object', ['5\n'], rpcError(null, -32600, 'Invalid Request')],
  ['a batch', [line([ping(1)])], rpcError(null, -32600, 'Invalid Request')],
  ['a message with no version mark', [line({ id: 4, method: 'ping' })], rpcError(4, -32600, 'Invalid Request')],
  ['a request with an id of the wrong type', [line({ jsonrpc: '2.0', id: {}, method: 'ping' })], rpcError(null, -32600, 'Invalid Request')],
  ['a request with a null id', [line({ jsonrpc: '2.0', id: null, method: 'ping' })], rpcError(null, -32600, 'Invalid Request')],
  ['a request with no method', [line({ jsonrpc: '2.0', id: 4 })], rpcError(4, -32600, 'Invalid Request')],
  ['an unknown method', [line({ jsonrpc: '2.0', id: 4, method: 'resources/list' })], rpcError(4, -32601, 'Method not found')],
  ['the discover probe of a newer protocol', [line({ jsonrpc: '2.0', id: 'server-discover-probe-1', method: 'server/discover', params: { _meta: {} } })], rpcError('server-discover-probe-1', -32601, 'Method not found')],
  ['a method that is a name of Object.prototype', [line({ jsonrpc: '2.0', id: 4, method: '__proto__' })], rpcError(4, -32601, 'Method not found')],
  ['a method that needs initialize first', [line({ jsonrpc: '2.0', id: 4, method: 'tools/list' })], rpcError(4, -32600, 'Invalid Request')],
  ['an initialize with no version', [line({ jsonrpc: '2.0', id: 4, method: 'initialize', params: { capabilities: {}, clientInfo: {} } })], rpcError(4, -32602, 'Invalid params')],
  ['an initialize with no params', [line({ jsonrpc: '2.0', id: 4, method: 'initialize' })], rpcError(4, -32602, 'Invalid params')],
] as const)('answers %s with a fixed protocol error and no word of the input', async (_name, chunks, expected) => {
  expect(await converse(chunks)).toEqual([expected]);
});

it.each([
  ['params that are no object', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: 5 }],
  ['no tool name', { jsonrpc: '2.0', id: 2, method: 'tools/call', params: {} }],
  ['an unknown tool', call(2, 'delete')],
  ['arguments that are no object', call(2, 'search', 'text')],
  ['arguments that are a list', call(2, 'search', ['text'])],
  ['a tool name of Object.prototype', call(2, '__proto__')],
] as const)('answers a tools/call with %s with an invalid params error', async (_name, request) => {
  expect(await converse([line(initialize()), line(request)])).toEqual([expect.anything(), rpcError(2, -32602, 'Invalid params')]);
});

it('lists the two tools after initialize', async () => {
  const [, listed] = await converse([line(initialize()), line({ jsonrpc: '2.0', id: 2, method: 'tools/list' })]);
  expect(listed).toMatchObject({ id: 2, result: { tools: [{ name: 'search' }, { name: 'show' }] } });
});

it('returns the tool text as content, with no isError mark', async () => {
  const [, reply] = await converse([line(initialize()), line(call(2, 'search', { query: 'x' }))]);
  expect(reply).toEqual({ jsonrpc: '2.0', id: 2, result: { content: [{ type: 'text', text: 'found {"query":"x"}' }] } });
});

it('passes empty arguments when a call has none', async () => {
  const [, reply] = await converse([line(initialize()), line(call(2, 'search'))]);
  expect(reply).toMatchObject({ result: { content: [{ text: 'found {}' }] } });
});

it('gives a tool failure as an isError result with its code and fixed message', async () => {
  const [, reply] = await converse([line(initialize()), line(call(2, 'show', { citation: 'x' }))]);
  expect(reply).toEqual({
    jsonrpc: '2.0', id: 2,
    result: { content: [{ type: 'text', text: 'NOT_FOUND: The requested record does not exist.' }], isError: true },
  });
});

it('gives an internal error when a tool throws, and keeps serving', async () => {
  const broken: RecallTools = { ...tools, search: () => { throw new Error(MARKER); } };
  const replies = await converse([line(initialize()), line(call(2, 'search', { query: 'x' })), line(ping(3))], broken);
  expect(replies.slice(1)).toEqual([rpcError(2, -32603, 'Internal error'), { jsonrpc: '2.0', id: 3, result: {} }]);
  expect(JSON.stringify(replies)).not.toContain(MARKER);
});

it('never repeats a word of the input in an error', async () => {
  const replies = await converse([
    line(initialize()),
    line({ jsonrpc: '2.0', id: 2, method: MARKER, params: { [MARKER]: MARKER } }),
    `{${MARKER}\n`,
    line(call(3, MARKER)),
    line(call(4, 'search', MARKER)),
    line({ jsonrpc: '2.0', id: MARKER, method: 'tools/list', params: MARKER }),
  ]);
  expect(replies).toHaveLength(6);
  expect(JSON.stringify(replies.slice(1, 5))).not.toContain(MARKER);
});

it('reads only complete lines of the right size: a line of exactly 64 KB is served and one byte more is refused', async () => {
  const pad = (size: number) => {
    const body = JSON.stringify(ping(5));
    return `${body}${' '.repeat(size - Buffer.byteLength(body))}\n`;
  };
  expect(await converse([pad(MAX_LINE_BYTES)])).toEqual([{ jsonrpc: '2.0', id: 5, result: {} }]);
  expect(await converse([pad(MAX_LINE_BYTES + 1)])).toEqual([rpcError(null, -32600, 'Invalid Request')]);
});

it('refuses a fragmented line over 64 KB once, before its newline arrives, and serves the next line', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const replies = collect(output);
  const done = serveMcp(tools, { input, output });
  input.write('x'.repeat(MAX_LINE_BYTES - 10));
  input.write('y'.repeat(100));
  await until(() => replies().length === 1);
  expect(replies()).toEqual([rpcError(null, -32600, 'Invalid Request')]);
  for (let piece = 0; piece < 8; piece += 1) input.write('z'.repeat(MAX_LINE_BYTES));
  input.write(`\n${line(ping(7))}`);
  await until(() => replies().length === 2);
  input.end();
  await done;
  output.end();
  expect(replies()).toEqual([rpcError(null, -32600, 'Invalid Request'), { jsonrpc: '2.0', id: 7, result: {} }]);
});

it('splits chunks into lines and keeps no more than the cap of an over-long line', () => {
  const reader = createFrameReader(8);
  expect(reader.push(Buffer.from('ab'))).toEqual([]);
  expect(reader.push(Buffer.from('cd\nef'))).toEqual([{ kind: 'line', bytes: Buffer.from('abcd') }]);
  expect(reader.push(Buffer.from('ghijklmnop'))).toEqual([{ kind: 'too-long' }]);
  expect(reader.push(Buffer.from('qrst'))).toEqual([]);
  expect(reader.push(Buffer.from('\nok\n'))).toEqual([{ kind: 'line', bytes: Buffer.from('ok') }]);
  expect(reader.push(Buffer.from('123456789\nlast\n'))).toEqual([{ kind: 'too-long' }, { kind: 'line', bytes: Buffer.from('last') }]);
});
