// Runs as an account with no administrator right: what it can do with a store of another account.
import { appendFileSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

const [, , base, out] = process.argv;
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
appendFileSync(out, 'end\n');
