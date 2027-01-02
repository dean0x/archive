// What stays of a family of processes when its parent ends hard, and when the tree is stopped.
import { spawn } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { folder, run, say, sleep } from './lib.mjs';

const [, self, role, base, kind] = process.argv;
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
const start = (next, dir, options = {}) => spawn(process.execPath, [self, next, dir, kind ?? 'plain'], { stdio: 'ignore', windowsHide: true, ...options });

if (role === undefined) {
  say('node', process.version);
  for (const how of ['hard stop of the parent', 'kill of the child', 'tree stop of the child']) {
    const dir = folder(join(process.platform === 'win32' ? 'C:\\' : process.env.TMPDIR ?? '/tmp', 'x3'));
    const parent = start('parent', dir);
    await sleep(3_000);
    const pid = name => Number(readFileSync(join(dir, name), 'utf8'));
    const ids = { child: pid('child'), grandchild: pid('grandchild') };
    const from = performance.now();
    if (how.startsWith('hard')) parent.kill('SIGKILL');
    else if (how.startsWith('kill')) process.kill(ids.child, 'SIGKILL');
    else if (process.platform === 'win32') say('tree stop exit', run(join(process.env.SystemRoot, 'System32', 'taskkill.exe'), ['/PID', String(ids.child), '/T', '/F']).code);
    say(`${how}: time`, Math.round(performance.now() - from));
    await sleep(1_000);
    say(how, { child: alive(ids.child), grandchild: alive(ids.grandchild) });
    parent.kill('SIGKILL');
    for (const id of Object.values(ids)) { try { process.kill(id, 'SIGKILL'); } catch { /* it had ended */ } }
    await sleep(500);
  }
} else {
  if (role === 'parent') start('child', base);
  if (role === 'child') { writeFileSync(join(base, 'child'), String(process.pid)); start('grandchild', base); }
  if (role === 'grandchild') writeFileSync(join(base, 'grandchild'), String(process.pid));
  setTimeout(() => undefined, 60_000);
}
