import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

/**
 * A model server on 127.0.0.1 that gives fixed replies. It speaks the Responses form (`/responses`), the Chat
 * Completions form (`/chat/completions`) and the Gemini form (`:streamGenerateContent`, `:generateContent`), the first
 * two as a stream, and keeps each request in memory.
 */

const BODY_CAP = 32 * 1024 * 1024;
const REQUEST_CAP = 200;
const GEMINI_PATH = /:(?:streamGenerateContent|generateContent)$/u;

export interface ModelCall {
  readonly id: string;
  readonly name: string;
  /** The arguments as the text that the model sends. */
  readonly args: string;
  /**
   * `custom` sends the arguments as the free text of a custom tool, and `tool-search` looks for tools that the agent did
   * not list. Only the Responses form has them.
   */
  readonly kind?: 'function' | 'custom' | 'tool-search';
  /** The group of the tool. Only the Responses form has it. */
  readonly namespace?: string;
}

export interface Reply {
  readonly text?: string;
  readonly reasoning?: string;
  readonly calls?: readonly ModelCall[];
  /** The server refuses the request with this HTTP status, and `text` is the whole body. */
  readonly status?: number;
  /** The input tokens that the reply reports, 10 without it. A large count makes an agent compact its conversation. */
  readonly inputTokens?: number;
  /** The reply waits for a request that this accepts, for example one of a subagent. Without it, each request fits. */
  readonly when?: (body: ModelRequest['body']) => boolean;
  /** Runs after the first half of the reply went out, so that a test can look at files in the middle of a stream. */
  readonly midway?: () => Promise<void>;
}

export interface ModelRequest {
  readonly method: string;
  readonly path: string;
  readonly body: Readonly<Record<string, unknown>>;
}

export interface FakeModel {
  readonly url: string;
  readonly requests: readonly ModelRequest[];
  /** Adds the replies of the next requests that list tools. */
  readonly next: (...replies: readonly Reply[]) => void;
  /** The count of replies that no request took. */
  readonly waiting: () => number;
  readonly close: () => Promise<void>;
}

export interface FakeModelOptions {
  /** A program with every tool off lists none, so its requests take replies from the queue too. */
  readonly toolless?: boolean;
}

/**
 * A request with no tool list is a side request of an agent (a title, a summary), so it gets `sideText` and takes no
 * reply from the queue. Each other request takes the first reply that fits it. If no reply fits, it gets `sideText`.
 */
