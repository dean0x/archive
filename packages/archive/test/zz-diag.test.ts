import { closeSync, fstatSync, openSync, opendirSync, readdirSync, writeSync, mkdtempSync, existsSync } from 'node:fs';
import { release, tmpdir, platform } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { it } from 'vitest';
import { createPrivate, descriptorStat, inspectPrivate, openFileDescriptors } from '../src/fsx.js';

const log = (label: string, value: unknown) => {
  writeSync(2, `DIAG ${label}: ${JSON.stringify(value, (_k, v) => typeof v === 'bigint' ? `${v}n` : v)}\n`);
};
const raw = (cause: unknown) => {
  const c = cause as { code?: unknown; errno?: unknown; syscall?: unknown; message?: unknown };
  return { code: c.code, errno: c.errno, syscall: c.syscall, message: c.message };
};

it('diag', () => {
  log('env', { platform: platform(), release: release(), node: process.version, arch: process.arch, tmp: tmpdir(), uid: process.getuid?.(), umask: process.umask().toString(8) });
  // raw /dev/fd listing
  try {
    const names = readdirSync('/dev/fd');
    log('readdir /dev/fd', { count: names.length, first: names.slice(0, 40), last: names.slice(-5) });
  } catch (c) { log('readdir /dev/fd ERR', raw(c)); }
  try {
    const dir = opendirSync('/dev/fd');
    const names: string[] = [];
    let e;
    try { while ((e = dir.readSync()) !== null) { names.push(e.name); if (names.length > 100000) break; } } catch (c) { log('opendir read ERR', { ...raw(c), after: names.length }); }
    dir.closeSync();
    log('opendir /dev/fd', { count: names.length, nonNumeric: names.filter(n => !/^\d{1,10}$/.test(n)).slice(0, 10) });
    const bad: unknown[] = [];
    const kinds: Record<string, number> = {};
    for (const n of names) {
      try {
        const s = fstatSync(Number(n), { bigint: true });
        const k = s.isFile() ? 'file' : s.isDirectory() ? 'dir' : s.isFIFO() ? 'fifo' : s.isSocket() ? 'sock' : s.isCharacterDevice() ? 'chr' : 'other';
        kinds[k] = (kinds[k] ?? 0) + 1;
      } catch (c) { if (bad.length < 40) bad.push({ fd: n, ...raw(c) }); }
    }
    log('fstat kinds', kinds);
    log('fstat errors', bad);
  } catch (c) { log('opendir /dev/fd ERR', raw(c)); }
  log('openFileDescriptors', (() => { const r = openFileDescriptors(); return r.ok ? { ok: true, size: r.value.size } : r; })());

  // lock-file steps
  const dir = mkdtempSync(join(tmpdir(), 'diag-'));
  const path = join(dir, 'lock');
  log('inspect missing', inspectPrivate(path, 'file'));
  log('createPrivate', createPrivate(path, ''));
  const st = inspectPrivate(path, 'file');
  log('inspect after', st.ok ? { ok: true, size: st.value?.size, mode: st.value?.mode.toString(8), nlink: st.value?.nlink, ino: st.value?.ino } : st);
  if (!st.ok || st.value === undefined) return;
  const before = openFileDescriptors();
  log('before fds', before.ok ? before.value.size : before);
  let db: DatabaseSync;
  try { db = new DatabaseSync(path, { timeout: 0, allowExtension: false }); log('sqlite open', 'ok'); } catch (c) { log('sqlite open ERR', raw(c)); return; }
  try {
    const after = openFileDescriptors();
    log('after fds', after.ok ? after.value.size : after);
    if (after.ok && before.ok) {
      const added: unknown[] = [];
      for (const [fd, stat] of after.value) {
        const prior = before.value.get(fd);
        if (prior === undefined || prior.dev !== stat.dev || prior.ino !== stat.ino) added.push({ fd, dev: stat.dev, ino: stat.ino });
      }
      log('added fds', added);
      log('expected', { dev: st.value.dev, ino: st.value.ino });
    }
    db.exec('BEGIN EXCLUSIVE');
    log('begin', 'ok');
    log('journal', db.prepare('PRAGMA journal_mode').get());
    const after2 = inspectPrivate(path, 'file');
    log('inspect after begin', after2.ok ? { size: after2.value?.size, mode: after2.value?.mode.toString(8) } : after2);
    log('descriptorStat(3..20)', Array.from({ length: 18 }, (_, i) => { const r = descriptorStat(i + 3); return r.ok ? 'ok' : r.error.code; }));
    db.exec('ROLLBACK');
    log('rollback', 'ok');
  } catch (c) { log('txn ERR', raw(c)); } finally { try { db.close(); } catch (c) { log('close ERR', raw(c)); } }
  log('exists', existsSync(path));
  void openSync; void closeSync;
});
