import { chmodSync, existsSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DECISION_LIST_MAX, NAMES, SOURCE_KEYS, ok } from '@internal/contract';
import type { AgentDecision, DecisionFile, ProjectRef, Result } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PROJECT_ID, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { readResults, tableMismatches } from '../../../tests/helpers/probe-results.js';
import { coverAllAgents, coverNewAgents, decide, readDecision } from '../src/agents/decision.js';
import type { SessionStart } from '../src/agents/decision.js';
import { AGENT_TABLE, activeVariables, sessionPlaces } from '../src/agents/table.js';
import type { AgentRow } from '../src/agents/table.js';
import { archivePath } from '../src/guards.js';
import { withLock } from '../src/lock.js';
import { checkActiveProject } from '../src/project.js';

let p: ProjectRef;
let file: string;
beforeEach(() => {
  p = unwrap(checkActiveProject(initializedRoot()));
  file = join(p.root, archivePath(NAMES.agentsFile));
});
afterEach(() => rmSync(p.root, { recursive: true }));

const SINCE = '2026-12-29T12:00:00.000Z';
const OLD = '2026-11-29T12:00:00Z';
const LATER = '2026-12-29T15:00:00Z';
const clock = () => Date.parse(SINCE);

const rowOf = (key: AgentRow['key']): AgentRow => {
  const row = AGENT_TABLE.find(entry => entry.key === key);
  if (row === undefined) throw new Error(`no row ${key}`);
  return row;
};
/** A table with exactly the given agents active, whatever the released table has. */
const tableWith = (...keys: AgentRow['key'][]): readonly AgentRow[] => AGENT_TABLE.map(row => ({ ...row, active: keys.includes(row.key) }));
const TWO = tableWith('claude-code', 'codex');
/** The agents that are active in this version. */
const ACTIVE_AGENTS: readonly AgentRow['key'][] = [
  'claude-code', 'codex', 'opencode', 'goose', 'pi', 'kimi-code', 'qwen-code', 'gemini-cli', 'crush', 'cline', 'aider',
];
/** An agent with five passes whose row stays inactive, with the reason. */
const HELD_BACK: Partial<Readonly<Record<AgentRow['key'], string>>> = {};

const entry = (scope: AgentDecision['scope'], since = SINCE): AgentDecision => ({ since, scope });
const decisionOf = (agents: Record<string, AgentDecision>, off: string[] = []): DecisionFile => ({ v: 1, agents, off });
const session = (over: Partial<SessionStart> = {}): SessionStart => ({
  agent: 'codex', start: LATER, estimated: false, parent: 'none', ...over,
});

const put = (content: unknown, mode = 0o600): string => {
  const text = typeof content === 'string' ? content : `${JSON.stringify(content)}\n`;
  writeFileSync(file, text, { mode: 0o600 });
  chmodSync(file, mode);
  return text;
};
const stored = (): DecisionFile => JSON.parse(readFileSync(file, 'utf8')) as DecisionFile;
const current = (): DecisionFile => {
  const read = readDecision(p);
  if (read.state !== 'valid') throw new Error(read.state);
  return read.decision;
};
const code = (result: Result<unknown>): string => result.ok ? 'ok' : result.error.code;
const firstWorker = (table = TWO) => coverNewAgents(p, 'hook', { table, clock });

