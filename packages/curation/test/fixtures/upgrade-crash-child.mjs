import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';

const [, , bundle, root] = process.argv;
const { checkActiveProject, openStore } = await import(pathToFileURL(bundle).href);
const checked = checkActiveProject(root);
if (!checked.ok) process.exit(2);

const exec = DatabaseSync.prototype.exec;
DatabaseSync.prototype.exec = function (sql) {
  if (sql === 'BEGIN EXCLUSIVE') exec.call(this, 'PRAGMA cache_size = 1');
  exec.call(this, sql);
  if (sql === 'PRAGMA user_version = 2') process.kill(process.pid, 'SIGKILL');
};
const opened = openStore(checked.value, { deadline: { remainingMs: () => 1_000 } });
process.stderr.write(opened.ok ? 'The upgrade did not stop.' : opened.error.code);
process.exit(3);
