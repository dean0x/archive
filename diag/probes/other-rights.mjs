// Runs as an account with no administrator right: which folders above a store it can move, for each set of rights.
import { execFileSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, renameSync, rmdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

const [, , base, out] = process.argv;
const word = fn => { try { fn(); return 'done'; } catch (cause) { return cause.code ?? cause.status ?? cause.message; } };
const move = path => word(() => { renameSync(path, `${path}-2`); renameSync(`${path}-2`, path); });
const tool = (name, ...args) => word(() => execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name), args, { stdio: 'pipe' }));
for (const name of readdirSync(base)) {
  const top = join(base, name);
  const git = join(top, 'repo', '.git');
  const store = join(git, 'store');
  const lock = join(store, 'lock.db');
  const result = {
    'read the file': word(() => readFileSync(lock)), 'move the file': move(lock), 'delete the file': word(() => unlinkSync(lock)), 'move the store': move(store),
    'move .git': move(git), 'move the project': move(join(top, 'repo')), 'move the folder above': move(top),
    'new folder beside the store': word(() => { mkdirSync(join(git, 'beside')); rmdirSync(join(git, 'beside')); }),
    'change the list of .git': tool('icacls.exe', git, '/grant', '*S-1-5-32-545:(M)', '/q'), 'take .git': tool('takeown.exe', '/f', git),
  };
  result['change the list after that'] = tool('icacls.exe', git, '/grant', '*S-1-5-32-545:(M)', '/q');
  result['move .git after that'] = move(git);
  appendFileSync(out, `CASE rights, ${name}: ${JSON.stringify(result)}\n`);
}
appendFileSync(out, 'all\n');
