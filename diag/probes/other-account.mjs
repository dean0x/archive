// Runs as an account with no administrator right: what it can do with a store of another account.
import { appendFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';

const [, , base, out, user] = process.argv;
const say = (name, value) => appendFileSync(out, `CASE other account, ${name}: ${value}\n`);
const word = fn => { try { const value = fn(); return value === undefined ? 'done' : `done ${value}`; } catch (cause) { return cause.code ?? cause.message; } };
const store = join(base, '.git', 'store');
say('project folder list', word(() => readdirSync(base).length));
say('project file read', word(() => readFileSync(join(base, 'plain.txt'), 'utf8').length));
say('project file write', word(() => writeFileSync(join(base, 'new.txt'), '1')));
say('store list', word(() => readdirSync(store).length));
say('store stat', word(() => { statSync(store); }));
say('store file read', word(() => readFileSync(join(store, 'events', 'f.txt')).length));
say('store file write', word(() => writeFileSync(join(store, 'events', 'f.txt'), '2')));
say('store new file', word(() => writeFileSync(join(store, 'n.txt'), '2')));
say('store move', word(() => renameSync(store, `${store}-2`)));
say('store delete', word(() => rmSync(store, { recursive: true })));
say('folder above move', word(() => renameSync(join(base, '.git'), join(base, '.git2'))));
say('folder above back', word(() => renameSync(join(base, '.git2'), join(base, '.git'))));
say('new folder beside the store', word(() => mkdirSync(join(base, '.git', 'beside'))));
// A folder of this account, with the list that the store has, for the user of the store. Can its owner change the list?
const icacls = (...args) => { try { execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), args, { stdio: 'pipe' }); return 'done'; } catch (cause) { return `refused ${cause.status}`; } };
for (const [name, third] of [['two entries', []], ['three entries', ['*S-1-3-4:(OI)(CI)(RC)']]]) {
  const mine = join(dirname(out), name.replace(' ', '-'));
  mkdirSync(mine);
  writeFileSync(join(mine, 'f.txt'), '1');
  say(`own folder with ${name}, set`, icacls(mine, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', `*${user}:(OI)(CI)F`, ...third, '/q'));
  say(`own folder with ${name}, read`, word(() => readFileSync(join(mine, 'f.txt')).length));
  say(`own folder with ${name}, change the list`, icacls(mine, '/grant', '*S-1-5-32-545:(OI)(CI)F', '/q'));
  say(`own folder with ${name}, read after that`, word(() => readFileSync(join(mine, 'f.txt')).length));
}
appendFileSync(out, 'end\n');
