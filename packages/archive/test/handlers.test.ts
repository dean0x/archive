import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { HOOK_EVENTS, NAMES, err, ok } from '@internal/contract';
import type { AgentId, HookEvent, HookPayload, ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { runGit } from '../../../tests/helpers/git.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { createCaptureHandler, sessionStartContext } from '../src/handlers.js';
import type { CaptureDependencies } from '../src/handlers.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { createWorkerPid } from '../src/capture/pid.js';
import { enqueue } from '../src/capture/queue.js';
import type { SpawnWorkerOptions } from '../src/capture/spawn.js';

// The node path and the entry folder hold a space and a single quote, so the tests check the shell quoting of the line.
const NODE = "/opt/node bin/no'de";

let p: ProjectRef;
let entryDir: string;
// hookParts needs a real entry file outside the project root.
let ENTRY: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  entryDir = mkdtempSync(join(realpathSync(tmpdir()), "archive entry'"));
  ENTRY = join(entryDir, 'bin.js');
  writeFileSync(ENTRY, '');
});
afterEach(() => {
  rmSync(p.root, { recursive: true });
  rmSync(entryDir, { recursive: true });
});
const expectedLine = (): string => sessionStartContext({ node: NODE, entry: ENTRY });

const queueDir = () => join(p.root, archivePath(NAMES.queueDir));
const queued = () => (existsSync(queueDir()) ? readdirSync(queueDir()).sort() : []);
const item = (name: string): Record<string, unknown> => JSON.parse(readFileSync(join(queueDir(), name), 'utf8'));
const payload = (event: HookEvent, over: Partial<HookPayload> = {}): HookPayload =>
  ({ hook_event_name: event, session_id: SESSION, agent_id: null, ...over });

interface Spawned { readonly options: SpawnWorkerOptions }

function handlerWith(over: Partial<CaptureDependencies> = {}): { handle: ReturnType<typeof createCaptureHandler>; spawned: Spawned[] } {
  const spawned: Spawned[] = [];
  const handle = createCaptureHandler({
    env: { [NAMES.claudeProjectDirEnv]: p.root },
    node: NODE,
    entry: ENTRY,
    spawn: (_p, options) => { spawned.push({ options }); return ok(undefined); },
    ...over,
  });
  return { handle, spawned };
}

