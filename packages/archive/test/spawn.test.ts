import { chmodSync, mkdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { AGENT_TABLE, sessionPlaces } from '../src/agents/table.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { acquireWorkerPid, releaseWorkerPid, touchWorkerPid, workerPidState } from '../src/capture/pid.js';
import { parseStartReason, spawnWorker, startRights, workerEnv } from '../src/capture/spawn.js';
import { CLAUDE_ONLY, fixedTable } from '../../../tests/helpers/agent-table.js';

const WITH_CODEX = fixedTable('codex');

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const ENTRY = '/opt/archive/dist/bin.js';

interface Call { readonly command: string; readonly args: readonly string[]; readonly options: SpawnOptions; unrefs: number }

function recorder(): { readonly calls: Call[]; readonly spawn: (c: string, a: readonly string[], o: SpawnOptions) => ChildProcess } {
  const calls: Call[] = [];
  return {
    calls,
    spawn: (command, args, options) => {
      const call: Call = { command, args, options, unrefs: 0 };
      calls.push(call);
      return { on: () => undefined, unref: () => { call.unrefs += 1; } } as unknown as ChildProcess;
    },
  };
}

describe('spawnWorker', () => {
  it('starts the bin with the internal command only, detached, with ignored stdio, outside the project, then unrefs', () => {
    const { calls, spawn } = recorder();
    unwrap(spawnWorker(p, { entry: ENTRY, env: {}, reason: 'hook', execPath: '/usr/bin/node', spawn }));
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.command).toBe('/usr/bin/node');
    expect(call?.args).toEqual(['--disable-warning=ExperimentalWarning', ENTRY, NAMES.captureWorkerCommand]);
    expect(call?.options).toMatchObject({ shell: false, detached: true, stdio: 'ignore' });
    expect(call?.options.cwd).not.toBe(p.root);
    expect(String(call?.options.cwd).startsWith(p.root)).toBe(false);
    expect(call?.unrefs).toBe(1);
  });

  it('gives the worker exactly the allow list, the resolved root, the recursion guard and the start reason', () => {
    const env = {
      PATH: '/usr/bin', HOME: '/home/u', TMPDIR: '/tmp/x', LANG: 'C', [NAMES.claudeProjectDirEnv]: p.root,
      [NAMES.claudeConfigDirEnv]: '/home/u/.claude-alt', ANTHROPIC_API_KEY: 'secret', GIT_DIR: '/x', NODE_OPTIONS: '--inspect',
      [NAMES.projectRootEnv]: '/elsewhere', [NAMES.internalEnv]: '0', [NAMES.startReasonEnv]: 'command',
      CODEX_HOME: '/home/u/.codex-alt',
    };
    expect(workerEnv(env, p.root, 'hook', CLAUDE_ONLY)).toEqual({
      PATH: '/usr/bin', HOME: '/home/u', TMPDIR: '/tmp/x', LANG: 'C', [NAMES.claudeProjectDirEnv]: p.root,
      [NAMES.claudeConfigDirEnv]: '/home/u/.claude-alt', [NAMES.internalEnv]: '1', [NAMES.projectRootEnv]: p.root,
      [NAMES.startReasonEnv]: 'hook',
    });
  });

  it.each(['hook', 'command', 'server', 'watch', 'tool'] as const)('tells the worker that a %s started it, not the caller', reason => {
    const { calls, spawn } = recorder();
    const inherited = reason === 'hook' ? 'tool' : 'hook';
    unwrap(spawnWorker(p, { entry: ENTRY, env: { [NAMES.startReasonEnv]: inherited }, reason, spawn }));
    expect(calls[0]?.options.env?.[NAMES.startReasonEnv]).toBe(reason);
  });

  it('copies the variable of an active agent by its name', () => {
    expect(workerEnv({ CODEX_HOME: '/data/codex' }, p.root, 'hook', WITH_CODEX).CODEX_HOME).toBe('/data/codex');
    expect(workerEnv({}, p.root, 'hook', WITH_CODEX)).not.toHaveProperty('CODEX_HOME');
  });

  it.each(['relative/codex', '/data/../codex', '/data/co\ndex', '/data/co\0dex'])(
    'does not pass the bad home value %j or turn it into an empty value', value => {
      expect(workerEnv({ CODEX_HOME: value }, p.root, 'hook', WITH_CODEX).CODEX_HOME)
        .not.toEqual(expect.stringMatching(/^$|[/\u0000-\u001f]/u));
    },
  );

  const activeRows = AGENT_TABLE.filter(row => row.active && row.variables.length > 0);
  it.each(activeRows)('keeps the session places of $product in the worker', row => {
    for (const { name } of row.variables) {
      for (const value of ['relative.db', ':memory:', '', '/invented/data', undefined]) {
        const env = { HOME: '/invented/home', ...(value === undefined ? {} : { [name]: value }) };
        expect(sessionPlaces(row, workerEnv(env, p.root, 'hook')), `${name}=${value}`)
          .toEqual(sessionPlaces(row, env));
      }
    }
  });

  it.each(['relative/claude', '/data/../claude'])('copies the Claude Code folder variable %j as before', value => {
    expect(workerEnv({ [NAMES.claudeConfigDirEnv]: value }, p.root, 'hook')[NAMES.claudeConfigDirEnv]).toBe(value);
    expect(workerEnv({ [NAMES.claudeConfigDirEnv]: '' }, p.root, 'hook')).not.toHaveProperty(NAMES.claudeConfigDirEnv);
  });

  it.each(['/managed/consent.json', '', 'relative/consent.json'])('keeps a managed environment across capture starts: %j', value => {
    const { calls, spawn } = recorder();
    const options = { entry: '/managed/archive.mjs', env: { [NAMES.consentFileEnv]: value }, reason: 'hook' as const, spawn };
    unwrap(spawnWorker(p, options));
    unwrap(spawnWorker(p, options));
    expect(calls.map(call => [call.args, call.options.env?.[NAMES.consentFileEnv]])).toEqual(
      Array(2).fill([['--disable-warning=ExperimentalWarning', options.entry, NAMES.captureWorkerCommand], value]),
    );
  });

  it('leaves a variable out that the parent does not have', () => {
    expect(Object.keys(workerEnv({ PATH: '/usr/bin' }, p.root, 'hook')).sort()).toEqual(
      ['PATH', NAMES.internalEnv, NAMES.projectRootEnv, NAMES.startReasonEnv].sort(),
    );
  });

  it('picks a working directory outside the project even when the first choice is inside it', () => {
    const { calls, spawn } = recorder();
    const inside = join(p.root, 'tmp');
    mkdirSync(inside);
    unwrap(spawnWorker(p, { entry: ENTRY, env: {}, reason: 'hook', spawn, outside: [inside, p.root, homedir()] }));
    expect(calls[0]?.options.cwd).toBe(homedir());
  });

  it('starts nothing when no folder lies outside the project', () => {
    const { calls, spawn } = recorder();
    const result = spawnWorker(p, { entry: ENTRY, env: {}, reason: 'hook', spawn, outside: [p.root] });
    expect(result.ok ? 'ok' : result.error.code).toBe('IO_ERROR');
    expect(calls).toEqual([]);
  });

  it.each(['relative/bin.js', '/opt/../opt/bin.js', '/opt/bin\n.js'])('refuses the entry %j and starts nothing', entry => {
    const { calls, spawn } = recorder();
    const result = spawnWorker(p, { entry, env: {}, reason: 'hook', spawn });
    expect(result.ok ? 'ok' : result.error.code).toBe('BAD_INPUT');
    expect(calls).toEqual([]);
  });

  it('returns a code when the start throws and never throws', () => {
    const result = spawnWorker(p, {
      entry: ENTRY, env: {}, reason: 'hook', spawn: () => { throw new Error('EACCES /secret/path'); },
    });
    expect(result).toEqual(err('IO_ERROR'));
  });

  it('does not stop the parent on a late start error', () => {
    let handler: (() => void) | undefined;
    const spawn = () => ({ on: (_name: string, fn: () => void) => { handler = fn; }, unref: () => undefined }) as unknown as ChildProcess;
    expect(spawnWorker(p, { entry: ENTRY, env: {}, reason: 'hook', spawn })).toEqual(ok(undefined));
    expect(() => handler?.()).not.toThrow();
  });
});

