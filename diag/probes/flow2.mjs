// More ways with the built program and made-up sessions: no Git, two commands at once, other disks, times.
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { closeFolder, icacls, list, run, say, sleep } from './lib.mjs';

const windows = process.platform === 'win32';
const bin = realpathSync.native(join(import.meta.dirname, '..', '..', 'packages', 'cli', 'dist', 'bin.js'));
const top = realpathSync.native(mkdtempSync(join(windows ? 'C:\\' : tmpdir(), 'more-')));
if (windows) closeFolder(top);
const home = join(top, 'home');
for (const dir of [join(home, '.claude', 'projects'), join(top, 'temp')]) mkdirSync(dir, { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HOME|USERPROFILE|CLAUDE|ARCHIVE|GIT_|PROBE)/iu.test(name)));
Object.assign(env, windows ? { USERPROFILE: home, TEMP: join(top, 'temp'), TMP: join(top, 'temp') } : { HOME: home, TMPDIR: join(top, 'temp') });
const plain = text => String(text).replaceAll(top, '<top>').replaceAll(top.replaceAll('\\', '/'), '<top>').replaceAll(/\s+/gu, ' ').trim();
const node = args => ['--disable-warning=ExperimentalWarning', bin, ...args];
function cli(cwd, args, options = {}) {
  const start = performance.now();
  const done = spawnSync(process.execPath, node(args), { cwd, env: { ...env, ...options.env }, input: options.input ?? '', encoding: 'utf8', timeout: 60_000, windowsHide: true });
  return { status: done.status, ms: Math.round(performance.now() - start), out: plain(done.stdout).slice(0, 300), err: plain(done.stderr).slice(0, 300) };
}
const git = (cwd, ...args) => plain(spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true }).stdout);
const A = '11111111-1111-4111-8111-111111111111';
function project(name, withGit, base = top) {
  const root = join(base, name);
  mkdirSync(root);
  if (withGit) git(root, 'init', '-q');
  return root;
}
function session(root, words, id = A) {
  const folder = join(home, '.claude', 'projects', root.replaceAll(/[^A-Za-z0-9]/gu, '-'));
  mkdirSync(folder, { recursive: true });
  const line = { cwd: root, gitBranch: 'main', sessionId: id, isSidechain: false, userType: 'external', version: '2.1.0', type: 'user', uuid: id, parentUuid: null, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: words } };
  appendFileSync(join(folder, `${id}.jsonl`), `${JSON.stringify(line)}\n`);
  return join(folder, `${id}.jsonl`);
}
const hook = (root, path, event = 'Stop') => cli(root, ['hook', event], { env: { CLAUDE_PROJECT_DIR: root }, input: JSON.stringify({ hook_event_name: event, session_id: A, cwd: root, transcript_path: path }) });
async function finds(root, word) {
  for (let n = 0; n < 60; n += 1) {
    if (cli(root, ['recall', 'search', word]).out.includes(word)) return true;
    await sleep(100);
  }
  return false;
}
const pidOf = store => join(store, 'archive', 'worker.pid');
const ended = async store => { for (let n = 0; n < 200 && existsSync(pidOf(store)); n += 1) await sleep(50); };
const files = store => readdirSync(store, { recursive: true }).map(String);

say('node', process.version);

// 1. A project with no Git.
const bare = project('no-git', false);
say('no Git: init', cli(bare, ['init']));
say('no Git: hook', hook(bare, session(bare, 'the hazel question')));
say('no Git: search finds it', await finds(bare, 'hazel'));
say('no Git: names', readdirSync(bare));
await ended(join(bare, '.archive'));
say('no Git: remove', cli(bare, ['uninstall', '--purge']));
say('no Git: names after that', readdirSync(bare));

// 2. Git does not see the files of the store or the settings.
const one = project('one', true);
say('init', cli(one, ['init']));
say('Git status', git(one, 'status', '--porcelain', '--untracked-files=all'));
say('exclude', readFileSync(join(one, '.git', 'info', 'exclude'), 'utf8').split('\n').filter(line => line !== '' && !line.startsWith('#')));
const store = join(one, '.git', 'archive-store');
if (windows) {
  say('list of the store', list(store));
  say('list of a file', list(join(store, 'project.json')));
}

