import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseSessionId } from '@internal/contract';
import type { ArchiveEvent, EventKind, PromptMark, SessionId } from '@internal/contract';
import { afterEach, describe, expect, it } from 'vitest';
import { linearRunner } from '../../../tests/helpers/agent-session.js';
import { fixedTable } from '../../../tests/helpers/agent-table.js';
import { installedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { runGit } from '../../../tests/helpers/git.js';
import { AGENT_FORMS, inventedAgent, nativeIdOf } from '../../../tests/helpers/invented-agents.js';
import { coverAllAgents } from '../../archive/src/agents/decision.js';
import { sessionIdFor } from '../../archive/src/agents/identity.js';
import { sessionOrigins } from '../../archive/src/agents/origin.js';
import { scanAgents } from '../../archive/src/agents/scan.js';
import { readEvents } from '../../archive/src/api.js';
import { storePath } from '../../archive/src/guards.js';
import { checkActiveProject } from '../../archive/src/project.js';
import { AGENTS_PATH } from '../../archive/src/store/paths.js';
import { repairAtStart } from '../../archive/src/store/repair.js';
import { pendingText, promptSpans, sessionEntries, textEntries } from '../src/core/session-entries.js';
import type { OriginFacts, SessionRows } from '../src/core/session-entries.js';

const parsed = parseSessionId('00000000-0000-8000-8000-000000000001');
if (!parsed.ok) throw new Error(parsed.error.code);
const ID: SessionId = parsed.value;

function row(seq: number, kind: EventKind, text = `Row ${seq}.`, agent: ArchiveEvent['agent'] = 'main'): ArchiveEvent {
  return {
    seq, ts: '2026-12-20T09:00:00Z', kind, agent, tool: null, tool_use_id: null, head: null, text, truncated: false,
    redactions: 0, source_uid: `h:${'0'.repeat(32)}`,
  };
}

const NO_LISTS = { imported: [], undone: [], estimated: [], replaced: [] };
const CLAUDE: OriginFacts = { agent: 'claude-code', class: 1, notes: 'yes', prompts: null, ...NO_LISTS };
const codex = (over: Partial<OriginFacts> = {}): OriginFacts =>
  ({ agent: 'codex', class: 2, notes: 'yes', prompts: [[1, 1, 'later']], ...NO_LISTS, ...over });

function entries(origin: OriginFacts, events: readonly ArchiveEvent[], over: Partial<SessionRows> = {}) {
  return sessionEntries({ sessionId: ID, origin, events, eventCount: events.at(-1)?.seq ?? 0, complete: true, ...over });
}

/** The entries that a pack may hold, as `[seq, last seq, kind]`. */
function sent(origin: OriginFacts, events: readonly ArchiveEvent[], over: Partial<SessionRows> = {}) {
  return entries(origin, events, over).filter(entry => entry.excluded !== true)
    .map(({ event, toSeq }) => [event.seq, toSeq ?? event.seq, event.kind]);
}

/** Every entry as `[seq, last seq, sent]`. */
function all(origin: OriginFacts, events: readonly ArchiveEvent[], over: Partial<SessionRows> = {}) {
  return entries(origin, events, over).map(({ event, toSeq, excluded }) => [event.seq, toSeq ?? event.seq, excluded !== true]);
}

describe('a session of Claude Code', () => {
  it('gives each event as it is stored, in class 1, and leaves the choice to the packer', () => {
    const events = [row(1, 'user'), row(2, 'tool_use'), row(3, 'system'), row(4, 'assistant')];

    const result = entries(CLAUDE, events, { eventCount: 2 });

    expect(result.map(entry => entry.event)).toEqual(events);
    expect(result.every(entry => entry.excluded === undefined && entry.trust === 1 && entry.agent === 'claude-code' &&
      !entry.estimated)).toBe(true);
  });
});

describe('a session of another agent', () => {
  it.each<PromptMark>(['typed', 'later', 'first', 'claimed'])('counts a prompt with the mark %s as a user event', mark => {
    for (const kind of ['user', 'system'] as const) {
      expect(sent(codex({ prompts: [[1, 1, mark]] }), [row(1, kind)])).toEqual([[1, 1, 'user']]);
    }
  });

  it('gives the mark of each prompt, typed for a user event of Claude Code, and none for another row', () => {
    const rows = [row(1, 'system'), row(2, 'assistant')];
    const mine = [row(1, 'user'), row(2, 'assistant'), row(3, 'user', 'Helper.', 'sub:helper' as ArchiveEvent['agent'])];

    expect(entries(codex({ prompts: [[1, 1, 'first']] }), rows).map(entry => entry.mark)).toEqual(['first', undefined]);
    expect(entries(CLAUDE, mine).map(entry => entry.mark)).toEqual(['typed', undefined, undefined]);
  });

  it('gives the class and the name of the origin with each entry', () => {
    expect(entries(codex({ class: 3, agent: 'crush' }), [row(1, 'system')])[0]).toMatchObject({ trust: 3, agent: 'crush' });
  });

  it('counts no prompt with the mark no, and then sends no answer of the session', () => {
    const origin = codex({ prompts: [[1, 1, 'no']] });

    expect(sent(origin, [row(1, 'system'), row(2, 'assistant'), row(3, 'summary')])).toEqual([]);
    expect(promptSpans(origin, 3).size).toBe(0);
  });

  it('sends nothing of a session with no prompt at all', () => {
    expect(all(codex({ prompts: [] }), [row(1, 'user'), row(2, 'assistant')])).toEqual([[1, 1, false], [2, 2, false]]);
  });

  it('sends answers and summaries, and no other system row, no other user row and no tool row', () => {
    const events = [row(1, 'system'), row(2, 'assistant'), row(3, 'system'), row(4, 'user'), row(5, 'tool_result'),
      row(6, 'summary')];

    expect(sent(codex(), events)).toEqual([[1, 1, 'user'], [2, 2, 'assistant'], [6, 6, 'summary']]);
    expect(all(codex(), events).map(([seq]) => seq)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it('sends no row of a subagent', () => {
    const helper = 'sub:helper' as ArchiveEvent['agent'];
    const events = [row(1, 'system'), row(2, 'assistant', 'Reply.', helper), row(3, 'system', 'Order.', helper)];
    const origin = codex({ prompts: [[1, 1, 'later'], [3, 1, 'later']] });

    expect(sent(origin, events)).toEqual([[1, 1, 'user']]);
  });

  it.each<[string, Partial<OriginFacts>]>([
    ['undone', { undone: [[2, 3]] }],
    ['imported', { imported: [[2, 3]] }],
    ['replaced', { replaced: [[2, 4], [3, 5]] }],
  ])('sends and counts no row that is %s, and the row still moves the position', (_name, lists) => {
    const events = [row(1, 'system'), row(2, 'system'), row(3, 'assistant'), row(4, 'system'), row(5, 'assistant')];
    const origin = codex({ prompts: [[1, 1, 'later'], [2, 1, 'later'], [4, 1, 'later']], ...lists });

    expect(sent(origin, events)).toEqual([[1, 1, 'user'], [4, 4, 'user'], [5, 5, 'assistant']]);
    expect(all(origin, events)).toHaveLength(5);
    expect([...promptSpans(origin, 5).keys()]).toEqual([1, 4]);
  });

  it('sends nothing of a session that may give no notes, or whose agent is not known', () => {
    const events = [row(1, 'system'), row(2, 'assistant')];

    for (const origin of [codex({ notes: 'skip' }), codex({ agent: null })]) {
      expect(sent(origin, events)).toEqual([]);
      expect(promptSpans(origin, 2).size).toBe(0);
    }
  });

  it('marks the time of a prompt as estimated when the time of one piece is estimated', () => {
    const origin = codex({ prompts: [[1, 2, 'later']], estimated: [[2, 2]] });

    expect(entries(origin, [row(1, 'system'), row(2, 'system'), row(3, 'assistant')]).map(entry => entry.estimated))
      .toEqual([true, false]);
  });

  it('uses no row above the event count of the listed header', () => {
    const events = [row(1, 'system'), row(2, 'assistant'), row(3, 'assistant')];

    expect(all(codex(), events, { eventCount: 2 })).toEqual([[1, 1, true], [2, 2, true]]);
  });
});

describe('the age of waiting text', () => {
  it('uses the first look for an estimated message even if an exact date is also in the window', () => {
    const origin = codex({ prompts: [[1, 1, 'later'], [2, 1, 'later']], estimated: [[1, 1]] });
    const text = textEntries(entries(origin, [row(1, 'system'), row(2, 'system')]));
    const firstLook = Date.parse('2026-12-20T08:00:00Z');
    const now = Date.parse('2026-12-20T10:00:00Z');

    expect(pendingText(text, 0, now, firstLook).oldestMs).toBe(firstLook);
  });
});

describe('a prompt in more pieces', () => {
  const origin = codex({ prompts: [[2, 4, 'later']] });
  const events = [row(1, 'assistant'), row(2, 'system', 'Keep '), row(3, 'system', 'every '), row(4, 'system', 'test '),
    row(5, 'system', 'small.'), row(6, 'assistant')];

  it('is one user entry at its first piece, with the joined text, up to its last piece', () => {
    const result = entries(origin, events);

    expect(all(origin, events)).toEqual([[1, 1, true], [2, 5, true], [6, 6, true]]);
    expect(result[1]?.event).toEqual({ ...events[1], kind: 'user', text: 'Keep every test small.' });
  });

  it.each([2, 3, 4])('waits with all after it when the page ends after piece %s', last => {
    expect(all(origin, events.slice(0, last), { eventCount: 6, complete: false })).toEqual([[1, 1, true]]);
  });

  it('is not held when no further read follows and a piece is missing', () => {
    expect(all(origin, events.slice(0, 3), { eventCount: 6 })).toEqual([[1, 1, true], [2, 2, false], [3, 3, false]]);
  });

  it('is no prompt when a piece between is missing, and holds nothing back', () => {
    const broken = [events[0]!, events[1]!, events[3]!, events[4]!, events[5]!];

    expect(all(origin, broken, { complete: false }).map(([seq, , isSent]) => [seq, isSent]))
      .toEqual([[1, true], [2, false], [4, false], [5, false], [6, true]]);
  });

  it('does not count when its last piece is above the event count', () => {
    expect(promptSpans(origin, 4).size).toBe(0);
    expect([...promptSpans(origin, 5)]).toEqual([[2, 5]]);
  });

  it('does not count when one of its pieces is undone', () => {
    expect(promptSpans(codex({ prompts: [[2, 4, 'later']], undone: [[4, 4]] }), 6).size).toBe(0);
  });
});

// The sessions of each agent that is read from files of its own, as the archive stores them and says where they come
// from.

describe.each(AGENT_FORMS)('the stored sessions of a %s agent', form => {
  /** The database of Crush and the history of Aider are in the project, so their class is 3. */
  const trust = form === 'crush' || form === 'aider' ? 3 : 2;
  // A prompt in the project can only look typed. Cline has a mark for a session that no person started.
  const marks = trust === 3 ? ['claimed', 'claimed'] : [form === 'cline' ? 'later' : 'first', 'later'];
  const made: string[] = [];
  afterEach(() => {
    for (const path of made.splice(0)) rmSync(path, { recursive: true, force: true });
  });

  /** A project with a stored session of a person, and a stored subagent of it. Aider has no subagent. */
  async function stored() {
    const p = unwrap(checkActiveProject(installedRoot(true)));
    const root = realpathSync(mkdtempSync(join(homedir(), 'agent-database-')));
    made.push(p.root, root);
    unwrap(repairAtStart(p));
    runGit(p.root, ['commit', '--allow-empty', '-m', 'first']);
    const db = inventedAgent(form, root);
    const table = fixedTable(db.agent);
    const at = '2026-12-29T09:00:00.000Z';
    const natives = [db.add('ses_1', { folder: p.root, at })];
    db.prompt('ses_1', 'Use tabs.');
    db.answer('ses_1', 'I use tabs.');
    db.shell?.('ses_1', 'ls marigold', 'fennel.ts');
    db.note('ses_1', 'A notice of the program.');
    db.dropped('ses_1', 'A text that the reader drops.');
    db.prompt('ses_1', 'Run the check.');
    db.answer('ses_1', 'The check passed.');
    if (form !== 'aider') {
      natives.push(db.add('ses_2', { folder: p.root, at: '2026-12-29T09:10:00.000Z', parent: 'ses_1' }));
      db.prompt('ses_2', 'Look at the parser.');
      db.answer('ses_2', 'The parser is fine.');
    }
    unwrap(coverAllAgents(p, { table }));
    unwrap(await scanAgents(p, { env: { HOME: homedir(), ...db.env }, runner: () => linearRunner, table }));
    const ids = natives.map(native => unwrap(sessionIdFor('reader', db.agent, nativeIdOf(p, db, native))));
    return { p, agent: db.agent, shell: db.shell !== undefined, ids };
  }

  /** What a pack may hold of the sessions, with each event that the store has of them. */
  function packed({ p, ids }: Awaited<ReturnType<typeof stored>>) {
    const origins = unwrap(sessionOrigins(p, ids));
    return ids.map(id => {
      const { events } = unwrap(readEvents(p, id, { limit: 1_000 }));
      const origin = origins.get(id)!;
      const entries = sessionEntries({ sessionId: id, origin, events, eventCount: events.at(-1)?.seq ?? 0, complete: true });
      return {
        stored: events.map(event => event.text), origin,
        sent: entries.filter(entry => entry.excluded !== true)
          .map(({ event, mark, trust, agent }) => [event.kind, event.text, mark ?? null, trust, agent]),
      };
    });
  }

  it(`gives the curator the prompts and answers of a person in class ${trust}, and no other row`, async () => {
    const project = await stored();

    const [main, helper] = packed(project);

    const kept = main!.stored.join('\n');
    const others = [...(project.shell ? ['ls marigold', 'fennel.ts'] : []), 'A notice of the program.'];
    for (const text of others) expect(kept).toContain(text);
    expect(main!.sent).toEqual([
      ['user', 'Use tabs.', marks[0], trust, project.agent],
      ['assistant', 'I use tabs.', null, trust, project.agent],
      ['user', 'Run the check.', marks[1], trust, project.agent],
      ['assistant', 'The check passed.', null, trust, project.agent],
    ]);
    if (helper === undefined) return;
    expect(helper.stored).toEqual(['Look at the parser.', 'The parser is fine.']);
    expect(helper.sent).toEqual([]);
  });

  it('gives the curator nothing while the agent is off', async () => {
    const project = await stored();
    const file = storePath(project.p, AGENTS_PATH);
    const decision = JSON.parse(readFileSync(file, 'utf8')) as object;
    writeFileSync(file, JSON.stringify({ ...decision, off: [project.agent] }), { mode: 0o600 });

    const sessions = packed(project);

    expect(sessions.map(one => [one.origin.notes, one.sent])).toEqual(project.ids.map(() => ['skip', []]));
  });
});
