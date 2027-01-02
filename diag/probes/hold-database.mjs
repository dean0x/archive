// Opens a database, takes the lock, says ready, and waits. node hold-database.mjs <file> <exclusive|read|open> <ms>
import { DatabaseSync } from 'node:sqlite';
const [, , file, kind, ms] = process.argv;
const db = new DatabaseSync(file, { readOnly: kind === 'read' });
if (kind === 'exclusive') db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE');
if (kind === 'read') db.prepare('SELECT count(*) FROM sqlite_schema').get();
console.log('ready');
setTimeout(() => { db.close(); }, Number(ms));
