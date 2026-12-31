import { spawn } from 'node:child_process';
import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES, parseAgentKey } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { coverAllAgents } from '../../archive/src/agents/decision.js';
import { sessionIdFor } from '../../archive/src/agents/identity.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { repairAtStart } from '../../archive/src/store/repair.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { BARRIER_CHILD_KILL_MS, makeBarrier, release, waitForReach } from '../../../tests/helpers/barrier.js';
import { thread, writeRollout } from '../../../tests/helpers/codex-rollout.js';
import { runGit } from '../../../tests/helpers/git.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { workerEnv } from '../../../tests/helpers/worker-fixture.js';
import { runUninstall } from '../src/commands/uninstall.js';
import { registry } from '../src/registry.js';

const bin = fileURLToPath(new URL('../dist/bin.js', import.meta.url));
const scanChild = fileURLToPath(new URL('../../../tests/helpers/scan-child.ts', import.meta.url));
const ID = unwrap(sessionIdFor('reader', unwrap(parseAgentKey('codex')), thread(1)));
/** More events than two batches hold, so one batch is still to come in each case. */
const PROMPTS = Array.from({ length: 2_500 }, (_, index) => `Invented request ${index}.`);

let p: ProjectRef;
let codexHome: string;
let barrier: string;

beforeEach(() => {
  p = unwrap(checkActiveProject(installedRoot(true)));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
  unwrap(repairAtStart(p));
  unwrap(coverAllAgents(p, { clock: () => Date.parse('2026-12-29T12:00:00.000Z') }));
  codexHome = realpathSync(mkdtempSync(join(homedir(), 'codex-home-')));
  barrier = makeBarrier();
  writeRollout(codexHome, thread(1), { cwd: p.root, at: '2026-12-29T13:00:00.000Z', prompts: PROMPTS });
});
afterEach(() => {
  for (const path of [p.root, codexHome, barrier]) rmSync(path, { recursive: true, force: true });
});

/** A real second process: a lock of this process gives no wait. */
function worker(mode: 'between' | 'ask' | 'write' | 'stuck') {
  const child = spawn(process.execPath, [scanChild, barrier, mode], {
    cwd: p.root, env: { ...workerEnv(p), [NAMES.startReasonEnv]: 'hook', CODEX_HOME: codexHome, PATH: '/usr/bin:/bin' },
    stdio: ['ignore', 'pipe', 'ignore'], timeout: BARRIER_CHILD_KILL_MS, killSignal: 'SIGKILL',
  });
  let out = '';
  child.stdout.on('data', chunk => { out += String(chunk); });  return new Promise<{ status: number | null; out: string }>(resolve => {
    child.on('close', status => resolve({ status, out }));
  });
}

const uninstall = () => runUninstall(
  { cwd: p.root, node: process.execPath, entry: bin, registry, env: { HOME: homedir(), PATH: '' } }, { purge: false },
);

/** Every byte of the data folder, but the pid file, which the worker removes at its end. */
const store = (): Record<string, string> =>
  snapshot(join(p.root, NAMES.dataDir), [join(NAMES.archiveDir, NAMES.workerPid)]);
/** The stored rows of the session, and the files that hold them. */
const session = (files: Record<string, string>) => {
  const own = Object.entries(files).filter(([name]) => name.includes(ID));
  const events = own.find(([name]) => name.endsWith('.jsonl'))?.[1].split(' ')[2] ?? '';
  return { rows: Buffer.from(events, 'base64').toString('utf8').match(/Invented request \d+\./gu)?.length ?? 0, own };
};

describe('`uninstall` while a worker is in the middle of a session', () => {
  it.each([
    ['between two batches', 'between', 'between'],
    ['in a write that has not asked for consent', 'ask', 'write'],
    ['in a write that has asked for consent', 'write', 'write'],
  ] as const)('stores no row after it returned, with the worker %s', async (_, mode, point) => {
    const ended = worker(mode);
    await waitForReach(barrier, point);

    const done = await uninstall();
    const atReturn = store();
    if (mode === 'between') release(barrier, point);
    const child = await ended;
    const after = store();

    expect(done).toMatchObject({ exitCode: 0, stdout: expect.arrayContaining(['uninstalled']) });
    expect(child).toEqual({ status: 0, out: 'NOT_ACTIVE' });
    const [first, last] = [session(atReturn), session(after)];
    expect([first.rows > 0, first.rows < PROMPTS.length, first.own.length > 0]).toEqual([true, true, true]);
    expect([last.rows, JSON.stringify(last.own) === JSON.stringify(first.own), JSON.stringify(after) === JSON.stringify(atReturn)])
      .toEqual([first.rows, true, true]);
  });

  it('gives LOCK_BUSY if the write does not end, and a new run finishes the work', async () => {
    const ended = worker('stuck');
    await waitForReach(barrier, 'write');

    const busy = await uninstall();
    release(barrier, 'write');
    const child = await ended;
    const again = await uninstall();

    expect(busy.exitCode).not.toBe(0);
    expect(busy.stderr.join('\n')).toContain('LOCK_BUSY');
    expect(again).toMatchObject({ exitCode: 0, stdout: expect.arrayContaining(['uninstalled']) });
    expect(child).toEqual({ status: 0, out: 'NOT_ACTIVE' });
  });
});