export async function startFakeModel(
  sideText = 'Invented side answer.', { toolless = false }: FakeModelOptions = {},
): Promise<FakeModel> {
  const requests: ModelRequest[] = [];
  const queue: Reply[] = [];
  let count = 0;

  const server = createServer((request, response) => {
    void (async (): Promise<void> => {
      const body = await readBody(request);
      const path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
      if (requests.length < REQUEST_CAP) requests.push({ method: request.method ?? '', path, body });
      const tools = Array.isArray(body.tools) && body.tools.length > 0;
      const reply = (): Reply => {
        const at = tools || toolless ? queue.findIndex(waiting => waiting.when?.(body) ?? true) : -1;
        return (at < 0 ? undefined : queue.splice(at, 1)[0]) ?? { text: sideText };
      };
      if (request.method === 'POST' && path.endsWith('/responses') && requests.length <= REQUEST_CAP) {
        const given = reply();
        if (given.status === undefined) await sendResponses(response, given, ++count);
        else response.writeHead(given.status, { 'content-type': 'application/json' }).end(given.text ?? '');
      } else if (request.method === 'POST' && path.endsWith('/chat/completions') && requests.length <= REQUEST_CAP) {
        await sendChat(response, reply(), ++count, body.stream === true);
      } else if (request.method === 'POST' && GEMINI_PATH.test(path) && requests.length <= REQUEST_CAP) {
        await sendGemini(response, reply(), path.endsWith(':streamGenerateContent'));
      } else if (request.method === 'GET' && path.endsWith('/models')) {
        response.writeHead(200, { 'content-type': 'application/json' });
        response.end(JSON.stringify({ object: 'list', data: [{ id: 'invented-model', object: 'model' }] }));
      } else {
        response.writeHead(404).end();
      }
    })().catch(() => response.destroy());
  });

  await new Promise<void>((done, fail) => {
    server.once('error', fail);
    server.listen(0, '127.0.0.1', done);
  });
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}/v1`,
    requests,
    next: (...replies) => void queue.push(...replies),
    waiting: () => queue.length,
    close: () => new Promise<void>(done => {
      server.closeAllConnections();
      server.close(() => done());
    }),
  };
}

async function readBody(request: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request as AsyncIterable<Buffer>) {
    size += chunk.length;
    if (size > BODY_CAP) throw new Error('The request is over the limit');
    chunks.push(chunk);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const halves = (text: string): readonly string[] => [text.slice(0, Math.ceil(text.length / 2)), text.slice(Math.ceil(text.length / 2))];

function openStream(response: ServerResponse): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
}

async function sendResponses(response: ServerResponse, reply: Reply, count: number): Promise<void> {
  const send = (type: string, data: Readonly<Record<string, unknown>>): void => {
    response.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
  };
  openStream(response);
  send('response.created', { response: { id: `resp_${count}` } });
  if (reply.reasoning !== undefined) {
    send('response.output_item.done', {
      item: {
        type: 'reasoning', id: `rs_${count}`, summary: [{ type: 'summary_text', text: reply.reasoning }],
        encrypted_content: 'aW52ZW50ZWQ=',
      },
    });
  }
  if (reply.text !== undefined) {
    const item = { type: 'message', role: 'assistant', id: `msg_${count}` };
    send('response.output_item.added', { output_index: 0, item: { ...item, content: [] } });
    const [first = '', second = ''] = halves(reply.text);
    send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: first });
    await reply.midway?.();
    send('response.output_text.delta', { item_id: item.id, output_index: 0, content_index: 0, delta: second });
    send('response.output_item.done', { output_index: 0, item: { ...item, content: [{ type: 'output_text', text: reply.text }] } });
  }
  for (const call of reply.calls ?? []) {
    if (call.kind === 'tool-search') {
      send('response.output_item.done', {
        item: { type: 'tool_search_call', call_id: call.id, execution: 'client', arguments: JSON.parse(call.args) as unknown },
      });
      continue;
    }
    const named = { call_id: call.id, name: call.name, ...(call.namespace === undefined ? {} : { namespace: call.namespace }) };
    send('response.output_item.done', {
      item: call.kind === 'custom'
        ? { type: 'custom_tool_call', id: `ctc_${call.id}`, ...named, input: call.args }
        : { type: 'function_call', id: `fc_${call.id}`, ...named, arguments: call.args },
    });
  }
  send('response.completed', {
    response: {
      id: `resp_${count}`,
      usage: { input_tokens: 10, input_tokens_details: null, output_tokens: 5, output_tokens_details: null, total_tokens: 15 },
    },
  });
  response.end();
}

/** The reply in the Gemini form: one candidate, sent as a stream of two parts or as one object. */
async function sendGemini(response: ServerResponse, reply: Reply, stream: boolean): Promise<void> {
  const input = reply.inputTokens ?? 10;
  const usageMetadata = { promptTokenCount: input, candidatesTokenCount: 5, totalTokenCount: input + 5 };
  const candidate = (parts: readonly unknown[], done: boolean) => ({
    candidates: [{ index: 0, content: { role: 'model', parts }, ...(done ? { finishReason: 'STOP' } : {}) }],
    ...(done ? { usageMetadata } : {}),
    modelVersion: 'invented-model',
  });
  const thought = reply.reasoning === undefined ? [] : [{ text: reply.reasoning, thought: true }];
  const calls = (reply.calls ?? []).map(call => ({
    functionCall: { id: call.id, name: call.name, args: JSON.parse(call.args) as unknown },
  }));
  const [first = '', second = ''] = halves(reply.text ?? '');
  if (!stream) {
    const text = reply.text === undefined ? [] : [{ text: reply.text }];
    response.writeHead(200, { 'content-type': 'application/json' });
    response.end(JSON.stringify(candidate([...thought, ...text, ...calls], true)));
    return;
  }
  const send = (value: unknown): void => void response.write(`data: ${JSON.stringify(value)}\n\n`);
  openStream(response);
  const opening = [...thought, ...(first === '' ? [] : [{ text: first }])];
  if (opening.length > 0) send(candidate(opening, false));
  await reply.midway?.();
  send(candidate([...(second === '' ? [] : [{ text: second }]), ...calls], true));
  response.end();
}

async function sendChat(response: ServerResponse, reply: Reply, count: number, stream: boolean): Promise<void> {
  const base = { id: `chatcmpl-${count}`, created: 1_700_000_000, model: 'invented-model' };
  const input = reply.inputTokens ?? 10;
  const usage = { prompt_tokens: input, completion_tokens: 5, total_tokens: input + 5 };
  const calls = (reply.calls ?? []).map((call, index) => ({
    index, id: call.id, type: 'function', function: { name: call.name, arguments: call.args },
  }));
  const finish = calls.length > 0 ? 'tool_calls' : 'stop';
  if (!stream) {
    response.writeHead(200, { 'content-type': 'application/json' });
    const message = { role: 'assistant', content: reply.text ?? null, ...(calls.length > 0 ? { tool_calls: calls } : {}) };
    response.end(JSON.stringify({ ...base, object: 'chat.completion', choices: [{ index: 0, message, finish_reason: finish }], usage }));
    return;
  }
  const send = (choices: readonly unknown[], more: Readonly<Record<string, unknown>> = {}): void => {
    response.write(`data: ${JSON.stringify({ ...base, object: 'chat.completion.chunk', choices, ...more })}\n\n`);
  };
  const delta = (value: Readonly<Record<string, unknown>>): void => send([{ index: 0, delta: value, finish_reason: null }]);
  openStream(response);
  delta({ role: 'assistant' });
  if (reply.reasoning !== undefined) delta({ reasoning_content: reply.reasoning });
  const [first = '', second = ''] = halves(reply.text ?? '');
  if (first !== '') delta({ content: first });
  // A model ends its text before its calls. Goose drops a text that comes after the start of a call.
  if (calls.length > 0 && second !== '') delta({ content: second });
  for (const call of calls) {
    delta({ tool_calls: [{ ...call, function: { name: call.function.name, arguments: halves(call.function.arguments)[0] } }] });
  }
  await reply.midway?.();
  if (calls.length === 0 && second !== '') delta({ content: second });
  for (const call of calls) {
    delta({ tool_calls: [{ index: call.index, function: { arguments: halves(call.function.arguments)[1] } }] });
  }
  send([{ index: 0, delta: {}, finish_reason: finish }], { usage });
  response.end('data: [DONE]\n\n');
}
