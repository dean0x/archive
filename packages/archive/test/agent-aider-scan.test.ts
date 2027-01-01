import { rmSync } from 'node:fs';
import { homedir } from 'node:os';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AIDER_TIME, HISTORY_FILE, aiderAnswer, aiderCommand, aiderNotice, aiderPrompt, aiderSession, aiderStart, aiderTokens,
  aiderTurn, writeHistory,
} from '../../../tests/helpers/agent-aider.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { eventsFileText } from '../../../tests/helpers/session-capture.js';
import { inProcessRunner } from '../../../tests/helpers/transcript.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import { coverNewAgents } from '../src/agents/decision.js';
import { scanAgents } from '../src/agents/scan.js';
import type { ScanReport } from '../src/agents/scan.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader, scanAllHeaders } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';

const TABLE = fixedTable('aider');
const SINCE = '2026-12-29T08:00:00.000Z';
/** An invented key that no redaction rule knows by its form. */
const PLAIN_KEY = 'zq7Kv93mLp0Wd4tRs8nBx2Hf';
/** An invented key with a form that a rule knows. It is put together here, so that no file holds it. */
const KNOWN_KEY = ['ghp', '_', 'R7kq2Lm9Xv4Tn8Bc1Wd6Zs3Hj5Pf0Ga7Yd2E'].join('');
const PART_CHARS = 6;

let p: ProjectRef;
let clock: number;
let zone: string | undefined;

beforeEach(() => {
  zone = process.env['TZ'];
  process.env['TZ'] = 'UTC';
  p = unwrap(checkActiveProject(installedRoot(true)));
  unwrap(repairAtStart(p));
  runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
  clock = Date.parse('2026-12-29T12:00:00.000Z');
  unwrap(coverNewAgents(p, 'hook', { table: TABLE, clock: () => Date.parse(SINCE) }));
});
afterEach(() => {
  if (zone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = zone;
  rmSync(p.root, { recursive: true, force: true });
});

const run = async (): Promise<ScanReport> => unwrap(await scanAgents(p, {
  env: { HOME: homedir() }, runner: () => inProcessRunner, table: TABLE, now: () => (clock += 1_000),
}));

/** The ids of the stored sessions. */
const ids = (): SessionId[] => unwrap(scanAllHeaders(p)).map(header => header.session_id);
/** The texts of the events of all stored sessions. */
const texts = (): string[] => ids().flatMap(id => (findHeader(p, id).ok
  ? eventsFileText(p, id).split('\n').slice(0, -1).map(line => (JSON.parse(line) as { text: string }).text) : []));

/** Each name and byte of the project and the home folder, but for the history files, which are the source. */
const everything = (): string => [p.root, homedir()].flatMap(folder => Object.entries(snapshot(folder)))
  .filter(([name]) => !name.endsWith(HISTORY_FILE))
  .map(([name, value]) => `${name}\n${value.startsWith('file ')
    ? Buffer.from(value.split(' ')[2] as string, 'base64').toString('latin1') : value}`)
  .join('\n');

/** The parts of a key of `PART_CHARS` characters that the store, a side file, a log or the report hold. */
function heldParts(key: string, report: ScanReport): string[] {
  const held = `${everything()}\n${JSON.stringify(report)}`.toLowerCase();
  const parts = Array.from({ length: key.length - PART_CHARS + 1 }, (_, at) => key.slice(at, at + PART_CHARS));
  return parts.filter(part => held.includes(part.toLowerCase()));
}

describe.each([['no known form', PLAIN_KEY], ['a known form', KNOWN_KEY]])('a key of %s on the command line', (_form, key) => {
  it('is not stored from the command line after the start line', async () => {
    const flags = `--api-key provider=${key} --set-env NAME=${key} --openai-api-key ${key} --anthropic-api-key=${key}`;
    writeHistory(p.root,
      aiderSession([aiderTurn('Invented request.', 'Invented answer.')], AIDER_TIME, flags),
      // A line break in a value: only the first line of the notice has the mark.
      aiderSession([aiderTurn('Invented second request.', 'Invented second answer.')], '2026-12-29 09:10:00',
        `--set-env BANNER=first line\nsecond ${key} --set-env NAME=${key}  \n\n${key} src/a.ts`));

    const report = await run();

    expect(texts()).toContain('Invented answer.');
    expect(texts()).toContain('Invented second answer.');
    expect(heldParts(key, report)).toEqual([]);
  });

  it('is not stored from a second start with a second command line', async () => {
    writeHistory(p.root, aiderStart(), aiderCommand(`--api-key provider=${key}`),
      aiderSession([aiderTurn('Invented request.', 'Invented answer.')], AIDER_TIME, `--set-env NAME=${key}`));

    const report = await run();

    expect(texts()).toContain('Invented answer.');
    expect(heldParts(key, report)).toEqual([]);
  });

  it('is not stored from the lines of /settings and of --verbose', async () => {
    const settings = [
      'Settings:', `  --api-key: provider=${key}`, `  --set-env: NAME=${key}  `, `  ${key}`, '', `AIDER_SET_ENV: ${key}`,
      `  --openai-api-key: ${key}`, '', `${key}`, 'Model settings of gpt-4o:',
    ].join('\n');
    writeHistory(p.root, aiderSession([
      aiderNotice(settings),
      aiderPrompt('/settings'), aiderNotice(settings), aiderNotice('Aider v0.86.2'),
      aiderTurn('Invented request.', 'Invented answer.'),
    ], AIDER_TIME, '--verbose'));

    const report = await run();

    expect(texts()).toContain('Invented answer.');
    expect(heldParts(key, report)).toEqual([]);
  });
});

describe('a key in a line that the reader keeps', () => {
  it('is redacted in a path and in a commit message', async () => {
    writeHistory(p.root, aiderSession([
      aiderPrompt('Invented request.'), aiderAnswer('Invented answer.'), aiderTokens(),
      aiderNotice(`Applied edit to src/${KNOWN_KEY}/a.ts`),
      aiderNotice(`Commit 1a2b3c4 feat: use ${KNOWN_KEY} and set ZQ_API_KEY=${PLAIN_KEY}`),
      aiderNotice(`Commit 2b3c4d5 feat: set ZQ_API_KEY=${PLAIN_KEY}\n\nZQ_API_KEY=${PLAIN_KEY}\n${KNOWN_KEY}`),
    ]));

    const report = await run();

    expect(texts().filter(text => text.startsWith('Applied edit to src/'))).toHaveLength(1);
    expect(texts().filter(text => /^Commit (?:1a2b3c4|2b3c4d5) feat: /u.test(text))).toHaveLength(2);
    expect([heldParts(KNOWN_KEY, report), heldParts(PLAIN_KEY, report)]).toEqual([[], []]);
  });
});