describe('the agent table', () => {
  it('has one row for each source key, and the named agents are active', () => {
    expect(AGENT_TABLE.map(row => row.key)).toEqual([...SOURCE_KEYS]);
    expect(AGENT_TABLE.filter(row => row.active).map(row => row.key)).toEqual(ACTIVE_AGENTS);
  });

  // The one exception is Claude Code: it has no probe, as the tests of this repository are its proof.
  it('has an active row exactly where the probes gave five passes, with Claude Code as the one exception', () => {
    expect(tableMismatches(AGENT_TABLE, readResults(), HELD_BACK)).toEqual([]);
    expect(readResults().map(one => one.agent)).not.toContain('claude-code');
  });

  // The sessions of Aider are in the project, so its row names no place.
  it('has no missing way, place or folder in an active row', () => {
    for (const row of AGENT_TABLE.filter(entry => entry.active)) {
      expect([row.key, row.wayOut, row.mcp, row.hook]).not.toContain(null);
      expect([row.key, row.place === null]).toEqual([row.key, row.key === 'aider']);
      expect(row.variables.filter(variable => variable.below === null)).toEqual([]);
    }
  });

  it('names the variables of the active rows only', () => {
    expect(activeVariables(tableWith('claude-code'))).toEqual([NAMES.claudeConfigDirEnv]);
    expect(activeVariables(TWO)).toEqual([NAMES.claudeConfigDirEnv, 'CODEX_HOME']);
  });

  it('gives the default places below HOME, and the places that a variable names', () => {
    expect(sessionPlaces(rowOf('codex'), { HOME: '/home/u' })).toEqual({
      ok: true, value: ['/home/u/.codex/sessions', '/home/u/.codex/archived_sessions'],
    });
    expect(sessionPlaces(rowOf('codex'), { HOME: '/home/u', CODEX_HOME: '/data/codex' })).toEqual({
      ok: true, value: ['/data/codex/sessions', '/data/codex/archived_sessions'],
    });
    expect(sessionPlaces(rowOf('claude-code'), { HOME: '/home/u', CLAUDE_CONFIG_DIR: '/data/c' })).toEqual({
      ok: true, value: ['/data/c/projects'],
    });
  });

  it.each(['', 'relative/codex', '/data/../codex', '/data/co\ndex', '/data/co\u0085dex'])(
    'refuses the variable value %j and never gives the default place', value => {
      expect(code(sessionPlaces(rowOf('codex'), { HOME: '/home/u', CODEX_HOME: value }))).toBe('BAD_INPUT');
    },
  );

  it('reads an empty Claude Code variable as not set, as the Claude Code reader does', () => {
    expect(sessionPlaces(rowOf('claude-code'), { HOME: '/home/u', CLAUDE_CONFIG_DIR: '' })).toEqual({
      ok: true, value: ['/home/u/.claude/projects'],
    });
  });

  it('reads an empty Gemini CLI variable as not set, as Gemini CLI does', () => {
    expect(sessionPlaces(rowOf('gemini-cli'), { HOME: '/home/u', GEMINI_CLI_HOME: '' })).toEqual({
      ok: true, value: ['/home/u/.gemini/tmp/*/chats'],
    });
  });

  it.each([{}, { HOME: '' }, { HOME: 'relative' }])('refuses the default place for the environment %j', env => {
    expect(code(sessionPlaces(rowOf('codex'), env))).toBe('BAD_INPUT');
  });

  it('takes the sessions of Pi from its session folder, else from the folder of its settings', () => {
    const env = { HOME: '/home/u', PI_CODING_AGENT_DIR: '/data/pi' };

    expect(sessionPlaces(rowOf('pi'), env)).toEqual({ ok: true, value: ['/data/pi/sessions'] });
    expect(sessionPlaces(rowOf('pi'), { ...env, PI_CODING_AGENT_SESSION_DIR: '/data/runs' }))
      .toEqual({ ok: true, value: ['/data/runs'] });
  });

  it.each<readonly [string, NodeJS.ProcessEnv, string]>([
    ['with no variable', {}, '/home/u/.cline/data/sessions'],
    ['with empty variables', { CLINE_SESSION_DATA_DIR: '', CLINE_DATA_DIR: '', CLINE_DIR: '' }, '/home/u/.cline/data/sessions'],
    ['from its folder', { CLINE_DIR: '/data/cline' }, '/data/cline/data/sessions'],
    ['from its data folder before its folder', { CLINE_DIR: '/data/cline', CLINE_DATA_DIR: '/data/d' }, '/data/d/sessions'],
    ['from its session folder before both', { CLINE_DIR: '/data/cline', CLINE_DATA_DIR: '/data/d', CLINE_SESSION_DATA_DIR: '/s' }, '/s'],
  ])('takes the sessions of Cline %s', (_name, more, place) => {
    expect(sessionPlaces(rowOf('cline'), { HOME: '/home/u', ...more })).toEqual({ ok: true, value: [place] });
  });

  it('gives no place where the table does not know one', () => {
    expect(sessionPlaces(rowOf('aider'), { HOME: '/home/u' })).toEqual({ ok: true, value: null });
  });
});

