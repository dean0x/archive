// The access list that a store gets from the folder above it, as in the test home.
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { icacls, list, say, userId } from './lib.mjs';

const { isPrivateAccess, readAccess, checkAccess } = await import('../../packages/archive/dist/access.js');
const id = userId();
const home = mkdtempSync(join(tmpdir(), 'inherit-home-'));
say('inherit: set', icacls(home, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', `*${id}:(OI)(CI)F`, '*S-1-3-4:(OI)(CI)(RC)', '/q').code);
const root = realpathSync.native(mkdtempSync(join(home, 'project-')));
const folders = { home, root, 'mode 0700': join(root, 'a'), 'no mode': join(root, 'b'), 'mode 0755': join(root, 'c') };
mkdirSync(folders['mode 0700'], { mode: 0o700 });
mkdirSync(folders['no mode']);
mkdirSync(folders['mode 0755'], { mode: 0o755 });
for (const [name, folder] of Object.entries(folders)) {
  say(`inherit: ${name}`, list(folder));
  try {
    const text = readAccess(folder);
    say(`inherit: ${name}: check`, { private: isPrivateAccess(text, id), check: checkAccess(folder) });
  } catch (cause) { say(`inherit: ${name}: check`, `${cause.code} ${cause.message}`.slice(0, 200)); }
}
writeFileSync(join(folders['mode 0700'], 'file'), 'x', { mode: 0o600 });
say('inherit: file with mode 0600', list(join(folders['mode 0700'], 'file')));
