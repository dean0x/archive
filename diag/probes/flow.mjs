// The whole way with the built program and made-up sessions: save, search, forget, remove, with stops in the middle.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeFolder, say, sleep } from './lib.mjs';

const windows = process.platform === 'win32';
const bin = process.env.PROBE_BIN ?? realpathSync.native(join(import.meta.dirname, '..', '..', 'packages', 'cli', 'dist', 'bin.js'));
const top = realpathSync.native(mkdtempSync(join(windows ? 'C:\\' : tmpdir(), 'flow-')));
if (windows) closeFolder(top);
const home = join(top, 'home');
const root = join(top, 'repo');
for (const dir of [join(home, '.claude', 'projects'), root, join(top, 'temp')]) mkdirSync(dir, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HOME|USERPROFILE|CLAUDE|ARCHIVE|GIT_|PROBE)/iu.test(name)));
Object.assign(env, windows ? { USERPROFILE: home } : { HOME: home }, { TMPDIR: join(top, 'temp') });
if (windows) Object.assign(env, { TEMP: join(top, 'temp'), TMP: join(top, 'temp') });

const plain = text => String(text).replaceAll(top, '<top>').replaceAll(top.replaceAll('\\', '/'), '<top>').replaceAll(/\s+/gu, ' ').trim();
function cli(args, options = {}) {
  const start = performance.now();
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, ...args], { cwd: root, env: { ...env, ...options.env }, input: options.input ?? '', encoding: 'utf8', timeout: 60_000, windowsHide: true });
  return { status: done.status, out: plain(done.stdout), err: plain(done.stderr), ms: Math.round(performance.now() - start) };
}
const doctor = () => {
  const r = cli(['doctor']);
  return { status: r.status, ms: r.ms, out: r.out.replaceAll(/\{ "agent": [^{}]*\},? ?/gu, '').slice(0, 1_500), err: r.err.slice(0, 300) };
};
const short = (r, size = 500) => ({ status: r.status, ms: r.ms, out: r.out.slice(0, size), err: r.err.slice(0, 300) });
const git = (...args) => spawnSync('git', args, { cwd: root, env, encoding: 'utf8', windowsHide: true });

git('init', '-q');
git('-c', 'user.name=probe', '-c', 'user.email=probe@example.com', 'commit', '-q', '--allow-empty', '-m', 'first');
const source = join(home, '.claude', 'projects', root.replaceAll(/[^A-Za-z0-9]/gu, '-'));
mkdirSync(source, { recursive: true });

const id = n => `00000000-0000-4000-8000-${n.toString(16).padStart(12, '0')}`;
const secret = `gh${'p'}_${Array.from({ length: 36 }, (_, n) => 'aB3dE5fG7hJ9kL1mN3pQ5rS7tU9vW1xY3zA5'[n]).join('')}`;
const time = n => new Date(Date.UTC(2026, 11, 1, 9, 0, n)).toISOString();
function turn(session, round, text) {
  const n = session === A ? round : round + 100;
  const common = { cwd: root, gitBranch: 'main', sessionId: session, isSidechain: false, userType: 'external', version: '2.1.0' };
  const lines = [
    { ...common, type: 'user', uuid: id(2 * n - 1), parentUuid: n > 1 ? id(2 * n - 2) : null, timestamp: time(2 * n - 1), message: { role: 'user', content: text } },
    { ...common, type: 'assistant', uuid: id(2 * n), parentUuid: id(2 * n - 1), timestamp: time(2 * n), message: { id: `msg_${n}`, role: 'assistant', content: [{ type: 'text', text: `reply ${n} ${text}` }] } },
  ];
  appendFileSync(join(source, `${session}.jsonl`), lines.map(line => `${JSON.stringify(line)}\n`).join(''));
}
const A = '11111111-1111-4111-8111-111111111111';
const B = '22222222-2222-4222-8222-222222222222';
const hook = (event, session) => cli(['hook', event], {
  env: { CLAUDE_PROJECT_DIR: root },
  input: JSON.stringify({ hook_event_name: event, session_id: session, cwd: root, transcript_path: join(source, `${session}.jsonl`), ...(event === 'SessionStart' ? { source: 'startup' } : {}) }),
});