describe('decide', () => {
  const all = decisionOf({ codex: entry('all') });
  const from = decisionOf({ codex: entry('from-update') });

  it('puts the off list before each scope', () => {
    expect(decide(decisionOf({ codex: entry('all') }, ['codex']), session())).toBe('wait');
    expect(decide(decisionOf({ codex: entry('from-update') }, ['codex']), session())).toBe('wait');
  });

  it.each(['pi', 'constructor'])('lets the agent %s wait that the file does not name', agent => {
    expect(decide(all, session({ agent }))).toBe('wait');
  });

  it.each<[string, Partial<SessionStart>]>([
    ['an older start', { start: OLD }],
    ['no start', { start: null }],
    ['an estimated start', { estimated: true }],
    ['an unknown parent', { parent: 'unknown' }],
  ])('joins a session with %s for the scope all', (_name, over) => {
    expect(decide(all, session(over))).toBe('join');
  });

  it.each<[string, string, 'join' | 'wait']>([
    ['before the moment', '2026-12-29T11:59:59.999Z', 'wait'],
    ['at the moment', '2026-12-29T12:00:00Z', 'wait'],
    ['after the moment', '2026-12-29T12:00:00.001Z', 'join'],
    ['at the moment in another offset', '2026-12-29T14:00:00+02:00', 'wait'],
    // As text, this start is later than `since`. As a moment, it is one hour earlier.
    ['earlier in an offset east of UTC', '2026-12-29T13:00:00+02:00', 'wait'],
    // As text, this start is earlier than `since`. As a moment, it is one hour later.
    ['later in an offset west of UTC', '2026-12-29T11:00:00-02:00', 'join'],
  ])('compares a start %s as a moment', (_name, start, expected) => {
    expect(decide(from, session({ start }))).toBe(expected);
  });

  it.each<[string, Partial<SessionStart>]>([
    ['no start', { start: null }],
    ['an estimated start', { estimated: true }],
    ['a start with no offset', { start: '2026-12-29T15:00:00' }],
    ['a start that is only a date', { start: '2026-12-30' }],
    ['a start on a day that does not exist', { start: '2027-02-30T00:00:00Z' }],
    ['a start that is no time', { start: 'later' }],
  ])('lets a session with %s wait under from-update', (_name, over) => {
    expect(decide(from, session(over))).toBe('wait');
  });

  it.each<[string, SessionStart['parent'], 'join' | 'wait']>([
    ['no parent', 'none', 'join'],
    ['a parent of after the moment', { start: '2026-12-29T13:00:00Z' }, 'join'],
    ['a parent of the moment', { start: SINCE }, 'wait'],
    ['a parent of last month', { start: OLD }, 'wait'],
    ['a parent that is earlier in another offset', { start: '2026-12-29T13:00:00+02:00' }, 'wait'],
    ['a parent with a bad time', { start: 'yesterday' }, 'wait'],
    ['an unknown parent', 'unknown', 'wait'],
  ])('decides a session of today with %s', (_name, parent, expected) => {
    expect(decide(from, session({ parent }))).toBe(expected);
  });
});

