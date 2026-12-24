import { chmodSync, linkSync, mkdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { hasConsentMark, readConsent, writeConsentMark } from '../src/capture/consent.js';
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
const AT = '2026-01-01T00:00:00.000Z';
const row = { state: 'on', id: FIRST, at: AT };
const file = (projects: object = { [key]: row }) => JSON.stringify({ v: 1, all: true, bundle: '1.0.0', projects });

it.each([undefined, 'bad', '2026-01-01T00:00:00Z', '2026-01-01T01:00:00.000+01:00', '2026-02-30T00:00:00.000Z', '9999-01-01T00:00:00.000Z'])('refuses the project with at=%s', at => {
  put(file({ [key]: { ...row, at } }));
  expect(readConsent(p, path)?.id).toBeNull();
});

it('refuses the entire file if another project has a bad time', () => {
  put(file({ [key]: row, '/other/.git': { ...row, state: 'off', at: 'bad' } }));
  expect(readConsent(p, path)?.id).toBeNull();
});

it('applies the future time check only to the selected project', () => {
  put(file({ [key]: row, '/other/.git': { ...row, at: '9999-01-01T00:00:00.000Z' } }));
  expect(readConsent(p, path)).toMatchObject({ id: FIRST, at: AT });
});

it('does not accept duplicate at keys', () => {
  put(file().replace(`"at":"${AT}"`, `"at":"${AT}","at":"${AT}"`));
  expect(readConsent(p, path)?.id).toBeNull();
});

it('does not keep consent current when its time changes but its id does not', () => {
  put(file());
  const consent = readConsent(p, path);
  expect(consent?.isCurrent()).toBe(true);
  put(file({ [key]: { ...row, at: '2026-02-01T00:00:00.000Z' } }));
  expect(consent?.isCurrent()).toBe(false);
});

it('requires the project entry, regardless of the global switch', () => {
  put(file({}));
  expect(readConsent(p, path)?.id).toBeNull();
  put(file().replace('"all":true', '"all":false'));
  expect(readConsent(p, path)?.id).toBe(FIRST);
});

it.each(['off', 'no', 'unknown'])('refuses a project with state %s', state => {
  put(file({ [key]: { ...row, state } }));
  expect(readConsent(p, path)?.id).toBeNull();
});

it.each(['wrong version', 'unexpected key', 'duplicate project', 'duplicate state', 'bad id', 'large file'])('refuses %s', kind => {
  const entry = JSON.stringify(row);
  const good = file();
  const variant = {
    'wrong version': good.replace('"v":1', '"v":2'),
    'unexpected key': file({ [key]: { ...row, other: true } }),
    'duplicate project': good.replace(entry, `${entry},${JSON.stringify(key)}:${entry}`),
    'duplicate state': good.replace('"state":"on"', '"state":"off","st\\u0061te":"on"'),
    'bad id': file({ [key]: { ...row, id: `${FIRST}\n` } }),
    'large file': good + ' '.repeat(256 * 1024),
  }[kind];
  if (variant === undefined) return expect.unreachable();
  put(variant);
  expect(readConsent(p, path)?.id).toBeNull();
});

it('refuses an absolute key that does not name the real Git common folder', () => {
  put(file({ [p.root]: row }));
  expect(readConsent(p, path)?.id).toBeNull();
});

it('does not grant consent to a folder without Git', () => {
  const plain = unwrap(checkActiveProject(initializedRoot()));
  try {
    put(file({ [plain.root]: row }));
    expect(readConsent(plain, path)?.id).toBeNull();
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
  expect(readConsent(p, path)?.id).toBeNull();
});

it('writes a complete private mark and never replaces it', () => {
  expect(writeConsentMark(p, SESSION, FIRST)).toEqual(ok(undefined));
  const mark = storePath(p, join(archivePath(NAMES.marksDir), SESSION));
  const before = statSync(mark);
  expect(writeConsentMark(p, SESSION, NEXT)).toEqual(err('UNTRUSTED_FILE'));
  expect(readFileSync(mark, 'utf8')).toBe(`${FIRST}\n`);
  expect(statSync(mark)).toMatchObject({ ino: before.ino, nlink: 1 });
  expect(before.mode & 0o777).toBe(0o600);
});

it('does not read an incomplete or linked mark as valid', () => {
  expect(writeConsentMark(p, SESSION, FIRST)).toEqual(ok(undefined));
  const mark = storePath(p, join(archivePath(NAMES.marksDir), SESSION));
  linkSync(mark, join(p.root, 'fixture-other'));
  expect(hasConsentMark(p, SESSION, FIRST)).toBe(false);
  rmSync(join(p.root, 'fixture-other'));
  writeFileSync(mark, FIRST);
  expect(hasConsentMark(p, SESSION, FIRST)).toBe(false);
});
