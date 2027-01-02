// One project with many names: linked worktrees, letter case, short names, a drive that stands for a folder.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, say, sleep } from './lib.mjs';

const windows = process.platform === 'win32';
const bin = realpathSync.native(join(import.meta.dirname, '..', '..', 'packages', 'cli', 'dist', 'bin.js'));
const { resolveInstallProject, resolveHookProject, commonDirOf } = await import('../../packages/archive/dist/project.js');
// On GitHub's Windows machine the temp folder has a short name in its path.
const given = mkdtempSync(join(tmpdir(), 'Names-'));
const real = realpathSync.native(given);
say('names: the temp path has a short name', given !== real);
const home = join(real, 'home');
mkdirSync(join(home, '.claude', 'projects'), { recursive: true });
const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !/^(HOME|USERPROFILE|CLAUDE|ARCHIVE|GIT_|PROBE)/iu.test(name)));
Object.assign(env, windows ? { USERPROFILE: home } : { HOME: home });
const git = (cwd, ...args) => {
  const done = spawnSync('git', ['-c', 'user.name=a', '-c', 'user.email=a@example.invalid', ...args], { cwd, env, encoding: 'utf8', windowsHide: true });
  if (done.status !== 0) say(`names: git ${args[0]}`, done.stderr.replaceAll(real, '<top>').slice(0, 200));
  return done.stdout.trim();
};
const cli = (cwd, args, input = '', more = {}) => {
  const done = spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, ...args], { cwd, env: { ...env, ...more }, input, encoding: 'utf8', timeout: 60_000, windowsHide: true });
  return { status: done.status, out: done.stdout, err: done.stderr.replaceAll(real, '<top>').slice(0, 200) };
};

mkdirSync(join(given, 'Main Repo'));
const main = join(given, 'Main Repo');
git(main, 'init', '-q');
writeFileSync(join(main, 'a.txt'), 'a\n');
git(main, 'add', 'a.txt');
git(main, 'commit', '-q', '-m', 'a');
git(main, 'worktree', 'add', '-q', join(given, 'Linked One'), '-b', 'one');
const lower = path => (windows ? path.toLowerCase() : path);
git(lower(join(real, 'Main Repo')), 'worktree', 'add', '-q', lower(join(real, 'Linked Two')), '-b', 'two');
const forms = {
  'real path': join(real, 'Main Repo'), 'given path': main, 'lower case': lower(join(real, 'Main Repo')),
  'linked, given path': join(given, 'Linked One'), 'linked, real path': join(real, 'Linked One'),
  'linked with a lower case text, real path': join(real, 'Linked Two'), 'linked with a lower case text, lower case': lower(join(real, 'Linked Two')),
};
if (windows) {
  say('names: subst', run(join(process.env.SystemRoot, 'System32', 'subst.exe'), ['X:', real]).code);
  forms['drive that stands for a folder'] = 'X:\\Main Repo';
  forms['linked, drive that stands for a folder'] = 'X:\\Linked One';
}
const key = join(real, 'Main Repo', '.git');
for (const [name, folder] of Object.entries(forms)) {
  const found = resolveInstallProject(folder);
  const text = git(folder, 'rev-parse', '--path-format=absolute', '--git-common-dir');
  let other;
  try { other = realpathSync.native(text) === key; } catch (cause) { other = cause.code; }
  say(`names: ${name}`, { same: found.ok ? found.value.commonDir === key : found.error.code, 'Git gives the key with /': text.replaceAll('/', windows ? '\\' : '/') === key, 'resolved by the other side': other });
}

say('names: init', cli(join(real, 'Main Repo'), ['init']).status);
const words = ['almond', 'hazel', 'walnut', 'pecan', 'cashew', 'chestnut', 'peanut', 'acorn', 'pistachio'];
let n = 0;
for (const [name, folder] of Object.entries(forms)) {
  const word = words[n];
  n += 1;
  const id = `${n}`.repeat(8) + '-1111-4111-8111-111111111111';
  const dir = join(home, '.claude', 'projects', folder.replaceAll(/[^A-Za-z0-9]/gu, '-'));
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${id}.jsonl`);
  appendFileSync(path, `${JSON.stringify({ cwd: folder, gitBranch: 'main', sessionId: id, isSidechain: false, userType: 'external', version: '2.1.0', type: 'user', uuid: id, parentUuid: null, timestamp: '2026-12-01T09:00:00.000Z', message: { role: 'user', content: `the ${word} question` } })}\n`);
  const done = cli(folder, ['hook', 'Stop'], JSON.stringify({ hook_event_name: 'Stop', session_id: id, cwd: folder, transcript_path: path }), { CLAUDE_PROJECT_DIR: folder });
  let found = false;
  for (let tries = 0; tries < 60 && !found; tries += 1) {
    found = cli(join(real, 'Main Repo'), ['recall', 'search', word]).out.includes(`the ${word} question`);
    if (!found) await sleep(100);
  }
  const project = resolveHookProject(folder);
  say(`names: hook from ${name}`, { status: done.status, found, key: project.ok ? commonDirOf(project.value) === key : project.error.code });
}

const times = [];
for (let round = 0; round < 300; round += 1) {
  const start = performance.now();
  realpathSync.native(join(given, 'Linked One'));
  realpathSync.native(join(given, 'Main Repo', '.git'));
  realpathSync.native(join(given, 'Main Repo', '.git', 'worktrees', 'Linked-One'));
  times.push(performance.now() - start);
}
times.sort((a, b) => a - b);
say('names: time of three resolves in ms', { median: Number(times[150].toFixed(3)), high: Number(times[294].toFixed(3)) });
if (windows) run(join(process.env.SystemRoot, 'System32', 'subst.exe'), ['X:', '/d']);
