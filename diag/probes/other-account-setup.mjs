// Makes one project folder with a store, in a place where other accounts have rights.
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { folder, icacls, list, say, userId } from './lib.mjs';

const base = process.argv[2];
folder(join(base, '.git'));
writeFileSync(join(base, 'plain.txt'), 'made-up');
const temp = join(base, '.git', '.tmp-1');
mkdirSync(temp);
icacls(temp, '/inheritance:r', '/grant:r', '*S-1-5-18:(OI)(CI)F', `*${userId()}:(OI)(CI)F`, '*S-1-3-4:(OI)(CI)(RC)', '/q');
mkdirSync(join(temp, 'events'));
writeFileSync(join(temp, 'events', 'f.txt'), 'made-up');
renameSync(temp, join(base, '.git', 'store'));
say('project list for the other account', list(base));
say('store list for the other account', list(join(base, '.git', 'store')));
