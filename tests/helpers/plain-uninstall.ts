// The real plain `uninstall` of a project whose row stays on the machine list. No agent program starts.
import { chmodSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NAMES } from '@internal/contract';
import { isListed, readMachineFile } from '../../packages/archive/src/install/machine-file.js';
import { runUninstall } from '../../packages/cli/src/commands/uninstall.js';
import { registry } from '../../packages/cli/src/registry.js';
import type { ServedProject } from './agent-server.js';
import { unwrap } from './archive-project.js';

const bin = fileURLToPath(new URL('../../packages/cli/dist/bin.js', import.meta.url));

/**
 * A machine file that others can read is not written, so `uninstall` can not take the project off the list. The mode
 * is set back after it. Run `npm run build` first.
 */
export async function uninstallKeepingRow({ root, p, home }: ServedProject): Promise<void> {
  const file = join(home, NAMES.machineDir, NAMES.machineFile);
  chmodSync(file, 0o644);
  const done = await runUninstall(
    { cwd: root, node: process.execPath, entry: bin, registry, env: { HOME: home, PATH: '' } }, { purge: false },
  );
  chmodSync(file, 0o600);
  const machine = unwrap(readMachineFile(home));
  if (done.exitCode !== 0 || machine.state !== 'valid' || !isListed(machine.file, p)) {
    throw new Error('The project is not uninstalled with its row on the list');
  }
}
