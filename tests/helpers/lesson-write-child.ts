import { existsSync, realpathSync, writeSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const root = realpathSync(process.cwd());
const [, , file, hold] = process.argv;
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-') || file === undefined) {
  process.exit(2);
}
const path = realpathSync(join(root, file));
if (!path.startsWith(`${root}/`) || basename(path) !== 'curation.db') process.exit(2);

const db = new DatabaseSync(path);
db.exec(hold === undefined ? 'PRAGMA cache_size = 1' : 'PRAGMA cache_spill = OFF');
db.exec(`BEGIN IMMEDIATE;
  UPDATE items SET body = 'Lesson from the incomplete write';
  WITH RECURSIVE rows(n) AS (VALUES (1) UNION ALL SELECT n + 1 FROM rows WHERE n < 64)
  INSERT INTO config SELECT 'fixture-' || n, hex(zeroblob(512)) FROM rows;`);
if (!existsSync(`${path}-journal`)) process.exit(3);
if (hold === undefined) process.kill(process.pid, 'SIGKILL');
else {
  writeSync(1, 'ready\n');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  for (let attempt = 0; attempt < 1_000; attempt += 1) {
    if (existsSync(join(root, hold))) {
      db.exec('COMMIT');
      db.close();
      process.exit(0);
    }
    Atomics.wait(wait, 0, 0, 10);
  }
  process.exitCode = 4;
}
