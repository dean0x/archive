import type { ChildProcess, SpawnOptions } from 'node:child_process';
import { NAMES, err, ok } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { createLauncher } from '../src/shell/launch.js';
import type { SpawnFunction } from '../src/shell/launch.js';

const ENTRY = '/opt/archive/dist/bin.js';
const REQUEST = {
  cwd: '/var/empty',
  env: { PATH: '/usr/bin', [NAMES.internalEnv]: '1', [NAMES.claudeProjectDirEnv]: '/work/project', [NAMES.projectRootEnv]: '/work/project' },
} as const;

interface Call {
  readonly command: string;
  readonly args: readonly string[];
  readonly options: SpawnOptions;
  readonly errorHandlers: Array<() => void>;
  unrefs: number;
}

function recorder(over: { readonly throws?: boolean } = {}): { readonly calls: Call[]; readonly spawn: SpawnFunction } {
  const calls: Call[] = [];
  const spawn: SpawnFunction = (command, args, options) => {
    if (over.throws === true) throw new Error('spawn failed');
    const call: Call = { command, args, options, errorHandlers: [], unrefs: 0 };
    calls.push(call);
    return {
      on: (event: string, handler: () => void) => { if (event === 'error') call.errorHandlers.push(handler); },
      unref: () => { call.unrefs += 1; },
    } as unknown as ChildProcess;
  };
  return { calls, spawn };
}

describe('the launcher of the detached curation worker', () => {
  // TP-157
  it('starts the bin with the internal command only: no shell, detached, ignored stdio, then unref', () => {
    const { calls, spawn } = recorder();

    const started = createLauncher({ entry: ENTRY, execPath: '/usr/bin/node', spawn })(REQUEST);

    expect(started).toEqual(ok(undefined));
    expect(calls).toHaveLength(1);
    const [call] = calls;
    expect(call?.command).toBe('/usr/bin/node');
    expect(call?.args).toEqual(['--disable-warning=ExperimentalWarning', ENTRY, NAMES.curationWorkerCommand]);
    expect(call?.options).toMatchObject({ shell: false, detached: true, stdio: 'ignore' });
    expect(call?.unrefs).toBe(1);
  });

  it('gives the worker the folder and the environment of the request and nothing else', () => {
    const { calls, spawn } = recorder();

    createLauncher({ entry: ENTRY, spawn })(REQUEST);

    expect(calls[0]?.options.cwd).toBe(REQUEST.cwd);
    expect(calls[0]?.options.env).toEqual(REQUEST.env);
  });

  it('starts and restarts the managed entry without dropping an empty consent path', () => {
    const { calls, spawn } = recorder();
    const entry = '/managed/archive.mjs';
    const launch = createLauncher({ entry, spawn });
    const request = { ...REQUEST, env: { ...REQUEST.env, [NAMES.consentFileEnv]: '' } };
    launch(request);
    launch(request);
    expect(calls.map(call => [call.args, call.options.env])).toEqual(
      Array(2).fill([['--disable-warning=ExperimentalWarning', entry, NAMES.curationWorkerCommand], request.env]),
    );
  });

  it('uses the node binary of the hook process by default', () => {
    const { calls, spawn } = recorder();

    createLauncher({ entry: ENTRY, spawn })(REQUEST);

    expect(calls[0]?.command).toBe(process.execPath);
  });

  it('holds an error handler, so a start that fails later raises nothing in the hook parent', () => {
    const { calls, spawn } = recorder();

    createLauncher({ entry: ENTRY, spawn })(REQUEST);

    expect(calls[0]?.errorHandlers).toHaveLength(1);
    expect(() => calls[0]?.errorHandlers[0]?.()).not.toThrow();
  });

  it('refuses an entry that is missing, relative, not normalized or has a control character, and starts nothing', () => {
    for (const entry of [undefined, '', 'bin.js', './bin.js', '/opt/archive/../archive/bin.js', '/opt//archive/bin.js', '/opt/archive/bin.js\n', '/opt/a\u0000/bin.js']) {
      const { calls, spawn } = recorder();

      expect(createLauncher({ entry, spawn })(REQUEST), String(entry)).toEqual(err('BAD_INPUT'));
      expect(calls).toEqual([]);
    }
  });

  it('returns IO_ERROR when the start throws', () => {
    const { spawn } = recorder({ throws: true });

    expect(createLauncher({ entry: ENTRY, spawn })(REQUEST)).toEqual(err('IO_ERROR'));
  });
});
