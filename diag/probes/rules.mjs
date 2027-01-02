// File rules: the lists of folders, their cost, and what an open file keeps in place.
import { closeSync, existsSync, fstatSync, lstatSync, mkdirSync, openSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { attempt, clean, folder, icacls, list, run, say, times, word } from './lib.mjs';

const access = await import('../../packages/archive/dist/access.js');
const me = access.currentUser();
say('node', process.version);
say('user', { first: me.first });

// 1. The owner and the list of each folder above a store, in one call.
const inHome = folder(join(homedir(), 'x3', 'repo', '.git'));
const onC = folder('C:\\x3\\repo\\.git');
const onD = folder('D:\\x3\\repo\\.git');
for (const [name, git] of Object.entries({ home: inHome, C: onC, D: onD })) {
  const store = join(git, 'store');
  const above = access.foldersAbove(store);
  const start = performance.now();
  const lists = attempt(() => access.readFullAccess(above));
  say(`above, ${name}: ms`, Math.round(performance.now() - start));
  if (!lists.ok) { say(`above, ${name}`, lists); continue; }
  above.forEach((path, index) => say(`above, ${name}: ${path.replace(/runneradmin/giu, '<user>')}`, { list: clean(lists.value[index]), change: access.othersCanChange(lists.value[index], access.placeOf(path, index), me) }));
}
say('above: time of the call', times(5, () => access.readFullAccess(access.foldersAbove(join(onC, 'store')))));
say('above: list only, one folder', times(5, () => access.readAccess(onC)));
say('cacls', (() => { const done = run(join(process.env.SystemRoot, 'System32', 'cacls.exe'), [onC, '/S']); return { code: done.code, text: clean(done.text), ms: Math.round(done.ms) }; })());

// 2. Two commands that close a folder for other accounts. The folders in it follow.
say('close: first', icacls('C:\\x3', '/inheritance:d', '/q').code);
say('close: second', icacls('C:\\x3', '/remove:g', '*S-1-5-11', '/q').code);
say('close: open folder after that', access.openFolder(join(onC, 'store'), me) ?? 'none');

// 3. The exact list, and a tree with names that have another list.
const store = join(inHome, 'store');
mkdirSync(store);
say('store: before', { list: list(store), exact: access.isStoreAccess(access.readAccess(store), me) });
say('store: set', access.setAccess(store));
say('store: after', { list: list(store), exact: access.isStoreAccess(access.readAccess(store), me) });
mkdirSync(join(store, 'a', 'b'), { recursive: true });
writeFileSync(join(store, 'a', 'b', 'f'), '1');
say('tree: all from the store', access.wrongInside(store, me));
writeFileSync(join(store, 'a', 'g'), '1');
icacls(join(store, 'a', 'g'), '/grant', '*S-1-5-32-545:(R)', '/q');
say('tree: one file with an entry of its own', access.wrongInside(store, me));
writeFileSync(join(inHome, 'moved'), '1');
renameSync(join(inHome, 'moved'), join(store, 'moved'));
say('tree: and a file that moved in', { names: access.wrongInside(store, me), list: list(join(store, 'moved')) });
icacls(join(store, 'a', 'b'), '/inheritance:d', '/q');
say('tree: and a closed folder', access.wrongInside(store, me));
for (const count of [2_000, 8_000]) {
  const many = folder(join(store, 'many'));
  for (let n = 0; n < count; n += 1) writeFileSync(join(many, `${n}.jsonl`), '');
  const start = performance.now();
  const wrong = access.wrongInside(store, me).length;
  say(`tree: time with ${count} files`, { ms: Math.round(performance.now() - start), wrong });
}

// 4. A file with a list of its own, and the new file that would take its place.
for (const [name, where] of Object.entries({ 'usual folder': folder(join(homedir(), 'x4')), 'temp folder': folder(join(realpathSync.native(tmpdir()), 'x4')) })) {
  const file = join(where, 'settings.json');
  writeFileSync(file, '{}');
  const fresh = join(where, 'new');
  writeFileSync(fresh, '');
  const compare = () => ({ old: clean(access.readAccess(file)), keeps: access.newFileKeepsAccess(file) });
  say(`settings, ${name}: no list of its own`, compare());
  icacls(file, '/inheritance:r', '/remove:g', '*S-1-5-32-544', '/q');
  say(`settings, ${name}: smaller list of its own`, compare());
  say(`settings, ${name}: time of the check`, times(5, () => access.newFileKeepsAccess(file)));
  renameSync(fresh, file);
  say(`settings, ${name}: after a replace`, clean(access.readAccess(file)));
}

// 4b. A change of the list changes a time that lstat gives, and how long the cheap check takes.
const before = lstatSync(store, { bigint: true }).ctimeNs;
icacls(store, '/grant', '*S-1-5-32-545:(OI)(CI)(R)', '/q');
say('list changed: the time changed too', lstatSync(store, { bigint: true }).ctimeNs !== before);
say('list changed: the check', access.checkAccess(store));
for (const [at, path] of access.foldersAbove(store).entries()) {
  const text = attempt(() => access.readAccess(path));
  say(`above: list only: ${path.replace(/runneradmin/giu, '<user>')}`, { list: clean(JSON.stringify(text)), change: text.ok ? access.othersCanChange(`O:SY${text.value}`, access.placeOf(path, at), access.currentUser()) : 'no list' });
}
say('above: lists only, all folders', times(3, () => access.foldersAbove(store).map(path => access.readAccess(path))));

// 4c. Where Git says that it is, and its Bash.
const core = run('git', ['--exec-path']).text.trim();
say('Git: its folder', { core, bash: ['..', '../..', '../../..'].map(up => join(core, up, 'bin', 'bash.exe')).filter(path => existsSync(path)) });

// 5. Only Node has the file open. What can move, and what does each order of the checks accept?
const base = folder(join(homedir(), 'x5'));
const make = name => { const git = folder(join(base, name, 'repo', '.git')); mkdirSync(join(git, 'store')); writeFileSync(join(git, 'store', 'lock.db'), ''); return git; };
const one = make('one');
const two = make('two');
const path = join(one, 'store', 'lock.db');
for (const mode of ['r', 'r+']) {
  const fd = openSync(path, mode);
  for (const [name, from] of Object.entries({ file: path, store: join(one, 'store'), '.git': one, project: join(base, 'one', 'repo'), 'folder above': join(base, 'one') })) {
    const moved = attempt(() => renameSync(from, `${from}-2`));
    if (moved.ok) renameSync(`${from}-2`, from);
    say(`open in Node (${mode}): move ${name}`, word(moved));
  }
  const gone = attempt(() => unlinkSync(path));
  say(`open in Node (${mode}): delete the file`, word(gone));
  closeSync(fd);
  if (!existsSync(path)) writeFileSync(path, '');
}
const away = join(base, 'away');
const stat = name => lstatSync(name, { bigint: true });
const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const link = () => { renameSync(one, away); symlinkSync(away, one, 'junction'); };
const other = () => { rmdirSync(one); renameSync(two, one); };
const back = () => { renameSync(one, two); symlinkSync(away, one, 'junction'); };
const clear = () => { if (lstatSync(one).isSymbolicLink()) rmdirSync(one); else renameSync(one, two); renameSync(away, one); };
function order(name, before, between, after) {
  let fd;
  try {
    before();
    fd = openSync(path, 'r+');
    const steps = [() => same(fstatSync(fd, { bigint: true }), stat(path)), () => realpathSync.native(path) === path];
    const first = steps[0]();
    between();
    const second = steps[1]();
    after();
    const third = steps[0]();
    say(`order: ${name}`, { number: first, 'real path': second, 'number again': third });
  } catch (cause) { say(`order: ${name}`, cause.code ?? cause.message); } finally {
    if (fd !== undefined) closeSync(fd);
    try { clear(); } catch { /* It was never changed. */ }
  }
}
const none = () => {};
order('a junction all the time', link, none, none);
order('a junction only at the open', link, other, none);
order('a junction at the open and at both numbers', link, other, back);
