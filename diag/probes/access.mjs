// Who may read a folder: the form of the lists, what new files get, and what each command costs.
import { lstatSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { attempt, clean, folder, icacls, list, run, say, sleep, times, userId, whoami, word } from './lib.mjs';

const user = userId();
const SYSTEM = 'S-1-5-18';
const grant = path => icacls(path, '/inheritance:r', '/grant:r', `*${SYSTEM}:(OI)(CI)F`, `*${user}:(OI)(CI)F`, '/q');

say('node', `${process.version} ${process.arch}`);
say('id form', { exit: whoami().code, parts: user?.split('-').length, last: user?.endsWith('-500') ? '500' : 'other' });
say('time id', times(10, whoami));

const places = { temp: join(tmpdir(), 'x1'), c: 'C:\\x1', d: 'D:\\x1' };
for (const [name, path] of Object.entries(places)) say(`default list ${name}`, list(folder(path)));

// The store: a folder of its own, then the files.
const repo = folder('C:\\x1\\repo\\.git');
const temp = join(repo, '.tmp-1');
mkdirSync(temp);
const first = grant(temp);
say('set list', { exit: first.code, ms: Math.round(first.ms), text: clean(first.text) });
say('list after set', list(temp));
mkdirSync(join(temp, 'a', 'b'), { recursive: true });
writeFileSync(join(temp, 'a', 'b', 'f.txt'), 'made-up');
say('new folder in it', list(join(temp, 'a')));
say('new file in it', list(join(temp, 'a', 'b', 'f.txt')));
renameSync(temp, join(repo, 'store'));
const store = join(repo, 'store');
say('list after the folder moved', list(store));
say('file after the folder moved', list(join(store, 'a', 'b', 'f.txt')));
writeFileSync(join(store, 't.tmp'), '1');
renameSync(join(store, 't.tmp'), join(store, 'a', 'b', 'f.txt'));
say('file after a replace', list(join(store, 'a', 'b', 'f.txt')));
say('time set again', times(10, () => grant(store)));
say('time read', times(10, () => list(store)));
say('set twice is equal', (() => { const a = list(store); grant(store); return a === list(store); })());

// A file that moves in from outside keeps its list.
writeFileSync('C:\\x1\\out.txt', '1');
renameSync('C:\\x1\\out.txt', join(store, 'moved.txt'));
say('file moved in', list(join(store, 'moved.txt')));

// An existing folder with its own lists below.
const old = folder('C:\\x1\\old');
mkdirSync(join(old, 'sub'));
writeFileSync(join(old, 'sub', 'plain.txt'), '1');
writeFileSync(join(old, 'sub', 'wide.txt'), '1');
icacls(join(old, 'sub', 'wide.txt'), '/grant', '*S-1-1-0:R', '/q');
const away = folder('C:\\x1\\away');
writeFileSync(join(away, 'f.txt'), '1');
icacls(away, '/grant', '*S-1-1-0:(OI)(CI)R', '/q');
const before = list(away);
symlinkSync(away, join(old, 'sub', 'junction'), 'junction');
grant(old);
say('old: plain file after set', list(join(old, 'sub', 'plain.txt')));
say('old: file with an entry of its own after set', list(join(old, 'sub', 'wide.txt')));
const reset = icacls(join(old, '*'), '/reset', '/T', '/C', '/L', '/q');
say('reset below', { exit: reset.code, ms: Math.round(reset.ms), text: clean(reset.text) });
say('old: file with an entry of its own after reset', list(join(old, 'sub', 'wide.txt')));
say('old: top after reset', list(old));
say('target of the junction is equal after reset', before === list(away));
say('junction in old', list(join(old, 'sub', 'junction')));
say('lstat of a junction', (() => { const s = lstatSync(join(old, 'sub', 'junction')); return { link: s.isSymbolicLink(), folder: s.isDirectory() }; })());

// The owner.
const owner = icacls(store, '/setowner', `*${user}`, '/T', '/C', '/L', '/q');
say('set owner', { exit: owner.code, ms: Math.round(owner.ms), text: clean(owner.text) });

// Many files.
const many = folder('C:\\x1\\many');
for (let n = 0; n < 2_000; n += 1) writeFileSync(join(many, `f${n}`), '1');
say('time set with 2,000 files', Math.round(grant(many).ms));
say('time reset with 2,000 files', Math.round(icacls(join(many, '*'), '/reset', '/T', '/C', '/L', '/q').ms));

// Names with characters that other programs read as a pattern, and a long path.
const odd = folder("C:\\x1\\a b & (c) ü 'd' [e]");
say('odd name', { exit: grant(odd).code, list: list(odd) });
const long = `C:\\x1\\${'n'.repeat(120)}\\${'m'.repeat(120)}\\store`;
say('long path', attempt(() => { mkdirSync(long, { recursive: true }); return { exit: grant(long).code, list: list(long) }; }));
say('long path with the long form', { exit: grant(`\\\\?\\${long}`).code, list: list(`\\\\?\\${long}`) });

// A disk with no lists.
writeFileSync('C:\\x1\\disk.txt', ['create vdisk file="C:\\x1\\x.vhdx" maximum=300 type=expandable', 'attach vdisk', 'convert mbr', 'create partition primary', 'format fs=exfat quick label=probe', 'assign letter=X', ''].join('\r\n'));
const disk = run(join(process.env.SystemRoot, 'System32', 'diskpart.exe'), ['/s', 'C:\\x1\\disk.txt'], { timeout: 120_000 });
await sleep(3_000);
const exfat = attempt(() => { mkdirSync('X:\\store'); writeFileSync('X:\\store\\f', '1'); });
if (!exfat.ok) say('exFAT', `no disk: ${clean(disk.text).slice(-200)}`);
else {
  const set = grant('X:\\store');
  say('exFAT set', { exit: set.code, text: clean(set.text) });
  say('exFAT read', list('X:\\store'));
}

// A share of this computer.
say('share read', list('\\\\localhost\\C$\\x1\\repo\\.git\\store'));
say('file is there', word(attempt(() => readFileSync(join(store, 'a', 'b', 'f.txt')))));
