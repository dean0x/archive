// The Agent Client Protocol mode of a real coding agent, for the probes: JSON-RPC 2.0, one object for each line. The
// client allows each tool call one time, as a person who reads the question does. Each wait has a time limit.
import { createInterface } from 'node:readline';
import type { Exit, Running } from './agent-scratch.js';

const WAIT_MS = 90_000;
const CLOSE_MS = 10_000;
const MESSAGE_CAP = 20_000;

type Raw = Readonly<Record<string, any>>;

export interface Acp {
  /** Sends a request and returns its result. A reply with an error throws with the message of the agent. */
  readonly call: (method: string, params: Raw) => Promise<any>;
  readonly notify: (method: string, params: Raw) => void;
  /** The params of each `session/request_permission` that the agent sent. */
  readonly asked: readonly Raw[];
  /** The end of what the agent wrote to stderr. */
  readonly problems: () => string;
  /** Ends stdin and waits for the end of the child. A child that does not end is killed. */
  readonly close: () => Promise<Exit>;
}

export async function connectAcp(running: Running): Promise<Acp> {
  const replies = new Map<number, Raw>();
  const asked: Raw[] = [];
  const waiting = new Set<() => void>();
  let problems = '';
  let requests = 0;
  running.child.stderr?.on('data', (chunk: Buffer) => {
    problems = (problems + chunk.toString('utf8')).slice(-1_500);
  });

  const send = (message: Raw): void => {
    running.child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`);
  };

  const take = (message: Raw): void => {
    if (message.method === undefined) {
      if (typeof message.id === 'number') replies.set(message.id, message);
    } else if (message.id !== undefined) {
      if (message.method !== 'session/request_permission') {
        send({ id: message.id, error: { code: -32_601, message: 'The probe gives no answer to this.' } });
        return;
      }
      if (asked.length < MESSAGE_CAP) asked.push(message.params as Raw);
      const options = (message.params?.options ?? []) as Raw[];
      const once = options.find(option => option.kind === 'allow_once') ?? options[0];
      send({ id: message.id, result: { outcome: { outcome: 'selected', optionId: once?.optionId } } });
    }
  };

  const output = running.child.stdout;
  if (output === null) throw new Error('The agent has no stdout');
  createInterface({ input: output }).on('line', line => {
    if (line.startsWith('{')) take(JSON.parse(line) as Raw);
    for (const look of [...waiting]) look();
  });

  const call: Acp['call'] = async (method, params) => {
    const id = ++requests;
    send({ id, method, params });
    const reply = await new Promise<Raw>((done, fail) => {
      const look = (): void => {
        const found = replies.get(id);
        if (found === undefined) return;
        clearTimeout(timer);
        waiting.delete(look);
        done(found);
      };
      const timer = setTimeout(() => {
        waiting.delete(look);
        fail(new Error(`The agent gave no reply to ${method} in ${WAIT_MS} ms: ${problems}`));
      }, WAIT_MS);
      waiting.add(look);
      look();
    });
    if (reply.error !== undefined) throw new Error(`${method}: ${JSON.stringify(reply.error).slice(0, 600)}`);
    return reply.result;
  };

  await call('initialize', { protocolVersion: 1, clientCapabilities: {} });

  return {
    call, asked,
    notify: (method, params) => send({ method, params }),
    problems: () => problems,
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
