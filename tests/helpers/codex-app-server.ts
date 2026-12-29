import { createInterface } from 'node:readline';
import type { Exit, Running } from './agent-scratch.js';

/**
 * A client of `codex app-server`: one JSON object for each line on stdin and stdout. Each wait has a time limit. The
 * server can ask a question of its own, for example for an approval, and `answer` gives the reply.
 */

const WAIT_MS = 60_000;
const CLOSE_MS = 10_000;
const MESSAGE_CAP = 20_000;

export interface Message {
  readonly id?: number | string;
  readonly method?: string;
  readonly params?: Readonly<Record<string, any>>;
  readonly result?: any;
  readonly error?: { readonly code: number; readonly message: string };
}

/** Gives the result of a question of the server, or `undefined`, which sends an error. */
export type Answer = (question: Message, notices: readonly Message[]) => Readonly<Record<string, unknown>> | undefined;

export interface AppServer {
  /** Sends a request and returns its result. A reply with an error throws with the message of the server. */
  readonly call: (method: string, params: Readonly<Record<string, unknown>>) => Promise<any>;
  /** Waits for the first notification of this method that `match` accepts. */
  readonly notice: (method: string, match: (params: Readonly<Record<string, any>>) => boolean) => Promise<Message>;
  /** Ends stdin and waits for the end of the child. A child that does not end is killed. */
  readonly close: () => Promise<Exit>;
}

export async function connectAppServer(running: Running, answer: Answer): Promise<AppServer> {
  const notices: Message[] = [];
  const replies = new Map<number, Message>();
  const waiting = new Set<() => void>();
  let requests = 0;

  const send = (message: Readonly<Record<string, unknown>>): void => {
    running.child.stdin?.write(`${JSON.stringify(message)}\n`);
  };

  const take = (message: Message): void => {
    if (message.method === undefined) {
      if (typeof message.id === 'number') replies.set(message.id, message);
    } else if (message.id === undefined) {
      if (notices.length < MESSAGE_CAP) notices.push(message);
    } else {
      const result = answer(message, notices);
      send(result === undefined
        ? { id: message.id, error: { code: -32_601, message: 'The probe gives no answer to this.' } }
        : { id: message.id, result });
    }
  };

  const output = running.child.stdout;
  if (output === null) throw new Error('The app-server has no stdout');
  createInterface({ input: output }).on('line', line => {
    if (line.startsWith('{')) take(JSON.parse(line) as Message);
    for (const look of [...waiting]) look();
  });

  const until = (what: string, pick: () => Message | undefined): Promise<Message> => new Promise((done, fail) => {
    const look = (): void => {
      const found = pick();
      if (found === undefined) return;
      clearTimeout(timer);
      waiting.delete(look);
      done(found);
    };
    const timer = setTimeout(() => {
      waiting.delete(look);
      fail(new Error(`The app-server gave no ${what} in ${WAIT_MS} ms`));
    }, WAIT_MS);
    waiting.add(look);
    look();
  });

  const call: AppServer['call'] = async (method, params) => {
    const id = ++requests;
    send({ id, method, params });
    const reply = await until(`reply to ${method}`, () => replies.get(id));
    if (reply.error !== undefined) throw new Error(`${method}: ${reply.error.message}`);
    return reply.result;
  };

  await call('initialize', {
    clientInfo: { name: 'archive_probe', title: 'Archive probe', version: '0.0.0' },
    capabilities: { experimentalApi: true },
  });
  send({ method: 'initialized' });

  return {
    call,
    notice: (method, match) => until(method, () => notices.find(sent => sent.method === method && match(sent.params ?? {}))),
    close: async () => {
      running.child.stdin?.end();
      const timer = setTimeout(running.kill, CLOSE_MS);
      try {
        return await running.exit;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}