describe('the start reason', () => {
  it.each(['hook', 'command', 'server', 'watch', 'tool'])('reads the word %s', word => {
    expect(parseStartReason(word)).toBe(word);
  });

  it.each([undefined, '', 'Hook', 'hook ', 'init', 'constructor', 'toString'])('counts %j as a tool start', word => {
    expect(parseStartReason(word)).toBe('tool');
  });

  it.each([
    ['hook', true, true, true],
    ['command', true, true, true],
    ['server', true, true, false],
    ['watch', true, true, false],
    ['tool', true, false, false],
  ] as const)('gives a %s start its rights', (reason, readsSessions, changesSettings, writesDecision) => {
    expect(startRights(reason)).toEqual({ readsSessions, changesSettings, writesDecision });
  });
});

describe('worker pid hint', () => {
  const pidPath = () => join(p.root, archivePath(NAMES.workerPid));

  it('is absent before any worker, alive for this process, and removed by its owner', () => {
    expect(unwrap(workerPidState(p))).toBe('absent');
    expect(unwrap(acquireWorkerPid(p))).toBe('acquired');
    expect(unwrap(workerPidState(p))).toBe('alive');
    unwrap(releaseWorkerPid(p));
    expect(unwrap(workerPidState(p))).toBe('absent');
  });

  it('keeps a pid file of another process on release', () => {
    writeFileSync(pidPath(), `${JSON.stringify({ pid: process.pid + 1, started_at: '2026-12-14T00:00:00Z' })}\n`);
    unwrap(releaseWorkerPid(p));
    expect(unwrap(workerPidState(p, { alive: () => ok(true) }))).toBe('alive');
  });

  it('counts a pid file of a dead process as stale and lets a new worker take it once', () => {
    writeFileSync(pidPath(), `${JSON.stringify({ pid: 999_999, started_at: '2026-12-14T00:00:00Z' })}\n`);
    const dead = { alive: () => ok(false) };
    expect(unwrap(workerPidState(p, dead))).toBe('stale');
    expect(unwrap(acquireWorkerPid(p, dead))).toBe('acquired');
  });

  it('counts a pid file older than 60 s as stale even when its process is alive', () => {
    writeFileSync(pidPath(), `${JSON.stringify({ pid: process.pid, started_at: '2026-12-14T00:00:00Z' })}\n`);
    const old = new Date(Date.now() - 61_000);
    utimesSync(pidPath(), old, old);
    expect(unwrap(workerPidState(p))).toBe('stale');
    unwrap(touchWorkerPid(p));
    expect(unwrap(workerPidState(p))).toBe('alive');
  });

  it('reports busy and keeps the file when another live worker holds it', () => {
    writeFileSync(pidPath(), `${JSON.stringify({ pid: 4242, started_at: '2026-12-14T00:00:00Z' })}\n`);
    expect(unwrap(acquireWorkerPid(p, { alive: () => ok(true) }))).toBe('busy');
    expect(unwrap(workerPidState(p, { alive: () => ok(true) }))).toBe('alive');
  });

  it('follows the mtime for a file that does not parse', () => {
    writeFileSync(pidPath(), '');
    expect(unwrap(workerPidState(p))).toBe('alive');
    const old = new Date(Date.now() - 61_000);
    utimesSync(pidPath(), old, old);
    expect(unwrap(workerPidState(p))).toBe('stale');
  });

  it('writes nothing and gives UNTRUSTED_FILE when the pid file fails the guard', () => {
    writeFileSync(pidPath(), '');
    chmodSync(pidPath(), 0o644);
    const result = acquireWorkerPid(p);
    expect(result.ok ? 'ok' : result.error.code).toBe('UNTRUSTED_FILE');
    expect(workerPidState(p).ok).toBe(false);
  });
});
