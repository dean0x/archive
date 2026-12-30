// A child process that holds the writer lock of one store, as a worker of another session does.
//   argv[2]  the store file
// It prints one line when it holds the lock, and lets go when its input ends or after the limit.
import { DatabaseSync } from 'node:sqlite';

const LIMIT_MS = 20_000;
const db = new DatabaseSync(process.argv[2]);
db.exec('BEGIN IMMEDIATE');
const end = () => {
  db.close();
  process.exit(0);
};
process.stdin.on('end', end).resume();
setTimeout(end, LIMIT_MS);
process.stdout.write('held\n');
