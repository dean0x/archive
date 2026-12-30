import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../src/core/install.js';
import { RUNNER_RECORD_NAME, encodeRunnerRecord, parseRunnerRecord } from '../src/core/runner-record.js';
import type { RunnerRecord } from '../src/core/runner-record.js';
import { archive } from '../src/shell/ports.js';
import { readRunnerState } from '../src/shell/runner-choice.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import { createTestProject, useHomeTrap } from './fixtures/env.js';
import type { TestProject } from './fixtures/env.js';

useHomeTrap();

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
const wireOf = (record: RunnerRecord): unknown => JSON.parse(new TextDecoder().decode(encodeRunnerRecord(record)));

const PROGRAM = { path: '/opt/tool/codex', dev: '16777230', ino: '123456' } as const;
const FIXED: RunnerRecord = { kind: 'fixed', agent: 'codex', ...PROGRAM };
const OPEN: RunnerRecord = { kind: 'open', names: ['claude-code', 'codex'] };

describe('the second record', () => {
  it('lies next to the git anchor under its own name', () => {
    expect(RUNNER_RECORD_NAME).toBe(`${NAMES.anchorPrefix}curation-runner`);
  });

  it.each<[string, RunnerRecord, Record<string, unknown>]>([
    ['a fixed runner', FIXED, { v: 1, agent: 'codex', ...PROGRAM }],
    ['a fixed runner behind a link', { kind: 'fixed', agent: 'codex', ...PROGRAM, launcher: '/opt/bin/codex' },
      { v: 1, agent: 'codex', ...PROGRAM, launcher: '/opt/bin/codex' }],
    ['a fixed runner with a provider', { kind: 'fixed', agent: 'pi', ...PROGRAM, provider: 'local-model' },
      { v: 1, agent: 'pi', ...PROGRAM, provider: 'local-model' }],
    ['an open choice', OPEN, { v: 1, names: ['claude-code', 'codex'] }],
    ['one name', { kind: 'open', names: ['claude-code'] }, { v: 1, names: ['claude-code'] }],
    ['three names in their order', { kind: 'open', names: ['pi', 'codex', 'claude-code'] },
      { v: 1, names: ['pi', 'codex', 'claude-code'] }],
  ])('writes %s with exact keys and reads it back', (_title, record, wire) => {
    expect(wireOf(record)).toEqual(wire);
    expect(parseRunnerRecord(encodeRunnerRecord(record))).toEqual(ok(record));
  });

  const fixed = '"v":1,"agent":"codex","path":"/a/b","dev":"1","ino":"2"';
  it.each([
    ['text that is not JSON', 'not json'],
    ['an array', '[]'],
    ['null', 'null'],
    ['no version', '{"agent":"codex","path":"/a/b","dev":"1","ino":"2"}'],
    ['another version', '{"v":2,"agent":"codex","path":"/a/b","dev":"1","ino":"2"}'],
    ['no agent', '{"v":1,"path":"/a/b","dev":"1","ino":"2"}'],
    ['no path', '{"v":1,"agent":"codex","dev":"1","ino":"2"}'],
    ['no device', '{"v":1,"agent":"codex","path":"/a/b","ino":"2"}'],
    ['no inode', '{"v":1,"agent":"codex","path":"/a/b","dev":"1"}'],
    ['an extra key', `{${fixed},"x":1}`],
    ['Claude Code as the agent', '{"v":1,"agent":"claude-code","path":"/a/b","dev":"1","ino":"2"}'],
    ['an unknown agent', '{"v":1,"agent":"other","path":"/a/b","dev":"1","ino":"2"}'],
    ['a relative path', '{"v":1,"agent":"codex","path":"a/b","dev":"1","ino":"2"}'],
    ['a number for the device', '{"v":1,"agent":"codex","path":"/a/b","dev":1,"ino":"2"}'],
    ['a relative launcher', `{${fixed},"launcher":"bin/codex"}`],
    ['a null launcher', `{${fixed},"launcher":null}`],
    ['a provider that is a flag', `{${fixed},"provider":"--flag"}`],
    ['a null provider', `{${fixed},"provider":null}`],
    ['both forms', `{${fixed},"names":["codex"]}`],
    ['an open form with no version', '{"names":["codex"]}'],
    ['an open form of another version', '{"v":2,"names":["codex"]}'],
    ['an open form with an extra key', '{"v":1,"names":["codex"],"x":1}'],
    ['no name', '{"v":1,"names":[]}'],
    ['four names', '{"v":1,"names":["claude-code","codex","pi","codex"]}'],
    ['the same name twice', '{"v":1,"names":["codex","codex"]}'],
    ['an unknown name', '{"v":1,"names":["other"]}'],
    ['a name that is no text', '{"v":1,"names":[1]}'],
    ['names that are no list', '{"v":1,"names":"codex"}'],
  ])('parses no record with %s', (_title, text) => {
    expect(parseRunnerRecord(bytes(text))).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });

  it('parses no record that is not UTF-8', () => {
    expect(parseRunnerRecord(Uint8Array.of(0xff, 0xfe))).toMatchObject({ ok: false, error: { code: 'UNTRUSTED_FILE' } });
  });
});

