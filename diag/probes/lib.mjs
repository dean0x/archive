// Small helpers of the measurement scripts. Each result is one line: CASE, name, value.
import { execFileSync, spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const out = process.env.PROBE_OUT;
const system32 = name => join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);

export function say(name, value) {
  const line = `CASE ${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`;
  console.log(line);
  if (out) appendFileSync(out, `${line}\n`);
}

export const sleep = ms => new Promise(done => { setTimeout(done, ms); });

/** Run a program and give its exit, its text and its time. It never throws. */
export function run(file, args, options = {}) {
  const start = performance.now();
  try {
    const stdout = execFileSync(file, args, { encoding: 'utf8', windowsHide: true, timeout: 60_000, stdio: ['ignore', 'pipe', 'pipe'], ...options });
    return { code: 0, text: stdout, ms: performance.now() - start };
  } catch (cause) {
    return { code: cause.status ?? cause.code, text: `${cause.stdout ?? ''}${cause.stderr ?? ''}`, ms: performance.now() - start };
  }
}

export const icacls = (...args) => run(system32('icacls.exe'), args);
export const whoami = () => run(system32('whoami.exe'), ['/user', '/fo', 'csv', '/nh']);

export function userId() {
  return /"(S-1-[0-9-]+)"\s*$/u.exec(whoami().text)?.[1];
}

/** The access list of a path as Windows writes it, with the id of this user as USER. */
export function list(path) {
  const temp = mkdtempSync(join(tmpdir(), 'list-'));
  try {
    const file = join(temp, 'list');
    const done = icacls(path, '/save', file, '/q');
    if (done.code !== 0) return `exit ${done.code} ${clean(done.text)}`;
    return clean(readFileSync(file, 'utf16le').split(/\r?\n/u)[1] ?? '(no second line)');
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

const id = process.platform === 'win32' ? userId() : undefined;
export const clean = text => {
  let plain = id === undefined ? text : text.replaceAll(id, 'USER');
  plain = plain.replaceAll(/S-1-5-21(-\d+)+/gu, 'S-1-5-21-…');
  return plain.replaceAll(/\s+/gu, ' ').trim().slice(0, 400);
};

export function attempt(fn) {
  const start = performance.now();
  try {
    const value = fn();
    return { ok: true, ms: Math.round(performance.now() - start), ...(value === undefined ? {} : { value }) };
  } catch (cause) {
    return { ok: false, code: cause.code ?? cause.errcode ?? cause.message, ms: Math.round(performance.now() - start) };
  }
}
export const word = result => (result.ok ? 'done' : String(result.code));

export function times(count, fn) {
  const all = Array.from({ length: count }, () => { const start = performance.now(); fn(); return performance.now() - start; }).sort((a, b) => a - b);
  return { median: Math.round(all[count >> 1]), max: Math.round(all.at(-1)) };
}

export function folder(path) {
  rmSync(path, { recursive: true, force: true });
  mkdirSync(path, { recursive: true });
  return path;
}

/** Take the rights of all signed-in accounts away from a new folder on the drive. The folders in it follow. */
export function closeFolder(path) {
  icacls(path, '/inheritance:d', '/q');
  icacls(path, '/remove:g', '*S-1-5-11', '/q');
}

/** Start a script of this folder and wait until it prints `ready`. */
export function helper(script, args, options = {}) {
  const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', join(import.meta.dirname, script), ...args], { stdio: ['pipe', 'pipe', 'inherit'], windowsHide: true, ...options });
  const exited = new Promise(done => { child.on('exit', code => done(code)); });
  const ready = new Promise((done, fail) => {
    const limit = setTimeout(() => fail(new Error('no ready')), 20_000);
    child.stdout.on('data', text => { if (String(text).includes('ready')) { clearTimeout(limit); done(); } });
    child.on('exit', () => { clearTimeout(limit); done(); });
  });
  return { child, ready, exited };
}
