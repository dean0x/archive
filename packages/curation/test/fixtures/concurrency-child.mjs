// A child process for the concurrency tests. It loads the bundle that the test builds (CONCURRENCY_BUNDLE): one copy
// of the archive and the store code, as a real caller of the library has.
//   create <root> 0 <at>            one createStore call at the clock time <at> (milliseconds), then print the result code
//   open <root> <rounds> [<until>]  rounds of a read-only open, then a write open with one commit;
//                                   with <until>, stop at that clock time (milliseconds), also when the test ends early
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const [mode, root, rounds = '0', at = '0'] = process.argv.slice(2);
const until = Number(at) > 0 ? Number(at) : Number.POSITIVE_INFINITY;
const bundle = process.env.CONCURRENCY_BUNDLE;
if (bundle === undefined) process.exit(3);
const lib = await import(pathToFileURL(bundle).href);

const checked = lib.checkActiveProject(root);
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
  const made = lib.createStore(project, { deadline });
  tally('create', made);
  if (made.ok) lib.closeStore(made.value);
} else if (mode === 'open') {
  for (let round = 0; round < Number(rounds) && Date.now() < until; round += 1) {
    const reader = lib.openStoreReadOnly(project, { deadline });
    tally('read', reader);
    if (reader.ok) lib.closeStore(reader.value);
    const writer = lib.openStore(project, { deadline });
    tally('write', writer);
    if (!writer.ok) continue;
    tally('commit', lib.setReviewState(writer.value, { generation: 1, nowMs: 1_000 + round, reviewDue: round % 2 === 0 }, deadline));
    lib.closeStore(writer.value);
    if (round % 16 === 0) await delay(0);
  }
}
process.stdout.write(JSON.stringify(counts));
