// The RPC mode of the real Pi program, for the probes. Each wait has a time limit.
import type { Running } from './agent-scratch.js';

const WAIT_MS = 60_000;

type Raw = Readonly<Record<string, any>>;

/** The RPC lines of one Pi process. */
export function connectPi(running: Running) {
  const seen: Raw[] = [];
  let rest = '';
  let sent = 0;
  let wake = (): void => {};
  let problems = '';
  running.child.stderr?.on('data', (chunk: Buffer) => {
    problems = (problems + chunk.toString('utf8')).slice(-600);
  });
  running.child.stdout?.on('data', (chunk: Buffer) => {
    const lines = (rest + chunk.toString('utf8')).split('\n');
    rest = lines.pop() ?? '';
    for (const line of lines) if (line.startsWith('{')) seen.push(JSON.parse(line) as Raw);
    wake();
  });
  const until = (from: number, matches: (message: Raw) => boolean, what: string): Promise<Raw> =>
    new Promise((done, fail) => {
      const timer = setTimeout(() => fail(new Error(`no ${what}: ${JSON.stringify(seen.slice(-3)).slice(0, 900)} ${problems}`)), WAIT_MS);
      wake = (): void => {
        const found = seen.slice(from).find(matches);
        if (found === undefined) return;
        clearTimeout(timer);
        done(found);
      };
      wake();
    });
  const send = async (command: Raw): Promise<Raw> => {
    const id = `req-${sent += 1}`;
    const from = seen.length;
    running.child.stdin?.write(`${JSON.stringify({ id, ...command })}\n`);
    const answer = await until(from, message => message.type === 'response' && message.id === id, String(command.type));
    if (answer.success !== true) throw new Error(`${String(command.type)} failed: ${String(answer.error)}`);
    return answer.data ?? {};
  };
  /** Send a command that starts a run, and wait until Pi will not continue. */
  const run = async (command: Raw): Promise<void> => {
    const from = seen.length;
    await send(command);
    await until(from, message => message.type === 'agent_settled', `end of ${String(command.message ?? command.type)}`);
  };
  return {
    send, run,
    close: async () => {
      running.child.stdin?.end();
      return running.exit;
    },
  };
}