// 3. Two commands at once.
const both = (root, first, second) => Promise.all([first, second].map(args => new Promise(done => {
  const child = spawn(process.execPath, node(args), { cwd: root, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  let text = '';
  for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { text += data; });
  child.on('exit', code => done(`${code} ${plain(text).slice(0, 110)}`));
})));
const pairs = [];
for (let n = 0; n < 4; n += 1) {
  const root = project(`pair${n}`, true);
  pairs.push(await both(root, ['init'], ['init']));
  pairs.push(await both(root, ['init'], ['uninstall', '--purge']));
  pairs.push([cli(root, ['init']).status, cli(root, ['doctor']).status]);
}
say('two commands at once', pairs);

// 4. Times of the hook.
const path = session(one, 'the walnut question');
const hooks = Array.from({ length: 20 }, () => hook(one, path).ms).sort((a, b) => a - b);
say('hook time', { median: hooks[10], max: hooks[19] });
say('search finds it', await finds(one, 'walnut'));
await ended(store);

// 5. A left file of a stopped command goes at the next worker.
writeFileSync(join(store, 'archive', 'state.json.4936.4f1f4bbcbcdfaae50f697e3f.tmp'), '{}', { mode: 0o600 });
hook(one, path);
await sleep(300);
await ended(store);
say('left files after a worker', files(store).filter(name => name.endsWith('.tmp')));

// 6. Searches run while the index is built again and sessions are removed.
const loop = spawn(process.execPath, [join(import.meta.dirname, 'search-loop.mjs'), bin, one], { env, stdio: 'ignore', windowsHide: true });
const beside = [];
for (let n = 0; n < 12; n += 1) beside.push(cli(one, ['reindex']).status);
say('reindex beside searches', beside);
say('forget beside searches', cli(one, ['forget', A]));
loop.kill('SIGKILL');
say('search after forget', cli(one, ['recall', 'search', 'walnut']));

// 7. A store that other accounts can read is refused.
if (windows) {
  session(one, 'the chestnut question', '22222222-2222-4222-8222-222222222222');
  icacls(store, '/grant', '*S-1-5-32-545:(OI)(CI)R', '/q');
  say('wide list: hook', hook(one, path));
  await sleep(1_500);
  say('wide list: search', cli(one, ['recall', 'search', 'chestnut']));
  say('wide list: init', cli(one, ['init']));
  say('wide list: doctor', cli(one, ['doctor']));
  say('wide list: forget', cli(one, ['forget', A]));
  say('wide list: remove', cli(one, ['uninstall', '--purge']));
  say('wide list: store is gone', !existsSync(store));

  // 7b. Other accounts get a right on a folder above the store, before init and after it.
  const shared = join(top, 'shared');
  mkdirSync(shared);
  icacls(shared, '/grant', '*S-1-5-11:(OI)(CI)M', '/q');
  const inside = project('inside', true, shared);
  say('shared: init', cli(inside, ['init']));
  say('shared: names', readdirSync(join(inside, '.git')).filter(name => name.includes('archive')));
  icacls(shared, '/remove:g', '*S-1-5-11', '/q');
  say('shared: init after the right is gone', cli(inside, ['init']));
  icacls(shared, '/grant', '*S-1-5-11:(OI)(CI)M', '/q');
  say('shared again: hook', hook(inside, session(inside, 'the cashew question', '33333333-3333-4333-8333-333333333333')));
  await sleep(4_000);
  say('shared again: files', files(join(inside, '.git', 'archive-store')));
  say('shared again: forget', cli(inside, ['forget', A]));
  say('shared again: remove', cli(inside, ['uninstall', '--purge']));
  icacls(shared, '/remove:g', '*S-1-5-11', '/q');
  say('closed again: hook', hook(inside, join(home, '.claude', 'projects', inside.replaceAll(/[^A-Za-z0-9]/gu, '-'), '33333333-3333-4333-8333-333333333333.jsonl')));
  say('closed again: search finds it', await finds(inside, 'cashew'));
  say('closed again: remove', cli(inside, ['uninstall', '--purge']));

  // 8. A disk with no access lists.
  writeFileSync(join(top, 'disk.txt'), [`create vdisk file="${join(top, 'y.vhdx')}" maximum=300 type=expandable`, 'attach vdisk', 'convert mbr', 'create partition primary', 'format fs=exfat quick label=probe', 'assign letter=Y', ''].join('\r\n'));
  run(join(process.env.SystemRoot, 'System32', 'diskpart.exe'), ['/s', join(top, 'disk.txt')], { timeout: 120_000 });
  await sleep(3_000);
  if (existsSync('Y:\\')) {
    const other = project('on-exfat', true, 'Y:\\');
    say('exFAT: init', cli(other, ['init']));
    say('exFAT: names', readdirSync(join(other, '.git')).filter(name => name.includes('archive')));
  } else say('exFAT: init', 'no disk');

  // 9. A path with another letter case, and a drive that stands for a folder.
  const cased = project('CaseName', true);
  say('letter case: init', cli(cased, ['init']));
  const lower = cased.toLowerCase();
  say('letter case: hook from the lower case path', hook(lower, session(lower, 'the almond question')));
  say('letter case: search finds it', await finds(cased, 'almond'));
}
