// Makes one project for each set of rights, and prints what the check of the folders says about it.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { folder, icacls, say, userId } from './lib.mjs';

const access = await import('../../packages/archive/dist/access.js');
const base = folder(process.argv[2]);
const USERS = '*S-1-5-32-545';
icacls(base, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', '*S-1-5-32-544:(OI)(CI)F', `*${userId()}:(OI)(CI)F`, `${USERS}:(OI)(CI)(RX)`, '/q');
const cases = {
  'read only': {},
  'delete on the git folder': { '.git': '(DE)' },
  'delete on the project': { repo: '(DE)' },
  'delete child on the project': { repo: '(DC)' },
  'delete child and add folder on the project': { repo: '(DC,AD)' },
  'delete on the git folder, add folder on the project': { '.git': '(DE)', repo: '(AD)' },
  'add folder on the git folder': { '.git': '(AD)' },
  'add folder on the project': { repo: '(AD)' },
  'change the list of the git folder': { '.git': '(WDAC)' },
  'take the git folder': { '.git': '(WO)' },
  'change all': { top: '(OI)(CI)M' },
  'open-in-node': { top: '(OI)(CI)M' },
  'open-in-sqlite': { top: '(OI)(CI)M' },
};
for (const [name, rights] of Object.entries(cases)) {
  const top = join(base, name);
  const places = { top, repo: join(top, 'repo'), '.git': join(top, 'repo', '.git') };
  mkdirSync(places['.git'], { recursive: true });
  for (const [place, right] of Object.entries(rights)) icacls(places[place], '/grant', `${USERS}:${right}`, '/q');
  const store = join(places['.git'], 'store');
  mkdirSync(store);
  const set = access.setAccess(store);
  writeFileSync(join(store, 'lock.db'), '');
  const open = access.openFolder(store);
  say(`rights, ${name}: the check says`, { store: set.ok, open: open === undefined ? 'none' : Object.entries(places).find(([, path]) => path === open)?.[0] ?? open });
}
