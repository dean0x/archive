// What an open database and an open file stop on this system, and how long it takes until they are free.
import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, openSync, closeSync, fstatSync, renameSync, rmSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { attempt, folder, helper, say, sleep, word } from './lib.mjs';

const same = (a, b) => a.dev === b.dev && a.ino === b.ino;
const stat = path => lstatSync(path, { bigint: true });
const base = folder(process.platform === 'win32' ? 'C:\\x2' : join(process.env.TMPDIR ?? '/tmp', 'x2'));
const project = join(base, 'top', 'repo');
const store = join(project, '.git', 'store');
mkdirSync(store, { recursive: true });
const lock = join(store, 'lock.db');
writeFileSync(lock, '');
say('node', process.version);

// 1. Another process holds the lock file. What can move?
const before = stat(lock);
const holder = helper('hold-database.mjs', [lock, 'exclusive', '60000']);
await holder.ready;
say('same file after another process opened it', same(before, stat(lock)));
const moves = { file: lock, store, git: join(project, '.git'), project, 'folder above the project': join(base, 'top') };
for (const [name, path] of Object.entries(moves)) {
  const result = attempt(() => renameSync(path, `${path}-2`));
  if (result.ok) renameSync(`${path}-2`, path);
  say(`held by another process: move ${name}`, word(result));
}
say('held by another process: replace the file', word(attempt(() => { writeFileSync(join(store, 'n'), ''); renameSync(join(store, 'n'), lock); })));
say('held by another process: delete the file', word(attempt(() => unlinkSync(lock))));
say('held by another process: file is there', existsSync(lock));

// 2. The lock itself.
const mine = new DatabaseSync(lock);
mine.exec('PRAGMA busy_timeout=300');
say('second holder', attempt(() => mine.exec('BEGIN EXCLUSIVE')));
mine.exec('PRAGMA busy_timeout=10000');
const stopped = performance.now();
holder.child.kill('SIGKILL');
say('lock after a hard stop of the holder', attempt(() => mine.exec('BEGIN EXCLUSIVE')));
say('time from the stop to the lock', Math.round(performance.now() - stopped));

// 3. This process holds it.
for (const [name, path] of Object.entries(moves)) {
  const result = attempt(() => renameSync(path, `${path}-2`));
  if (result.ok) renameSync(`${path}-2`, path);
  say(`held by this process: move ${name}`, word(result));
}
const fd = openSync(lock, 'r');
say('a handle of Node names the same file', same(fstatSync(fd, { bigint: true }), stat(lock)));
closeSync(fd);
mine.exec('ROLLBACK');
mine.close();
say('after close: move the store', attempt(() => { renameSync(store, `${store}-2`); renameSync(`${store}-2`, store); }));

// 4. Two locks are open and the folder must move: a second process waits for the lock in that time.
const waiter = helper('wait-lock.mjs', [lock, '3000']);
const first = new DatabaseSync(lock);
first.exec('BEGIN EXCLUSIVE');
await waiter.ready;
await sleep(300);
first.exec('ROLLBACK');
first.close();
say('move with a waiting process: first try', word(attempt(() => renameSync(store, `${store}-3`))));
await waiter.exited;
if (existsSync(store)) say('move after the waiting process ended', word(attempt(() => renameSync(store, `${store}-3`))));
renameSync(`${store}-3`, store);

// 5. A junction on the way to the database.
if (process.platform === 'win32') {
  const one = folder(join(base, 'one'));
  const two = folder(join(base, 'two'));
  for (const dir of [one, two]) writeFileSync(join(dir, 'lock.db'), '');
  const link = join(base, 'link');
  symlinkSync(one, link, 'junction');
  const db = new DatabaseSync(join(link, 'lock.db'));
  db.exec('BEGIN EXCLUSIVE');
  say('junction on the way: remove it with the database open', word(attempt(() => rmdirSync(link))));
  if (!existsSync(link)) symlinkSync(two, link, 'junction');
  say('junction on the way: the path names the opened file', same(stat(join(one, 'lock.db')), stat(join(link, 'lock.db'))));
  db.exec('ROLLBACK');
  db.close();
}

// 6. Replace and delete of a file that another program has open.
const held = async (name, start) => {
  const dir = folder(join(base, 'held'));
  const file = join(dir, 'f');
  writeFileSync(file, 'old');
  const process1 = await start(file);
  writeFileSync(join(dir, 'n'), 'new');
  say(`open in ${name}: replace`, word(attempt(() => renameSync(join(dir, 'n'), file))));
  say(`open in ${name}: delete`, word(attempt(() => unlinkSync(file))));
  say(`open in ${name}: name is gone`, !existsSync(file));
  say(`open in ${name}: new file with this name`, word(attempt(() => writeFileSync(file, 'again', { flag: 'wx' }))));
  say(`open in ${name}: move the folder`, word(attempt(() => { renameSync(dir, `${dir}-2`); renameSync(`${dir}-2`, dir); })));
  process1.kill('SIGKILL');
  const from = performance.now();
  let tries = 0;
  let last;
  for (; tries < 200; tries += 1) {
    last = attempt(() => rmSync(dir, { recursive: true }));
    if (last.ok) break;
    await sleep(5);
  }
  say(`open in ${name}: free after the stop`, { ms: Math.round(performance.now() - from), tries: tries + 1, end: word(last) });
};
await held('Node', async file => { const h = helper('hold-file.mjs', [file, '60000']); await h.ready; return h.child; });
await held('SQLite', async file => {
  rmSync(file);
  const db = new DatabaseSync(file);
  db.exec('CREATE TABLE t(a)');
  db.close();
  const h = helper('hold-database.mjs', [file, 'read', '60000']);
  await h.ready;
  return h.child;
});
if (process.platform === 'win32') {
  for (const share of ['None', 'Read', 'ReadWrite', 'Read, Delete']) {
    await held(`a program that shares ${share}`, async file => {
      const child = spawn('pwsh', ['-NoProfile', '-File', join(import.meta.dirname, 'hold.ps1'), file, share, '60000'], { stdio: ['ignore', 'pipe', 'inherit'], windowsHide: true });
      await new Promise(done => { child.stdout.on('data', text => { if (String(text).includes('ready')) done(); }); child.on('exit', done); });
      return child;
    });
  }
}

// 7. Names that differ only in letter case, and short names.
const names = folder(join(base, 'Names'));
say('other letter case is the same folder', attempt(() => same(stat(names), stat(join(base, 'NAMES')))));
