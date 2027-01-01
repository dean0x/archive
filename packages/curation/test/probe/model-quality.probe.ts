import { realpathSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { CHILD_KILL_GRACE_MS, CHILD_TIMEOUT_MS } from '../../src/shell/spawn.js';
import { runModelPart } from './model-harness.js';
import { probeSetup } from './model-setup.js';

const part = process.env.CURATION_PROBE_PART;
const calls = part === 'gpt-check' ? 1 : part === 'old-haiku' ? 12 : 17;
const overheadMs = 10_000 + calls * CHILD_KILL_GRACE_MS;
const partTimeoutMs = overheadMs + calls * (CHILD_TIMEOUT_MS + 2 * CHILD_KILL_GRACE_MS);

// An exact part switch and the separate probe config are both necessary.
it.runIf(part !== undefined)('run one part of the model quality probe', async () => {
  const scratch = process.env.CURATION_PROBE_DIR;
  expect(scratch).toBeDefined();
  expect(realpathSync(scratch ?? '')).toBe(realpathSync(tmpdir()));
  const { homedir: home } = userInfo();
  const programDir = join(home, '.local', 'bin');
  const result = await runModelPart(process.env, { setup: probeSetup({ programDir, home, path: `${programDir}:/usr/bin:/bin` }) });
  if (!result.ok) throw new Error(result.error.code);
  console.info(`${part}: ${result.value.status}; ${result.value.calls} calls; report ${join(scratch ?? '', 'report.jsonl')}`);
}, partTimeoutMs);
