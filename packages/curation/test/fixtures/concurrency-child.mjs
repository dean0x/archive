// A child process for the concurrency tests. It runs against the built libraries, as a real caller does.
//   create <root> 0 <at>            one createStore call at the clock time <at> (milliseconds), then print the result code
//   open <root> <rounds> [<until>]  rounds of a read-only open, then a write open with one commit;
//                                   with <until>, stop at that clock time (milliseconds), also when the test ends early
import { setTimeout as delay } from 'node:timers/promises';

const [mode, root, rounds = '0', at = '0'] = process.argv.slice(2);
const until = Number(at) > 0 ? Number(at) : Number.POSITIVE_INFINITY;
const archive = await import(new URL('../../../archive/dist/index.js', import.meta.url).href);
const db = await import(new URL('../../dist/shell/db.js', import.meta.url).href);
const store = await import(new URL('../../dist/shell/store.js', import.meta.url).href);

const checked = archive.checkActiveProject(root);
if (!checked.ok) process.exit(2);
const project = checked.value;
const deadline = { remainingMs: () => 2_000 };
const counts = {};
const tally = (label, result) => {
  const key = `${label}:${result.ok ? 'OK' : result.error.code}`;
  counts[key] = (counts[key] ?? 0) + 1;
};

if (mode === 'create') {
  // Every creator of one round starts at the same time, so that their checks overlap.
  while (Date.now() < Number(at)) await delay(1);
  const made = db.createStore(project, { deadline });
  tally('create', made);
  if (made.ok) db.closeStore(made.value);
} else if (mode === 'open') {
  for (let round = 0; round < Number(rounds) && Date.now() < until; round += 1) {
    const reader = db.openStoreReadOnly(project, { deadline });
    tally('read', reader);
    if (reader.ok) db.closeStore(reader.value);
    const writer = db.openStore(project, { deadline });
    tally('write', writer);
    if (!writer.ok) continue;
    tally('commit', store.setReviewState(writer.value, { generation: 1, nowMs: 1_000 + round, reviewDue: round % 2 === 0 }, deadline));
    db.closeStore(writer.value);
    if (round % 16 === 0) await delay(0);
  }
}
process.stdout.write(JSON.stringify(counts));