say('node', process.version);
say('init', short(cli(['init']), 900));
const store = [join(root, '.git', 'archive-store'), join(root, '.devflow'), join(root, '.archive')].find(path => existsSync(path));
say('store', { place: store === undefined ? 'none' : plain(store), names: store === undefined ? [] : readdirSync(store, { recursive: true }).map(String).slice(0, 20) });
if (store === undefined) process.exit(0);
const pidFile = readdirSync(store, { recursive: true }).map(String).some(name => name === 'archive') ? join(store, 'archive', 'worker.pid') : join(store, 'worker.pid');
const settings = join(root, '.claude', 'settings.local.json');
say('hook command', existsSync(settings) ? plain(readFileSync(settings, 'utf8')).slice(0, 400) : 'no file');

const alive = () => existsSync(pidFile);
async function ended(limit = 15_000) {
  const until = performance.now() + limit;
  await sleep(200);
  while (alive() && performance.now() < until) await sleep(50);
  return !alive();
}
async function found(word, limit = 15_000) {
  const start = performance.now();
  while (performance.now() - start < limit) {
    const r = cli(['recall', 'search', word]);
    if (r.status === 0 && r.out.includes(word)) return { ms: Math.round(performance.now() - start), out: r.out.slice(0, 300) };
    await sleep(100);
  }
  const r = cli(['recall', 'search', word]);
  return { ms: -1, ...short(r) };
}
const filesOf = dir => readdirSync(dir, { recursive: true }).map(name => join(dir, String(name))).filter(path => { try { return statSync(path).isFile(); } catch { return false; } });
const holds = text => filesOf(store).filter(path => { try { return readFileSync(path).includes(text); } catch { return false; } }).map(plain);

turn(A, 1, `the walnut question with ${secret}`);
// The hook command as the settings hold it, started by each shell that Claude Code can use.
if (existsSync(settings)) {
  const command = JSON.parse(readFileSync(settings, 'utf8')).hooks.SessionStart[0].hooks[0].command;
  const input = JSON.stringify({ hook_event_name: 'SessionStart', session_id: A, cwd: root, transcript_path: join(source, `${A}.jsonl`), source: 'startup' });
  writeFileSync(join(top, 'hook.sh'), `${command}\n`);
  writeFileSync(join(top, 'hook.ps1'), `${command}\r\nexit $LASTEXITCODE\r\n`);
  const shells = windows ? [['Git Bash', 'C:\\Program Files\\Git\\bin\\bash.exe', [join(top, 'hook.sh')]], ['PowerShell', 'pwsh', ['-NoProfile', '-File', join(top, 'hook.ps1')]]] : [['bash', 'bash', [join(top, 'hook.sh')]]];
  for (const [name, file, args] of shells) {
    const done = spawnSync(file, args, { cwd: root, env: { ...env, CLAUDE_PROJECT_DIR: root }, input, encoding: 'utf8', timeout: 60_000, windowsHide: true });
    say(`hook command from ${name}`, { status: done.status, context: String(done.stdout).includes('additionalContext'), err: plain(done.stderr ?? '').slice(0, 200) });
  }
}
say('session start', short(hook('SessionStart', A)));
say('stop hook', short(hook('Stop', A)));
say('search finds it', await found('walnut'));
say('worker ended', await ended());
say('files with the made-up token', holds(secret));
say('files with the word', holds('walnut').length);
say('doctor', doctor());

// Stops in the middle of the work: the worker ends hard after a time that grows, then the next one repairs.
let hard = 0;
for (let round = 1; round <= 25; round += 1) {
  turn(B, round, `round ${round} chestnut${round}`);
  hook('Stop', B);
  for (let wait = 0; wait < 100 && !alive(); wait += 1) await sleep(5);
  await sleep(round * 12);
  try {
    const { pid } = JSON.parse(readFileSync(pidFile, 'utf8'));
    process.kill(pid, 'SIGKILL');
    hard += 1;
  } catch { /* this worker had already ended */ }
}
say('hard stops', hard);
await sleep(300);
hook('Stop', B);
say('last round is found', await found('chestnut25', 30_000));
say('worker ended after the stops', await ended(30_000));
const missing = [];
for (let round = 1; round <= 25; round += 1) if (!cli(['recall', 'search', `chestnut${round}`]).out.includes(`chestnut${round}`)) missing.push(round);
say('rounds that the search does not find', missing);
say('left files', filesOf(store).map(plain).filter(name => /tmp|journal|wal|shm/iu.test(name)));
say('doctor after the stops', doctor());