// ---- the state of a project ----

const CLAUDE_RECORD = encodeInstallRecord({ path: '/opt/tool/claude', dev: '1', ino: '2' });

interface Records {
  readonly second?: RunnerRecord | 'damaged';
  readonly claude?: boolean | 'damaged';
}

function arrange({ second, claude }: Records): TestProject {
  const made = createTestProject();
  if (second !== undefined) {
    unwrap(archive.writeAnchorSibling(made.project, RUNNER_RECORD_NAME, second === 'damaged' ? bytes('{') : encodeRunnerRecord(second)));
  }
  if (claude === true || claude === 'damaged') {
    unwrap(archive.writeAnchorSibling(made.project, INSTALL_RECORD_NAME, claude === true ? CLAUDE_RECORD : bytes('{')));
  }
  return made;
}

/** A reference to the same project after its record says that it is managed. */
function managedRef({ root }: TestProject): ProjectRef {
  const path = join(root, NAMES.dataDir, NAMES.project);
  writeFileSync(path, JSON.stringify({ ...JSON.parse(readFileSync(path, 'utf8')) as object, managed: true }));
  return unwrap(archive.checkActiveProject(root));
}

const FIXED_CODEX = ok({ kind: 'fixed', agent: 'codex', record: FIXED });
const FIXED_CLAUDE = ok({ kind: 'fixed', agent: 'claude-code' });
const NONE = ok({ kind: 'none' });
const OPEN_BOTH = ok({ kind: 'open', names: ['claude-code', 'codex'] });
const OPEN_CLAUDE = ok({ kind: 'open', names: ['claude-code'] });

describe('the runner of a project', () => {
  it.each<[string, Records, unknown, unknown]>([
    ['fixed and no record of Claude Code', { second: FIXED }, FIXED_CODEX, NONE],
    ['fixed and a record of Claude Code', { second: FIXED, claude: true }, FIXED_CODEX, NONE],
    ['fixed and a damaged record of Claude Code', { second: FIXED, claude: 'damaged' }, FIXED_CODEX, NONE],
    ['open and a record of Claude Code', { second: OPEN, claude: true }, FIXED_CLAUDE, FIXED_CLAUDE],
    ['open and no record of Claude Code', { second: OPEN }, OPEN_BOTH, OPEN_CLAUDE],
    ['open with no name of Claude Code', { second: { kind: 'open', names: ['codex'] } }, ok({ kind: 'open', names: ['codex'] }), NONE],
    ['only the record of Claude Code', { claude: true }, FIXED_CLAUDE, FIXED_CLAUDE],
    ['only a damaged record of Claude Code', { claude: 'damaged' }, FIXED_CLAUDE, FIXED_CLAUDE],
    ['no record', {}, NONE, NONE],
  ])('is read from the records: %s', (_title, records, alone, managed) => {
    const made = arrange(records);

    expect(readRunnerState(made.project, archive)).toEqual(alone);
    expect(readRunnerState(managedRef(made), archive)).toEqual(managed);
  });

  it.each<[string, Records]>([
    ['with no record of Claude Code', { second: 'damaged' }],
    ['next to a record of Claude Code', { second: 'damaged', claude: true }],
  ])('gives the error of a damaged second record %s, and never another runner', (_title, records) => {
    const made = arrange(records);
    const failed = { ok: false, error: expect.objectContaining({ code: 'UNTRUSTED_FILE' }) };

    expect(readRunnerState(made.project, archive)).toEqual(failed);
    expect(readRunnerState(managedRef(made), archive)).toEqual(failed);
  });

  it('gives the error of a second record that the archive refuses', () => {
    const made = arrange({ claude: true });
    const refusing = {
      readAnchorSibling: (p: ProjectRef, name: string) => (name === RUNNER_RECORD_NAME
        ? err('IO_ERROR')
        : archive.readAnchorSibling(p, name)),
    };

    expect(readRunnerState(made.project, refusing)).toMatchObject({ ok: false, error: { code: 'IO_ERROR' } });
  });
});