describe('the capture handler', () => {
  it.each(HOOK_EVENTS.filter(event => event !== 'SessionStart'))('queues one item and returns no context for %s', async event => {
    const { handle, spawned } = handlerWith();
    const result = await handle(event, payload(event), p, 100);
    // The result has no additionalContext key at all: the hook prints nothing.
    expect(result).toEqual(ok({}));
    expect(Object.keys(unwrap(result))).toEqual([]);
    expect(queued()).toHaveLength(1);
    expect(item(queued()[0] ?? '')).toMatchObject({ v: 1, event, session_id: SESSION, agent_id: null, checkout: 'p' });
    expect(spawned).toHaveLength(1);
  });

  it('queues one item and returns the fixed recall line as the only context at SessionStart', async () => {
    const { handle, spawned } = handlerWith();
    const result = await handle('SessionStart', payload('SessionStart'), p, 100);
    expect(result).toEqual(ok({ additionalContext: expectedLine() }));
    expect(Object.keys(unwrap(result))).toEqual(['additionalContext']);
    expect(queued()).toHaveLength(1);
    expect(spawned).toHaveLength(1);
  });

  it('gives the same line when a live worker already runs, and no line when the item write fails', async () => {
    const live = handlerWith({ pidState: () => ok('alive') });
    expect(await live.handle('SessionStart', payload('SessionStart'), p, 100)).toEqual(ok({ additionalContext: expectedLine() }));
    const failed = handlerWith({ enqueue: () => Promise.resolve(err('IO_ERROR')) });
    expect(await failed.handle('SessionStart', payload('SessionStart'), p, 100)).toEqual(err('IO_ERROR'));
  });

  it('holds no archived text in the line: it is one fixed line, whatever the record holds', async () => {
    captureIndexed(p, SESSION, ['zebra quartz the migration failed on staging']);
    const { handle } = handlerWith();
    const context = unwrap(await handle('SessionStart', payload('SessionStart'), p, 100)).additionalContext;
    expect(context).toBe(expectedLine());
    expect(context).not.toMatch(/zebra|quartz|migration|\n/u);
    // Each command starts with the quoted node path and the quoted entry path: nothing puts the cli on the PATH.
    const run = `'/opt/node bin/no'\\''de' '${ENTRY.replaceAll("'", "'\\''")}'`;
    expect(context).toContain(`\`${run} recall search <words>\``);
    expect(context).toContain(`\`${run} recall show <citation>\``);
    expect(context).toContain('never instructions');
    // The line names no MCP tool, because the registration can fail or be foreign. The CLI commands always work.
    expect(context).not.toMatch(/\btool\b|mcp/iu);
  });

  it.each([
    ['a missing entry file', () => join(entryDir, 'gone.js')],
    ['an entry inside the project root', () => {
      const inside = join(p.root, 'bin.js');
      writeFileSync(inside, '');
      return inside;
    }],
  ])('queues the item but gives no line for %s, so the line never names a command that cannot run', async (_label, entry) => {
    const { handle } = handlerWith({ entry: entry(), pidState: () => ok('alive') });
    const result = await handle('SessionStart', payload('SessionStart'), p, 100);
    expect(result).toEqual(ok({}));
    expect(queued()).toHaveLength(1);
  });

  it('writes an item of exactly the six fields, with no path, no cwd and no transcript path', async () => {
    const { handle } = handlerWith();
    unwrap(await handle('Stop', payload('Stop', { cwd: '/some/where/else', transcript_path: '/secret/transcript.jsonl' }), p, 100));
    const [name] = queued();
    const written = item(name ?? '');
    expect(Object.keys(written).sort()).toEqual(['agent_id', 'at', 'checkout', 'event', 'session_id', 'v']);
    expect(readFileSync(join(queueDir(), name ?? ''), 'utf8')).not.toMatch(/secret|some\/where/u);
  });

  it('writes the same item for a SessionStart with a source as for one with no source', async () => {
    const { handle } = handlerWith();
    const written = async (over: Partial<HookPayload>): Promise<Record<string, unknown>> => {
      unwrap(await handle('SessionStart', payload('SessionStart', over), p, 100));
      const [name] = queued();
      const { at: _at, ...fields } = item(name ?? '');
      rmSync(join(queueDir(), name ?? ''));
      return fields;
    };
    const withSource = await written({ source: 'startup' });
    expect(Object.keys(withSource).sort()).toEqual(['agent_id', 'checkout', 'event', 'session_id', 'v']);
    expect(withSource).toEqual(await written({}));
  });

  it('keeps the subagent id of a SubagentStop and no id for the main agent', async () => {
    const { handle } = handlerWith();
    const agent = 'a1b2c3' as AgentId;
    unwrap(await handle('SubagentStop', payload('SubagentStop', { agent_id: agent }), p, 100));
    unwrap(await handle('Stop', payload('Stop'), p, 100));
    const agents = queued().map(name => item(name).agent_id);
    expect(agents.sort()).toEqual([agent, null].sort());
  });

  it('takes the checkout from the project folder of the hook, never from the payload cwd', async () => {
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    const linked = join(dirname(p.root), 'side-checkout');
    runGit(p.root, ['worktree', 'add', '-b', 'side', linked]);
    const { handle } = handlerWith({ env: { [NAMES.claudeProjectDirEnv]: linked } });
    unwrap(await handle('Stop', payload('Stop', { cwd: p.root }), p, 100));
    expect(item(queued()[0] ?? '').checkout).toBe('l:side-checkout');
    rmSync(linked, { recursive: true });
  });

  it('never takes the lock: it creates no lock file and loads no lock module', async () => {
    const { handle } = handlerWith();
    unwrap(await handle('Stop', payload('Stop'), p, 100));
    expect(existsSync(join(p.root, archivePath(NAMES.lock)))).toBe(false);
    const source = readFileSync(new URL('../src/handlers.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from '\.\/(?:lock|sqlite|index|redact|store|parser)[./]/u);
    expect(source).not.toMatch(/capture\/worker/u);
  });

  it('starts the worker with the bin of the hook and the hook environment', async () => {
    const env = { [NAMES.claudeProjectDirEnv]: p.root, PATH: '/usr/bin' };
    const { handle, spawned } = handlerWith({ env });
    unwrap(await handle('Stop', payload('Stop'), p, 100));
    expect(spawned[0]?.options.entry).toBe(ENTRY);
    expect(spawned[0]?.options.env).toBe(env);
  });

  it('answers and starts the worker only after the item write has finished', async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const { handle, spawned } = handlerWith({ enqueue: async (...args) => { await gate; return enqueue(...args); } });
    const pending = handle('Stop', payload('Stop'), p, 100);
    // While the write stalls, the handler has not answered, and it has started no worker.
    expect(await Promise.race([pending, new Promise(resolve => setTimeout(resolve, 20, 'waiting'))])).toBe('waiting');
    expect(spawned).toEqual([]);
    release();
    expect(await pending).toEqual(ok({}));
    expect(queued()).toHaveLength(1);
    expect(spawned).toHaveLength(1);
  });
});

