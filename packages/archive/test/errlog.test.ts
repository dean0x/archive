import { existsSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, ok, parseProject } from '@internal/contract';
import { expect, it } from 'vitest';
import { initializedRoot, OTHER_ID, PROJECT_ID, unwrap } from '../../../tests/helpers/archive-project.js';
import { archivePath } from '../src/guards.js';
import { ERROR_LOG_CAP, logError, readErrorLog } from '../src/errlog.js';
import { checkActiveProject } from '../src/project.js';

it('stores only a known code and parsed metadata, never extra values', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const invalid = parseProject({ ignored: 'raw content' });
  if (invalid.ok) return;
  const input = { code: invalid.error.code, sessionId: PROJECT_ID, seq: 1, message: 'raw content' };
  expect(logError(p, input)).toEqual(ok(undefined));
  expect(readFileSync(join(root, archivePath(NAMES.errorLog)), 'utf8')).toBe(
    `${JSON.stringify({ code: invalid.error.code, sessionId: PROJECT_ID, seq: 1 })}\n`,
  );
  expect(logError(p, { ...input, sessionId: 'raw content' })).toMatchObject({ error: { code: 'BAD_INPUT' } });
});

it('writes nothing without an active project and never follows a log link', () => {
  const root = initializedRoot(true);
  const p = unwrap(checkActiveProject(root));
  const log = join(root, archivePath(NAMES.errorLog));
  writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), OTHER_ID);
  expect(logError(p, { code: 'IO_ERROR' })).toMatchObject({ error: { code: 'NOT_ACTIVE' } });
  expect(existsSync(log)).toBe(false);
  writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), PROJECT_ID);
  symlinkSync(join(root, NAMES.gitDir, NAMES.anchor), log);
  expect(logError(p, { code: 'IO_ERROR' })).toMatchObject({ error: { code: 'UNTRUSTED_FILE' } });
});

it('keeps prior code lines but does not copy unknown data into a replacement log', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const log = join(root, archivePath(NAMES.errorLog));
  expect(logError(p, { code: 'IO_ERROR' })).toEqual(ok(undefined));
  expect(logError(p, { code: 'BAD_INPUT' })).toEqual(ok(undefined));
  expect(readFileSync(log, 'utf8')).toBe('{"code":"IO_ERROR"}\n{"code":"BAD_INPUT"}\n');
  const unexpected = '{"code":"IO_ERROR","extra":"fixture"}\n';
  writeFileSync(log, unexpected);
  expect(logError(p, { code: 'IO_ERROR' })).toMatchObject({ error: { code: 'IO_ERROR' } });
  expect(readFileSync(log, 'utf8')).toBe(unexpected);
});

it('keeps the newest complete lines when the next line would exceed the cap', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const log = join(root, archivePath(NAMES.errorLog));
  const old = '{"code":"GIT_FAILED"}\n';
  const next = `${JSON.stringify({ code: 'NOT_ACTIVE', sessionId: PROJECT_ID })}\n`;
  writeFileSync(log, old.repeat(Math.floor(ERROR_LOG_CAP / old.length)), { mode: 0o600 });
  expect(logError(p, { code: 'NOT_ACTIVE', sessionId: PROJECT_ID })).toEqual(ok(undefined));
  expect(readFileSync(log, 'utf8') === old.repeat(Math.floor((ERROR_LOG_CAP - next.length) / old.length)) + next).toBe(true);
});

it('counts known lines and reports the last code and session, not its seq', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  expect(readErrorLog(p)).toEqual({ lines: 0, last: null });
  expect(logError(p, { code: 'IO_ERROR' })).toEqual(ok(undefined));
  expect(logError(p, { code: 'NOT_ACTIVE', sessionId: PROJECT_ID, seq: 2 })).toEqual(ok(undefined));
  expect(readErrorLog(p)).toEqual({ lines: 2, last: { code: 'NOT_ACTIVE', sessionId: PROJECT_ID } });
});

it.each(['{"code":"IO_ERROR","extra":"fixture"}\n', '{"code":"BAD_INPUT"}', 'x'.repeat(ERROR_LOG_CAP + 1)])(
  'reports an unreadable log without repair (case %#)', text => {
    const root = initializedRoot();
    const p = unwrap(checkActiveProject(root));
    const log = join(root, archivePath(NAMES.errorLog));
    const bytes = `{"code":"IO_ERROR"}\n${text}`;
    writeFileSync(log, bytes, { mode: 0o600 });
    expect(readErrorLog(p)).toBe('unreadable');
    expect(readFileSync(log, 'utf8') === bytes).toBe(true);
  },
);

it('does not grow a capped log', () => {
  const root = initializedRoot();
  const p = unwrap(checkActiveProject(root));
  const log = join(root, archivePath(NAMES.errorLog));
  writeFileSync(log, Buffer.alloc(ERROR_LOG_CAP), { mode: 0o600 });
  expect(logError(p, { code: 'IO_ERROR' })).toEqual(ok(undefined));
  expect(statSync(log).size).toBe(ERROR_LOG_CAP);
});
