import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { activeBin } from '../../../tests/helpers/active-bin.js';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { recordWorkersUrl, workersEnded } from '../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';
import { spawnWithStdin } from '../../../tests/helpers/spawn.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';

// A person with no other agent on the machine, with a version that has more agents active.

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

/** What `init`, one hook, `doctor` and `uninstall` print and leave in the home folder, on a machine of its own. */
async function alone(keys: Parameters<typeof activeBin> extends [string, ...infer Rest] ? Rest : never, git: boolean) {
  const bin = activeBin(folder('bin-'), ...keys);
  const home = folder('home-');
  const root = emptyRoot(git);
  made.push(root);
  const env = { ...process.env, HOME: home, [NAMES.claudeProjectDirEnv]: root };
  const before = snapshot(home);
  const steps: { readonly said: string; readonly home: unknown }[] = [];
  const run = async (args: readonly string[], input = ''): Promise<void> => {
    const done = spawnWithStdin(process.execPath, ['--disable-warning=ExperimentalWarning', '--import', recordWorkersUrl(), bin, ...args],
      { input, cwd: root, env });
    if (done.kind === 'harness-error') throw done.error;
    await workersEnded();
    // The two runs differ in their folders, ids and times.
    const said = `${done.status} ${done.stdout}${done.stderr}`
      .replaceAll(root, 'ROOT').replaceAll(home, 'HOME').replaceAll(join(bin, '..', '..'), 'BIN')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gu, 'ID')
      .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z/gu, 'TIME');
    steps.push({ said, home: snapshot(home) });
  };
  await run(['init']);
  await run(['hook', 'SessionStart'], JSON.stringify({
    hook_event_name: 'SessionStart', session_id: SESSION, agent_id: null, transcript_path: transcriptPath(SESSION),
  }));
  await run(['doctor']);
  await run(['uninstall']);
  return { before, steps };
}

it.each([true, false])('sees no new line and no new file outside the project (Git project: %j)', async git => {
  const released = await alone([], git);
  const more = await alone(['codex', 'pi', 'kimi-code', 'qwen-code', 'gemini-cli'], git);

  expect(more.steps.map(step => step.home)).toEqual(more.steps.map(() => more.before));
  expect(more.steps[0]?.said).toBe('0 initialized\n');
  // `doctor` names each agent of the table in its report, with the word of its state. Its count of bytes holds
  // `agents.json`, a file in the project that records the yes for the active agents.
  const same = (said: string): string => said
    .replace(/"state": "(?:active|not-read)"/gu, '"state": "…"').replace(/"bytes": \d+/gu, '"bytes": …');
  expect(more.steps.map(step => same(step.said))).toEqual(released.steps.map(step => same(step.said)));
});
