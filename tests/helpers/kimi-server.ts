// The local server of the real Kimi Code program, for the probes. Each wait has a time limit.
import { createServer } from 'node:net';
import type { Running, Scratch } from './agent-scratch.js';

const WAIT_MS = 60_000;

type Raw = Readonly<Record<string, any>>;

/** A free port of this machine. */
const freePort = (): Promise<number> => new Promise((done, fail) => {
  const probe = createServer();
  probe.on('error', fail);
  probe.listen(0, '127.0.0.1', () => {
    const { port } = probe.address() as { port: number };
    probe.close(() => done(port));
  });
});

const pause = () => new Promise(done => setTimeout(done, 100));

/** The first line of JSON that a process writes. */
const firstJson = (running: Running): Promise<Raw> => new Promise((done, fail) => {
  let seen = '';
  const timer = setTimeout(() => fail(new Error(`the server did not start: ${seen.slice(-600)}`)), WAIT_MS);
  const take = (chunk: Buffer): void => {
    seen += chunk.toString('utf8');
    const line = seen.split('\n').slice(0, -1).find(one => one.startsWith('{'));
    if (line === undefined) return;
    clearTimeout(timer);
    done(JSON.parse(line) as Raw);
  };
  running.child.stdout?.on('data', take);
  running.child.stderr?.on('data', take);
});

/**
 * Start `kimi web` in a folder. `settle` waits until a session is idle and approves what a tool asks on the way, one
 * request at a time.
 */
export async function connectKimi(scratch: Scratch, program: string, env: NodeJS.ProcessEnv, cwd: string = scratch.work) {
  const port = await freePort();
  const running = scratch.start(process.execPath, [program, 'web', '--json', '--no-open', '--port', String(port)],
    { env, cwd, timeoutMs: 240_000 });
  const ready = await firstJson(running);
  const token = String(ready.token ?? ready.data?.token);
  const send = async (method: string, path: string, body?: Raw): Promise<any> => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1${path}`, {
      method, signal: AbortSignal.timeout(WAIT_MS),
      headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const answer = await response.json() as Raw;
    if (answer.code !== 0) throw new Error(`${method} ${path}: ${JSON.stringify(answer).slice(0, 700)}`);
    return answer.data;
  };
  const settle = async (session: string): Promise<void> => {
    let idle = 0;
    let last: Raw = {};
    for (let round = 0; round < 300; round += 1) {
      await pause();
      last = await send('GET', `/sessions/${session}`);
      if (last.pending_interaction !== 'none') {
        const waiting = await send('GET', `/sessions/${session}/interactions`);
        for (const item of waiting.items as Raw[]) {
          await send('POST', `/sessions/${session}/interactions/${item.interaction_id}`, { kind: 'approval', decision: 'approved' });
        }
      }
      idle = last.activity === 'idle' && last.pending_interaction === 'none' ? idle + 1 : 0;
      if (idle >= 5) return;
    }
    throw new Error(`the session did not become idle: ${JSON.stringify(last).slice(0, 900)}`);
  };
  return {
    running, send, settle,
    open: async (folder: string): Promise<string> => String((await send('POST', '/sessions', { metadata: { cwd: folder } })).id),
    prompt: async (session: string, text: string): Promise<void> => {
      await send('POST', `/sessions/${session}/prompts`, { content: [{ type: 'text', text }] });
      await settle(session);
    },
    close: async () => {
      running.kill();
      return running.exit;
    },
  };
}
