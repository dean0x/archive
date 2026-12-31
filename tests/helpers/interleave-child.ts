import { existsSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import * as sqlite from 'node:sqlite';
import { holdAt } from './barrier.ts';

// Usage:
//   interleave-child.ts write <point> <barrier folder> <batch file>
//     A capture holds at the named write step or pause point until the test releases it. It prints its result.
//   interleave-child.ts repair <point> <barrier folder>
//     A repair at the start waits at the named point until the test releases it. It prints its result.
//   interleave-child.ts forget <point> <barrier folder> <session id>
//     A forget holds at the named step, inside the main lock for the steps after the sample. It prints its result.
//   interleave-child.ts search <barrier folder> <result file> <query>
//     A search holds after its first page of rows, with the read transaction open on the generation that it opened.
//   interleave-child.ts reindex <result file> [<barrier folder> <reached point> <released point>]
//     A reindex records the busy timeout of each exclusive lock wait. With a barrier it marks the main lock wait of
//     its sample as reached, just before the wait, and records whether the released point was released at its end.
const root = realpathSync(process.cwd());
const [, , action, ...args] = process.argv;
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-')) process.exit(2);

const project: typeof import('../../packages/archive/src/project.js') = await import(
  new URL('../../packages/archive/dist/project.js', import.meta.url).href
);
const p = project.checkActiveProject(root);
if (!p.ok) process.exit(2);

if (action === 'write') {
  const [point, barrier, batchFile] = args;
  if (point === undefined || barrier === undefined || batchFile === undefined) process.exit(2);
  const writer: typeof import('../../packages/archive/src/store/writer.js') = await import(
    new URL('../../packages/archive/dist/store/writer.js', import.meta.url).href
  );
  const batch = JSON.parse(readFileSync(batchFile, 'utf8')) as import('../../packages/archive/src/store/writer.js').CaptureBatch;
  const hold = (reached: string): void => {
    if (reached === point) holdAt(barrier, reached);
  };
  const result = writer.writeBatch(p.value, batch, { onStep: hold, pause: hold });
  process.stdout.write(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 3;
} else if (action === 'repair') {
  const [point, barrier] = args;
  if (point === undefined || barrier === undefined) process.exit(2);
  const repair: typeof import('../../packages/archive/src/store/repair.js') = await import(
    new URL('../../packages/archive/dist/store/repair.js', import.meta.url).href
  );
  holdAt(barrier, point);
  const result = repair.repairAtStart(p.value);
  process.stdout.write(JSON.stringify(result));
  process.exitCode = result.ok && result.value.complete ? 0 : 3;
} else if (action === 'forget') {
  const [point, barrier, sessionId] = args;
  if (point === undefined || barrier === undefined || sessionId === undefined) process.exit(2);
  const forget: typeof import('../../packages/archive/src/forget.js') = await import(
    new URL('../../packages/archive/dist/forget.js', import.meta.url).href
  );
  const result = forget.forgetSessions(p.value, [sessionId], { onStep: step => { if (step === point) holdAt(barrier, step); } });
  process.stdout.write(JSON.stringify(result));
  process.exitCode = result.ok ? 0 : 3;
} else if (action === 'search') {
  const [barrier, resultFile, query] = args;
  if (barrier === undefined || resultFile === undefined || query === undefined) process.exit(2);
  const engine: typeof import('../../packages/archive/src/recall/engine.js') = await import(
    new URL('../../packages/archive/dist/recall/engine.js', import.meta.url).href
  );
  // The page query of a search is the first statement with MATCH. Hold after it returned its rows, so that the read
  // transaction is open on the generation that the reader opened.
  const statements = sqlite.StatementSync.prototype;
  const original = statements.all;
  let held = false;
  let rowsText = '';
  statements.all = function (this: sqlite.StatementSync, ...parameters: Parameters<typeof original>) {
    const rows: unknown = Reflect.apply(original, this, parameters);
    if (!held && this.sourceSQL.includes('MATCH')) {
      held = true;
      rowsText = JSON.stringify(rows);
      holdAt(barrier, 'reader-read');
    }
    return rows;
  } as typeof original;
  const result = engine.search(p.value, { query });
  writeFileSync(resultFile, JSON.stringify({ result, rowsText }));
} else if (action === 'reindex') {
  const [resultFile, barrier, reachedPoint, releasedPoint] = args;
  if (resultFile === undefined) process.exit(2);
  const generation: typeof import('../../packages/archive/src/index/generation.js') = await import(
    new URL('../../packages/archive/dist/index/generation.js', import.meta.url).href
  );
  const waits: unknown[] = [];
  let released: boolean | null = null;
  const exec = sqlite.DatabaseSync.prototype.exec;
  sqlite.DatabaseSync.prototype.exec = function (this: sqlite.DatabaseSync, sql: string) {
    if (sql !== 'BEGIN EXCLUSIVE') return exec.call(this, sql);
    const wait = this.prepare('PRAGMA busy_timeout').get()?.timeout;
    waits.push(wait);
    const marksSample = barrier !== undefined && reachedPoint !== undefined && wait !== 0 && released === null;
    if (marksSample) writeFileSync(join(barrier, `${reachedPoint}.reached`), '');
    const done = exec.call(this, sql);
    if (marksSample && releasedPoint !== undefined) released = existsSync(join(barrier, `${releasedPoint}.go`));
    return done;
  };
  const result = generation.replaceIndex(p.value);
  writeFileSync(resultFile, JSON.stringify({ result, waits, released }));
  process.exitCode = result.ok ? 0 : 3;
} else {
  process.exit(2);
}
