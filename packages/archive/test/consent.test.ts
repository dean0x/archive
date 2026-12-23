import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { consentId, hasConsentMark, writeConsentMark } from '../src/capture/consent.js';
import { archivePath, storePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';

const FIRST = 'a'.repeat(32);
const NEXT = 'b'.repeat(32);
let p: ProjectRef;
let path: string;
let key: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot(true)));
  path = join(p.root, 'fixture-consent.json');
  key = join(p.root, NAMES.gitDir);
});
afterEach(() => rmSync(p.root, { recursive: true }));

const put = (text: string) => writeFileSync(path, text, { mode: 0o600 });
const file = (projects: object = { [key]: { state: 'on', id: FIRST } }) => JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects });

it('requires the project entry, regardless of the global switch', () => {
  put(file({}));
  expect(consentId(p, path)).toBeNull();
  put(file().replace('"all":true', '"all":false'));
  expect(consentId(p, path)).toBe(FIRST);
});

it.each(['off', 'no', 'unknown'])('refuses a project with state %s', state => {
  put(file({ [key]: { state, id: FIRST } }));
  expect(consentId(p, path)).toBeNull();
});

it.each(['wrong version', 'unexpected key', 'duplicate project', 'duplicate state', 'bad id', 'large file'])('refuses %s', kind => {
  const row = JSON.stringify({ state: 'on', id: FIRST });
  const good = file();
  const variant = {
    'wrong version': good.replace('"v":1', '"v":2'),
    'unexpected key': file({ [key]: { state: 'on', id: FIRST, other: true } }),
    'duplicate project': good.replace(row, `${row},${JSON.stringify(key)}:${row}`),
    'duplicate state': good.replace('"state":"on"', '"state":"off","st\\u0061te":"on"'),
    'bad id': file({ [key]: { state: 'on', id: `${FIRST}\n` } }),
    'large file': good + ' '.repeat(256 * 1024),
  }[kind];
  if (variant === undefined) return expect.unreachable();
  put(variant);
  expect(consentId(p, path)).toBeNull();
});

it('refuses an absolute key that does not name the real Git common folder', () => {
  put(file({ [p.root]: { state: 'on', id: FIRST } }));
  expect(consentId(p, path)).toBeNull();
});

it('does not grant consent to a folder without Git', () => {
  const plain = unwrap(checkActiveProject(initializedRoot()));
  try {
    put(file({ [plain.root]: { state: 'on', id: FIRST } }));
    expect(consentId(plain, path)).toBeNull();
  } finally {
    rmSync(plain.root, { recursive: true });
  }
});

it.each(['mode', 'hard link', 'symbolic link', 'directory'])('refuses a consent path with a bad %s', kind => {
  put(file());
  const other = join(p.root, 'fixture-other');
  if (kind === 'mode') chmodSync(path, 0o644);
  else if (kind === 'hard link') linkSync(path, other);
  else if (kind === 'symbolic link') {
    writeFileSync(other, file(), { mode: 0o600 });
    rmSync(path);
    symlinkSync(other, path);
  } else {
    rmSync(path);
    mkdirSync(path, { mode: 0o700 });
  }
  expect(consentId(p, path)).toBeNull();
});

it('writes a complete private mark and never replaces it', async () => {
  expect(await writeConsentMark(p, SESSION, FIRST)).toBe(true);
  const mark = storePath(p, join(archivePath(NAMES.marksDir), SESSION));
  const before = statSync(mark);
  expect(await writeConsentMark(p, SESSION, NEXT)).toBe(false);
  expect(readFileSync(mark, 'utf8')).toBe(`${FIRST}\n`);
  expect(statSync(mark)).toMatchObject({ ino: before.ino, nlink: 1 });
  expect(before.mode & 0o777).toBe(0o600);
});

it('does not read an incomplete or linked mark as valid', async () => {
  expect(await writeConsentMark(p, SESSION, FIRST)).toBe(true);
  const mark = storePath(p, join(archivePath(NAMES.marksDir), SESSION));
  linkSync(mark, join(p.root, 'fixture-other'));
  expect(hasConsentMark(p, SESSION, FIRST)).toBe(false);
  rmSync(join(p.root, 'fixture-other'));
  writeFileSync(mark, FIRST);
  expect(hasConsentMark(p, SESSION, FIRST)).toBe(false);
});