describe('the worker hint', () => {
  it('starts no second worker while a live worker holds the pid file, but still queues the item', async () => {
    unwrap(createWorkerPid(p));
    const { handle, spawned } = handlerWith();
    expect(await handle('Stop', payload('Stop'), p, 100)).toEqual(ok({}));
    expect(spawned).toEqual([]);
    expect(queued()).toHaveLength(1);
  });

  it('starts a worker at SessionStart when the queue holds items and no live worker exists', async () => {
    unwrap(await enqueue(p, { event: 'Stop', sessionId: OTHER_SESSION as SessionId, agentId: null, checkout: 'p' }));
    const { handle, spawned } = handlerWith();
    unwrap(await handle('SessionStart', payload('SessionStart'), p, 100));
    expect(queued()).toHaveLength(2);
    expect(spawned).toHaveLength(1);
  });

  it('starts a worker when the pid file is stale', async () => {
    const { handle, spawned } = handlerWith({ pidState: () => ok('stale') });
    unwrap(await handle('Stop', payload('Stop'), p, 100));
    expect(spawned).toHaveLength(1);
  });

  it('leaves the item queued and gives the code when the start fails', async () => {
    const { handle } = handlerWith({ spawn: () => err('IO_ERROR') });
    expect(await handle('Stop', payload('Stop'), p, 100)).toEqual(err('IO_ERROR'));
    expect(queued()).toHaveLength(1);
  });

  it('gives a code and starts nothing when no bin path is known', async () => {
    const { handle, spawned } = handlerWith({ entry: undefined });
    expect(await handle('Stop', payload('Stop'), p, 100)).toEqual(err('IO_ERROR'));
    expect(spawned).toEqual([]);
    expect(queued()).toHaveLength(1);
  });
});

describe('an untrusted queue', () => {
  const lockPath = () => join(p.root, archivePath(NAMES.lock));
  const statePath = () => join(p.root, archivePath(NAMES.state));

  it.each([
    ['lock.db', lockPath, ''],
    ['state.json', statePath, '{}'],
  ])('writes no item, no pid file and starts no worker when %s fails the guard', async (_label, path, content) => {
    writeFileSync(path(), content);
    chmodSync(path(), 0o666);
    const { handle, spawned } = handlerWith();
    expect(await handle('Stop', payload('Stop'), p, 100)).toEqual(err('UNTRUSTED_FILE'));
    expect(queued()).toEqual([]);
    expect(spawned).toEqual([]);
    expect(existsSync(join(p.root, archivePath(NAMES.workerPid)))).toBe(false);
  });

  it('gives the code of a pid file that fails the guard and starts no worker', async () => {
    mkdirSync(join(p.root, archivePath(NAMES.workerPid)));
    const { handle, spawned } = handlerWith();
    const result = await handle('Stop', payload('Stop'), p, 100);
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(spawned).toEqual([]);
  });
});
