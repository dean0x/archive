import { chmodSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok, parseStagingName } from '@internal/contract';
import type { ArchiveEvent, ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { archivePath } from '../src/guards.js';
import { checkActiveProject } from '../src/project.js';
import { scanEvents } from '../src/store/jsonl.js';
import { indexPath, indexStagingPath, sessionPaths } from '../src/store/paths.js';

const ID = 'f7347f14-76b7-40cb-91da-193301d6afe9';
const START = '2026-01-31T23:59:59.999Z';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

function event(seq: number, text = 'fixture'): ArchiveEvent {
  return {
    seq, ts: START, text, kind: 'user', agent: 'main', tool: null, tool_use_id: null,
    head: null, truncated: false, redactions: 0, source_uid: `${ID}:${seq - 1}`,
  };
}

function placeEvents(text: string | Uint8Array): string {
  const dir = archivePath(join(NAMES.sessionsDir, '2026', '01'));
  mkdirSync(join(p.root, dir), { recursive: true, mode: 0o700 });
  const path = join(p.root, dir, `${ID}${NAMES.jsonlSuffix}`);
  writeFileSync(path, text, { mode: 0o600 });
  return path;
}

function events() {
  const seen: ArchiveEvent[] = [];
  const result = scanEvents(p, ID, 2026, 1, value => { seen.push(value); return ok(true); });
  return result.ok ? ok(seen) : result;
}

it('forms root-relative record paths from a session id and numeric date', () => {
  const dir = archivePath(join(NAMES.sessionsDir, '2026', '01'));
  expect(sessionPaths(ID, 2026, 1)).toEqual(ok({
    dir, header: join(dir, `${ID}${NAMES.jsonSuffix}`),
    events: join(dir, `${ID}${NAMES.jsonlSuffix}`), source: join(dir, `${ID}${NAMES.sourceSuffix}`),
  }));
});

it.each(['../outside', `${ID}\n`, ID.toUpperCase()])('refuses a non-canonical session id', id => {
  expect(sessionPaths(id, 2026, 1)).toEqual(err('BAD_INPUT'));
});

it.each([[2026, 0], [2026, 13], [2026.5, 1], [10_000, 1]])('refuses an invalid year or month', (year, month) => {
  expect(sessionPaths(ID, year, month)).toEqual(err('BAD_INPUT'));
});

it('forms index and staging paths from a generation number', () => {
  expect(indexPath(12)).toEqual(ok(archivePath(`${NAMES.indexPrefix}12${NAMES.databaseSuffix}`)));
  const stage = unwrap(indexStagingPath(12));
  const base = `${NAMES.indexPrefix}12`;
  expect(stage).toMatch(new RegExp(`^${archivePath(base)}\\.[0-9]+\\.[0-9a-f]+\\.tmp$`));
  expect(parseStagingName(stage.split('/').at(-1)).ok).toBe(true);
});

it.each([-1, 1.5, Infinity, Number.MAX_SAFE_INTEGER + 1])('refuses an invalid index generation', generation => {
  expect(indexPath(generation)).toEqual(err('BAD_INPUT'));
  expect(indexStagingPath(generation)).toEqual(err('BAD_INPUT'));
});

it('reads only lines with a final newline and leaves the file unchanged', () => {
  const body = `${JSON.stringify(event(1))}\n${JSON.stringify(event(2))}`;
  const path = placeEvents(body);
  expect(events()).toEqual(ok([event(1)]));
  expect(readFileSync(path, 'utf8')).toBe(body);
});

it('keeps a UTF-8 character that crosses a read block', () => {
  const text = 'a'.repeat(8_000 - 1) + '雪';
  const line = JSON.stringify(event(1, text));
  const padding = 64 * 1024 - Buffer.byteLength(line.slice(0, line.indexOf('雪'))) - 1;
  placeEvents(`${' '.repeat(padding)}${line}\n`);
  expect(events()).toEqual(ok([event(1, text)]));
});

it('ignores a long incomplete tail but refuses a long complete line', () => {
  const body = `${JSON.stringify(event(1))}\n${'x'.repeat(256 * 1024 + 1)}`;
  placeEvents(body);
  expect(events()).toEqual(ok([event(1)]));
  placeEvents(`${body}\n`);
  expect(events()).toEqual(err('INPUT_TOO_LARGE'));
});

it.each(['{', '', JSON.stringify({ ...event(1), kind: 'unknown' }), JSON.stringify(event(2))])(
  'refuses a complete event line that does not match the record', line => {
    placeEvents(`${line}\n`);
    expect(events()).toEqual(err('IO_ERROR'));
  },
);

it('refuses a record line with malformed UTF-8', () => {
  const bytes = Buffer.from(`${JSON.stringify(event(1))}\n`);
  bytes[bytes.indexOf('fixture')] = 0xff;
  placeEvents(bytes);
  expect(events()).toEqual(err('IO_ERROR'));
});

it('stops an event scan at the visitor limit', () => {
  placeEvents(`${JSON.stringify(event(1))}\n{\n`);
  const seen: ArchiveEvent[] = [];
  expect(scanEvents(p, ID, 2026, 1, value => { seen.push(value); return ok(false); })).toEqual(ok(undefined));
  expect(seen).toEqual([event(1)]);
});

it('refuses an event file with the wrong mode', () => {
  chmodSync(placeEvents(`${JSON.stringify(event(1))}\n`), 0o644);
  expect(events()).toEqual(err('UNTRUSTED_FILE'));
});

it('refuses a link in the path to an events file', () => {
  symlinkSync(p.root, join(p.root, archivePath(NAMES.sessionsDir)));
  expect(events()).toEqual(err('UNTRUSTED_FILE'));
});
