import { isAbsolute } from 'node:path';
import { Worker } from 'node:worker_threads';
import { err, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { makeRedactionWindow, REDACTION_DROP } from './engine.js';
import type { RedactedText, RedactionWindow } from './engine.js';

export { REDACTION_DROP } from './engine.js';
export type { RedactedText } from './engine.js';

export const REDACTION_DEADLINE_MS = 250;
const MAX_PENDING = 8;
const MAX_WORKER_STARTS = 4;
const DROP = ok(REDACTION_DROP);
/** No thread could start, so no thread tried the item. */
const NOT_TRIED = err('IO_ERROR');

export interface RedactionRunner {
  /**
   * An item that a thread tried and that failed or ran past its deadline gives `ok(REDACTION_DROP)`. The runner
   * never replays it. An item that no thread tried, because none could start, gives `err('IO_ERROR')`, never the
   * marker, so the caller can tell the two cases apart.
   */
  redact(text: string, cap: number): Promise<Result<RedactedText>>;
  close(): void;
}

/** The runner of worker threads. A caller that goes on after a failure replaces a spent runner with a new one. */
export interface ThreadRunner extends RedactionRunner {
  /** True once a thread failed or ran past its deadline, or after `close`. A new runner has the whole start budget. */
  spent(): boolean;
}

/** One run makes at most this many redaction runners. Each runner starts at most four threads. */
export const MAX_RUNNERS = 16;

export interface Runners {
  /** The runner for the next text. A spent runner is replaced until the budget of runners is used up. */
  next(): RedactionRunner;
  /** True once the last runner of the budget is spent. A caller with more work can then stop. */
  spent(): boolean;
  close(): void;
}

export function runnerPool(make: () => ThreadRunner): Runners {
  let current: ThreadRunner | undefined;
  let left = MAX_RUNNERS;
  return {
    next: () => {
      if (current !== undefined && (!current.spent() || left <= 0)) return current;
      current?.close();
      left -= 1;
      current = make();
      return current;
    },
    spent: () => left <= 0 && current?.spent() === true,
    close: () => current?.close(),
  };
}

interface Job {
  readonly id: number;
  readonly window: RedactionWindow;
  readonly deadline: number;
  readonly timer: NodeJS.Timeout;
  readonly resolve: (result: Result<RedactedText>) => void;
}

function readReply(reply: unknown, job: Job): RedactedText | undefined {
  if (!Array.isArray(reply) || reply.length !== 2 || reply[0] !== job.id) return undefined;
  const payload: unknown = reply[1];
  if (payload === null || typeof payload !== 'object' ||
      !('text' in payload) || typeof payload.text !== 'string' || payload.text.length > job.window.cap ||
      !('redactions' in payload) || typeof payload.redactions !== 'number' ||
      !Number.isInteger(payload.redactions) || payload.redactions < 0 || payload.redactions > job.window.text.length ||
      !('truncated' in payload) || typeof payload.truncated !== 'boolean' ||
      (job.window.truncated && !payload.truncated)) return undefined;
  return { text: payload.text, redactions: payload.redactions, truncated: payload.truncated };
}

/** Reuse one worker. A deadline includes time in the queue and time to start the worker. */
export function createRedactionRunner(workerEntry: string | URL = new URL('./worker-entry.js', import.meta.url)): ThreadRunner {
  const queue: Job[] = [];
  let worker: Worker | undefined;
  let active: Job | undefined;
  let closed = false;
  let failed = false;
  let starts = 0;
  let nextId = 0;

  function settle(job: Job, result: Result<RedactedText>): void {
    clearTimeout(job.timer);
    job.resolve(result);
  }

  function retire(thread: Worker): void {
    worker = undefined;
    failed = true;
    // Do not defer a fail-closed result until Node finishes thread teardown.
    void thread.terminate().catch(() => undefined);
  }

  function finish(thread: Worker, reply?: unknown): void {
    if (thread !== worker) return;
    const job = active;
    active = undefined;
    const value = job !== undefined && performance.now() < job.deadline ? readReply(reply, job) : undefined;
    if (value === undefined) retire(thread);
    else thread.unref();
    if (job !== undefined) settle(job, value === undefined ? DROP : ok(value));
    dispatch();
  }

  function spawn(): Worker | undefined {
    if (starts >= MAX_WORKER_STARTS) return undefined;
    starts += 1;
    try {
      const thread = new Worker(workerEntry, { execArgv: [], env: {}, stdout: true, stderr: true });
      // Discard all worker output, including errors that could contain input text.
      thread.stdout.resume();
      thread.stderr.resume();
      thread.on('message', (reply: unknown) => finish(thread, reply));
      thread.on('messageerror', () => finish(thread));
      thread.on('error', () => finish(thread));
      thread.on('exit', () => finish(thread));
      return thread;
    } catch {
      failed = true;
      return undefined;
    }
  }

  function dispatch(): void {
    if (closed || active !== undefined) return;
    for (let i = 0; i < MAX_PENDING; i += 1) {
      const job = queue.shift();
      if (job === undefined) return;
      if (performance.now() >= job.deadline) {
        settle(job, DROP);
        continue;
      }
      worker ??= spawn();
      if (worker === undefined) {
        settle(job, NOT_TRIED);
        continue;
      }
      try {
        worker.ref();
        worker.postMessage([job.id, job.window]);
        active = job;
        return;
      } catch {
        retire(worker);
      }
      settle(job, DROP);
    }
  }

  return {
    async redact(text, cap) {
      if (closed || queue.length + Number(active !== undefined) >= MAX_PENDING) return DROP;
      const deadline = performance.now() + REDACTION_DEADLINE_MS;
      const window = makeRedactionWindow(text, cap);
      if (!window.ok) return window;
      if (typeof workerEntry === 'string' ? !isAbsolute(workerEntry) : workerEntry.protocol !== 'file:') return DROP;
      const id = nextId;
      nextId = (nextId + 1) % Number.MAX_SAFE_INTEGER;
      return new Promise(resolve => {
        const timer = setTimeout(() => {
          if (active?.id === id && worker !== undefined) {
            finish(worker);
            return;
          }
          const index = queue.findIndex(job => job.id === id);
          const job = index < 0 ? undefined : queue.splice(index, 1)[0];
          if (job !== undefined) settle(job, DROP);
        }, Math.max(0, deadline - performance.now()));
        queue.push({ id, window: window.value, deadline, timer, resolve });
        dispatch();
      });
    },
    spent: () => failed || closed,
    close() {
      closed = true;
      if (worker !== undefined) retire(worker);
      if (active !== undefined) settle(active, DROP);
      active = undefined;
      for (const job of queue.splice(0)) settle(job, DROP);
    },
  };
}
