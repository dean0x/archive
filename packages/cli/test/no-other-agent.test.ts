import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { HOOK_EVENTS, NAMES } from '@internal/contract';
import type { HookEvent } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { activeBin } from '../../../tests/helpers/active-bin.js';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { recordWorkersUrl, startedWorkers, workersEnded } from '../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { installFakeAgents } from '../../../tests/helpers/fake-agent.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { AGENT_TABLE } from '../../archive/src/agents/table.js';
import type { AgentRow } from '../../archive/src/agents/table.js';

// A person with no other agent on the machine, with a version that has more agents active.

const OTHERS: readonly AgentRow['key'][] = AGENT_TABLE.flatMap(row => row.active && row.key !== 'claude-code' ? [row.key] : []);
/**
 * A payload of Claude Code, whose session file is in the config folder of the home of the hook process: a hook with
 * another path does nothing. No file is made.
 */
const hookOf = (home: string, event: HookEvent): string => JSON.stringify({
  hook_event_name: event, session_id: SESSION, agent_id: event === 'SubagentStop' ? 'invented-agent' : null,
  transcript_path: transcriptPath(SESSION, join(home, NAMES.claudeDir)),
});

const made: string[] = [];
afterEach(async () => {
  await workersEnded();
  for (const folder of made.splice(0)) rmSync(folder, { recursive: true, force: true });
});
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
useFakeClaude();

const folder = (prefix: string): string => {
  const path = realpathSync(mkdtempSync(join(homedir(), prefix)));
  made.push(path);
  return path;
};

/** A built bin with these agents active, on a machine of its own: a home folder and a project. */
function machine(keys: readonly AgentRow['key'][], git: boolean, programs?: string) {
  const bin = activeBin(folder('bin-'), ...keys);
  const home = folder('home-');
  const root = emptyRoot(git);
  made.push(root);
  const path = programs === undefined ? process.env.PATH : `${programs}${delimiter}${process.env.PATH}`;
  const env = { ...process.env, PATH: path, HOME: home, [NAMES.claudeProjectDirEnv]: root };
  /** One run of the bin, with the time of its process. Its workers end before the call returns. */
  const run = async (args: readonly string[], input = '') => {
    const start = performance.now();
    const done = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', recordWorkersUrl(), bin, ...args],
      { input, cwd: root, env });
    const ms = performance.now() - start;
    if (done.kind === 'harness-error') throw done.error;
    await workersEnded();
    return { said: `${done.status} ${done.stdout}${done.stderr}`, ms };
  };
  return { bin, home, root, run };
}

/** What `init`, one hook, `doctor` and `uninstall` print and leave in the home folder. */
async function alone(keys: readonly AgentRow['key'][], git: boolean) {
  const { bin, home, root, run } = machine(keys, git);
  const before = snapshot(home);
  const steps: { readonly said: string; readonly home: unknown }[] = [];
  // The hook starts a worker, which scans for sessions of the active agents and finds none.
  const hook = hookOf(home, 'SessionStart');
  for (const [args, input] of [[['init'], ''], [['hook', 'SessionStart'], hook], [['doctor'], ''], [['uninstall'], '']] as const) {
    // The two runs differ in their folders, ids and times.
    const said = (await run(args, input)).said
      .replaceAll(root, 'ROOT').replaceAll(home, 'HOME').replaceAll(join(bin, '..', '..'), 'BIN')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, 'ID')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu, 'TIME');
    steps.push({ said, home: snapshot(home) });
  }
  return { before, steps };
}

it.each([true, false])('sees no new line and no new file outside the project (Git project: %j)', async git => {
  const released = await alone([], git);
  const more = await alone(OTHERS, git);

  expect(more.steps.map(step => step.home)).toEqual(more.steps.map(() => more.before));
  expect(more.steps[0]?.said).toBe('0 initialized\n');
  // `doctor` names each agent of the table in its report, with the word of its state. Its count of bytes holds
  // `agents.json`, a file in the project that records the yes for the active agents.
  // The lessons worker can advance the store revision before `doctor` reads it.
  const same = (said: string): string => said
    .replace(/"state": "(?:active|not-read)"/gu, '"state": "…"')
    .replace(/"bytes": \d+/gu, '"bytes": …')
    .replace(/("identity": \{[^}]*"revision": )\d+/gu, '$1…');
  expect(more.steps.map(step => same(step.said))).toEqual(released.steps.map(step => same(step.said)));
});

it('adds no time to a hook', async () => {
  const sides = [machine([], true), machine(OTHERS, true)];
  for (const side of sides) await side.run(['init']);
  // The best of some runs, one side after the other, so that a slow moment of the computer counts for both.
  const best = sides.map(() => Number.POSITIVE_INFINITY);
  for (let round = 0; round < 8; round += 1) {
    for (const [index, side] of sides.entries()) {
      const { said, ms } = await side.run(['hook', 'SessionStart'], hookOf(side.home, 'SessionStart'));
      expect(said.startsWith('0 ')).toBe(true);
      best[index] = Math.min(best[index]!, ms);
    }
  }

  // The margin is for the noise of one process start. It does not show the start of a program: the next test does.
  expect(best[1]! - best[0]!).toBeLessThan(50);
});

it('starts no program of an agent, in init and in each hook event', async () => {
  // The programs of the agents that are active here. Each records its call, also one from a worker.
  const fakes = installFakeAgents(
    ['codex', 'pi', 'kimi', 'qwen', 'gemini', 'opencode', 'goose', 'crush', 'cline', 'aider']);
  made.push(fakes.dir);
  const side = machine(OTHERS, true, fakes.dir);
  await side.run(['init']);
  expect(fakes.calls(), 'init').toEqual([]);

  const workers = startedWorkers().length;
  for (const event of HOOK_EVENTS) {
    const { said } = await side.run(['hook', event], hookOf(side.home, event));
    expect([said.startsWith('0 '), fakes.calls()], event).toEqual([true, []]);
  }
  // A hook that does nothing would start no program either. These hooks started workers.
  expect(startedWorkers().length).toBeGreaterThan(workers);
});
