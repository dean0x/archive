import { homedir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURATION_PACKAGE_NAME, NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { build } from 'esbuild';
import { PROJECT_ID } from '../../../../tests/helpers/archive-project.js';
import { transcriptPath } from '../../../../tests/helpers/claude-payload.js';
import { spawnWithStdin } from '../../../../tests/helpers/spawn.js';

export async function buildFixtureHook(): Promise<string> {
  const bin = join(homedir(), 'fixture-hook.mjs');
  const registry = fileURLToPath(new URL('./hook-registry.ts', import.meta.url));
  await build({
    entryPoints: [fileURLToPath(new URL('../../src/bin.ts', import.meta.url))],
    outfile: bin,
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'esm',
    conditions: ['types'],
    define: { __CLI_VERSION__: '"0.0.0"' },
    plugins: [{
      name: 'fixture-registry',
      setup(plugin) {
        plugin.onResolve({ filter: /^\.\/registry\.js$/ }, () => ({ path: registry }));
        // The fixture is one file run with SQLite off. The capture worker command is not part of what it tests, so the
        // import stays outside the file and nothing loads it.
        // The lifecycle and maintenance commands (init, uninstall, doctor, forget, redact, reindex), add, recall and the
        // MCP server are outside this fixture for the same reason: they reach the index, which loads SQLite. So are the
        // curation command and the curation worker: they load the curation package, and with it SQLite.
        plugin.onResolve({ filter: /^\.\/(?:capture-worker|commands\/(?:run|add|recall|mcp))\.js$/ }, ({ path }) => ({ path, external: true }));
        plugin.onResolve({ filter: /^@/ }, ({ path }) => path === CURATION_PACKAGE_NAME ? { path, external: true } : undefined);
      },
    }],
  });
  return bin;
}

export function runFixtureHook(bin: string, root: string, event: HookEvent, mode: 'compose' | 'throw' | 'hang' | 'stall', internal?: string) {
  return spawnWithStdin(process.execPath, ['--no-experimental-sqlite', bin, 'hook', event], {
    input: JSON.stringify({ hook_event_name: event, session_id: PROJECT_ID, agent_id: null, transcript_path: transcriptPath() }),
    env: { ...process.env, [NAMES.claudeProjectDirEnv]: root, [NAMES.internalEnv]: internal, QA_HOOK_MODE: mode },
  });
}
