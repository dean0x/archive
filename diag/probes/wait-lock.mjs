// Waits for the lock of a database, holds it for a short time, and ends. node wait-lock.mjs <file> <ms>
import { DatabaseSync } from 'node:sqlite';
const db = new DatabaseSync(process.argv[2]);
console.log('ready');
setTimeout(() => {
  try {
    db.exec(`PRAGMA busy_timeout=${Number(process.argv[3])}; BEGIN EXCLUSIVE; ROLLBACK`);
  } catch { /* the end is what counts */ }
  db.close();
}, 100);