describe('the decision reader', () => {
  it('separates no file from a valid file', () => {
    expect(readDecision(p)).toEqual({ state: 'absent' });
    const decision = decisionOf({ codex: entry('all') }, ['goose']);
    put(decision);
    expect(readDecision(p)).toEqual({ state: 'valid', decision });
  });

  const valid = decisionOf({ 'claude-code': entry('all') });

  it.each<[string, () => void]>([
    ['broken JSON', () => put('{"v":1,')],
    ['bytes that are no UTF-8', () => writeFileSync(file, Buffer.from([0x22, 0xff, 0x22]), { mode: 0o600 })],
    ['another version', () => put({ ...valid, v: 2 })],
    ['a field that this version does not know', () => put({ ...valid, later: true })],
    ['an agent field that this version does not know', () => put(decisionOf({ codex: { ...entry('all'), extra: 1 } as AgentDecision }))],
    ['too many bytes', () => put(`${JSON.stringify(valid)}${' '.repeat(64 * 1024)}`)],
    ['a link in its place', () => {
      const target = join(p.root, 'elsewhere.json');
      writeFileSync(target, JSON.stringify(valid), { mode: 0o600 });
      symlinkSync(target, file);
    }],
    ['a mode that lets others read it', () => put(valid, 0o644)],
  ])('reads a file with %s as damaged, and nothing writes it again', (_name, plant) => {
    plant();
    const before = readFileSync(file);

    expect(readDecision(p)).toEqual({ state: 'damaged' });
    expect(firstWorker().ok).toBe(false);
    expect(coverAllAgents(p, { table: TWO, clock }).ok).toBe(false);
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  const managedRecord = () => writeFileSync(join(p.root, NAMES.dataDir, NAMES.project), `${JSON.stringify({
    schema: 1, project_id: PROJECT_ID, created_at: '2026-12-14T00:00:00Z', remote: null, managed: true,
    consent_file: join(p.root, 'consent.json'),
  })}\n`, { mode: 0o600 });

  it.each<[string, () => void]>([
    ['a valid file', () => put(valid)],
    ['a damaged file', () => put('{', 0o644)],
  ])('answers managed before it opens %s of an earlier time, and writes nothing', (_name, plant) => {
    plant();
    const before = readFileSync(file);
    managedRecord();
    p = unwrap(checkActiveProject(p.root));

    expect(readDecision(p)).toEqual({ state: 'managed' });
    expect(firstWorker()).toEqual({ ok: true, value: 'managed' });
    expect(coverAllAgents(p, { table: TWO, clock })).toEqual({ ok: true, value: 'managed' });
    expect(readFileSync(file).equals(before)).toBe(true);
  });

  it('answers managed when the project changed its mode after the reference was made', () => {
    managedRecord();

    expect(readDecision(p)).toEqual({ state: 'managed' });
    expect(firstWorker()).toEqual({ ok: true, value: 'managed' });
    expect(existsSync(file)).toBe(false);
  });
});

describe('the decision writers', () => {
  it('gives each active agent its moment at the first worker, so only new sessions join until init', () => {
    expect(firstWorker()).toEqual({ ok: true, value: 'written' });
    expect(current()).toEqual(decisionOf({ 'claude-code': entry('from-update'), codex: entry('from-update') }));
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(decide(current(), session({ start: OLD }))).toBe('wait');
    expect(decide(current(), session({ start: LATER }))).toBe('join');

    const initClock = () => Date.parse(LATER);
    expect(coverAllAgents(p, { table: TWO, clock: initClock })).toEqual({ ok: true, value: 'written' });
    expect(current()).toEqual(decisionOf({ 'claude-code': entry('all'), codex: entry('all') }));
    expect(decide(current(), session({ start: OLD }))).toBe('join');
  });

  it('writes the scope all for each active agent at init with no file', () => {
    expect(coverAllAgents(p, { table: TWO, clock })).toEqual({ ok: true, value: 'written' });
    expect(current()).toEqual(decisionOf({ 'claude-code': entry('all'), codex: entry('all') }));
  });

  it('gives an agent that the stored list does not name new sessions only, also when all others have the scope all', () => {
    put(decisionOf({ 'claude-code': entry('all', OLD), codex: entry('all', OLD) }));
    const table = tableWith('claude-code', 'codex', 'pi');
    expect(decide(current(), session({ agent: 'pi' }))).toBe('wait');

    expect(firstWorker(table)).toEqual({ ok: true, value: 'written' });

    expect(current()).toEqual(decisionOf({
      'claude-code': entry('all', OLD), codex: entry('all', OLD), pi: entry('from-update'),
    }));
    expect(decide(current(), session({ agent: 'pi', start: '2026-12-29T11:00:00Z' }))).toBe('wait');
    expect(decide(current(), session({ agent: 'pi' }))).toBe('join');
    unwrap(coverAllAgents(p, { table, clock }));
    expect(decide(current(), session({ agent: 'pi', start: OLD }))).toBe('join');
  });

  it('writes nothing at a second run, of the first worker or of init', () => {
    unwrap(firstWorker());
    const inode = statSync(file).ino;
    expect(coverNewAgents(p, 'command', { table: TWO, clock: () => Date.parse(LATER) })).toEqual({ ok: true, value: 'unchanged' });
    expect(statSync(file).ino).toBe(inode);

    unwrap(coverAllAgents(p, { table: TWO, clock }));
    const after = statSync(file).ino;
    expect(coverAllAgents(p, { table: TWO, clock })).toEqual({ ok: true, value: 'unchanged' });
    expect(statSync(file).ino).toBe(after);
  });

  it('does not wait for the main lock when the file names each active agent', () => {
    unwrap(firstWorker());

    // A second hold of the lock would give LOCK_BUSY.
    const inside = unwrap(withLock(p, 100, 5_000, () => ok(firstWorker())));

    expect(inside).toEqual({ ok: true, value: 'unchanged' });
  });

  it.each(['server', 'tool'] as const)('writes no file for a worker that a %s started', reason => {
    expect(coverNewAgents(p, reason, { table: TWO, clock })).toEqual({ ok: true, value: 'no-right' });
    expect(existsSync(file)).toBe(false);
  });

  it('keeps the off list and a source key that this version does not know', () => {
    put(decisionOf({ 'later-agent': entry('all', OLD) }, ['codex', 'another-later-agent']));

    unwrap(firstWorker());
    expect(stored()).toEqual(decisionOf({
      'later-agent': entry('all', OLD), 'claude-code': entry('from-update'), codex: entry('from-update'),
    }, ['codex', 'another-later-agent']));
    unwrap(coverAllAgents(p, { table: TWO, clock }));
    expect(stored().agents['later-agent']).toEqual(entry('all', OLD));
    expect(stored().off).toEqual(['codex', 'another-later-agent']);
    expect(decide(current(), session())).toBe('wait');
  });

  it.each<[string, DecisionFile | undefined]>([
    ['a file that was there', decisionOf({ 'claude-code': entry('all', OLD) })],
    ['no file at the read', undefined],
  ])('writes nothing when the person saves an off entry between the read and the write of %s', (_name, first) => {
    if (first !== undefined) put(first);
    let saved = '';
    const onStep = () => { saved = put(decisionOf(first?.agents ?? {}, ['codex'])); };

    expect(code(coverNewAgents(p, 'hook', { table: TWO, clock, onStep }))).toBe('CONCURRENT_CHANGE');
    expect(readFileSync(file, 'utf8')).toBe(saved);

    unwrap(firstWorker());
    expect(stored().off).toEqual(['codex']);
    expect(decide(current(), session())).toBe('wait');
  });

  it('writes nothing when the list would pass its limit', () => {
    const agents = Object.fromEntries(Array.from({ length: DECISION_LIST_MAX }, (_, i) => [`agent-${i}`, entry('all', OLD)]));
    const before = put(decisionOf(agents));

    expect(code(firstWorker())).toBe('INPUT_TOO_LARGE');
    expect(readFileSync(file, 'utf8')).toBe(before);
  });
});