// Forget, also while another program has the search index open.
const index = filesOf(store).find(path => /\.(?:db|sqlite)$/u.test(path) && !/lock|maint/u.test(path));
say('index file', index === undefined ? 'none' : plain(index));
say('forget', short(cli(['forget', A])));
say('search after forget', short(cli(['recall', 'search', 'walnut'])));
say('files with the word after forget', holds('walnut'));
const index2 = filesOf(store).find(path => /\.(?:db|sqlite)$/u.test(path) && !/lock|maint/u.test(path));
if (index2 !== undefined) {
  const reader = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, 'hold-database.mjs'), index2, 'read', '6000'], { stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
  await new Promise(done => { reader.stdout.on('data', done); reader.on('exit', done); });
  say('reindex while the index is open', short(cli(['reindex'])));
  say('search after that', short(cli(['recall', 'search', 'chestnut7'])));
  await new Promise(done => { if (reader.exitCode !== null) done(); reader.on('exit', done); });
  say('reindex after that', short(cli(['reindex'])));
}

// Hard stops of a command that builds the index again.
const stopAfter = (args, ms, cwd = root) => new Promise(done => {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', bin, ...args], { cwd, env, stdio: 'ignore', windowsHide: true });
  const timer = setTimeout(() => child.kill('SIGKILL'), ms);
  child.on('exit', code => { clearTimeout(timer); done(code); });
});
const exits = [];
for (let n = 1; n <= 12; n += 1) exits.push(await stopAfter(['reindex'], 40 + n * 20));
say('reindex with stops: exits', exits);
say('search after that', short(cli(['recall', 'search', 'chestnut9']), 250));
say('reindex after the stops', short(cli(['reindex'])));
say('left files after the stops', filesOf(store).map(plain).filter(name => /tmp|journal|wal|shm|index/iu.test(name)));

// Hard stops of init in new projects, then init again.
const setups = [];
for (let n = 1; n <= 10; n += 1) {
  const other = join(top, `repo${n}`);
  mkdirSync(other);
  spawnSync('git', ['init', '-q'], { cwd: other, env, windowsHide: true });
  const stopped = await stopAfter(['init'], 60 + n * 60, other);
  const again = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'init'], { cwd: other, env, encoding: 'utf8', windowsHide: true });
  setups.push([stopped, again.status, plain(again.stderr).slice(0, 80), readdirSync(join(other, '.git')).filter(name => /archive/u.test(name)).join(' ')]);
}
say('init with stops: first exit, second exit, text, names', setups);

// Hard stops of the removal in these projects, then the removal again.
const removals = [];
for (let n = 1; n <= 10; n += 1) {
  const other = join(top, `repo${n}`);
  const stopped = await stopAfter(['uninstall', '--purge'], 60 + n * 40, other);
  const again = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'uninstall', '--purge'], { cwd: other, env, encoding: 'utf8', windowsHide: true });
  removals.push([stopped, again.status, plain(again.stderr).slice(0, 80), readdirSync(join(other, '.git')).filter(name => /archive/u.test(name)).join(' ')]);
}
say('removal with stops: first exit, second exit, text, names', removals);

// Remove the store while a worker runs, then again.
turn(B, 26, 'round 26 chestnut26');
hook('Stop', B);
say('remove with a worker at work', short(cli(['uninstall', '--purge'])));
await ended();
if (existsSync(store)) say('remove again', short(cli(['uninstall', '--purge'])));
say('store is gone', !existsSync(store));
say('left in the project', readdirSync(join(root, '.git')).filter(name => /archive/u.test(name)));
say('words left on the disk', existsSync(store) ? holds('chestnut') : []);
say('init again', short(cli(['init']), 300));
say('hooks out', short(cli(['uninstall']), 300));
