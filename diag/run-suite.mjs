// Runs the test files of one shard, one Vitest process for each file, and keeps the JSON result of each.
// Arguments: <shard, from 1> <number of shards> <result folder>
import { spawn, spawnSync } from 'node:child_process';
import { globSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const FILE_LIMIT_MS = 6 * 60_000;
const SHARD_LIMIT_MS = 32 * 60_000;
const KEEP_FAILURES = 8;

const shard = Number(process.argv[2]);
const total = Number(process.argv[3]);
const out = process.argv[4];
if (!Number.isInteger(shard) || !Number.isInteger(total) || shard < 1 || shard > total || !out) {
  throw new Error('Bad arguments');
}
mkdirSync(out, { recursive: true });

const files = [...globSync('tests/**/*.test.ts'), ...globSync('packages/*/test/**/*.test.ts')]
  .map(file => file.replaceAll('\\', '/'))
  .filter(file => !file.includes('node_modules') && !file.includes('/perf/') && file !== 'tests/mixed-versions.test.ts')
  .map(file => ({ file, size: statSync(file).size }))
  .sort((a, b) => b.size - a.size || (a.file < b.file ? -1 : 1))
  .map(({ file }) => file)
  .filter((_, index) => index % total === shard - 1);

const longTemp = realpathSync.native(tmpdir());
const start = Date.now();

function stop(child) {
  if (process.platform === 'win32') {
    spawnSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe'), ['/PID', String(child.pid), '/T', '/F']);
  } else {
    child.kill('SIGKILL');
  }
}

function runFile(file, pass, temp, limit) {
  const json = join(out, `${file.replaceAll('/', '__')}.${pass}.json`);
  const began = Date.now();
  return new Promise(resolve => {
    const child = spawn(process.execPath, [
      'node_modules/vitest/vitest.mjs', 'run', file, '--reporter=json', `--outputFile=${json}`,
      '--testTimeout=30000', '--hookTimeout=30000',
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: { ...process.env, ...(temp ? { TEMP: temp, TMP: temp } : {}) }, windowsHide: true });
    let errors = '';
    child.stderr.on('data', part => { if (errors.length < 4000) errors += part; });
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; stop(child); }, limit);
    child.on('close', code => {
      clearTimeout(timer);
      resolve(summary(file, pass, json, code, timedOut, Date.now() - began, errors));
    });
  });
}

function summary(file, pass, json, code, timedOut, ms, errors) {
  const base = { file, pass, code, timedOut, ms };
  if (!existsSync(json)) return { ...base, ok: false, passed: 0, failed: 0, skipped: 0, failures: [errors.slice(0, 1500)] };
  const report = JSON.parse(readFileSync(json, 'utf8'));
  const tests = report.testResults.flatMap(result => result.assertionResults);
  const failures = [
    ...report.testResults.filter(result => result.message).map(result => result.message.slice(0, 1200)),
    ...tests.filter(test => test.status === 'failed')
      .map(test => `${test.fullName}\n${(test.failureMessages[0] ?? '').slice(0, 1200)}`),
  ].slice(0, KEEP_FAILURES);
  return {
    ...base, ok: code === 0 && report.success === true && !timedOut,
    passed: report.numPassedTests, failed: report.numFailedTests,
    skipped: report.numPendingTests + (report.numTodoTests ?? 0), failures,
  };
}

const results = [];
function save() { writeFileSync(join(out, `shard-${shard}.json`), JSON.stringify(results, null, 1)); }

for (const [pass, temp] of [['normal', null], ['long-temp', longTemp]]) {
  const todo = pass === 'normal' ? files : results.filter(result => !result.ok).map(result => result.file);
  for (const file of todo) {
    const left = SHARD_LIMIT_MS - (Date.now() - start);
    if (left < 20_000) { results.push({ file, pass, ok: false, notRun: true, failures: [] }); save(); continue; }
    const result = await runFile(file, pass, temp, Math.min(FILE_LIMIT_MS, left));
    results.push(result);
    save();
    console.log(`${result.ok ? 'PASS' : 'FAIL'} ${pass} ${file} passed=${result.passed} failed=${result.failed} skipped=${result.skipped} ms=${result.ms}${result.timedOut ? ' TIME LIMIT' : ''}`);
  }
}
console.log(`temp=${tmpdir()} long=${longTemp} files=${files.length}`);
