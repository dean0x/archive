import { rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ProjectRef, SessionId } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { agentSession, replied, said } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { bestOf } from '../../../tests/helpers/best-of.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { storedEvents } from '../../../tests/helpers/session-capture.js';
import { snapshot } from '../../../tests/helpers/tree-snapshot.js';
import type { FormRow } from '../src/agents/form.js';
import { forget, matchSessions } from '../src/maintenance.js';
import { checkActiveProject } from '../src/project.js';
import { findHeader } from '../src/store/headers.js';
import { pathsForHeader } from '../src/store/paths.js';
import { repairAtStart } from '../src/store/repair.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const BUDGET = 5_000;
const header = (id: string) => unwrap(findHeader(p, id));

describe('a prompt that is stored in pieces', () => {
  /** The first piece ends after `Project `, so the second one starts with `Nightingale`. */
  const PROMPT = `${'x '.repeat(996)}Project Nightingale stays private. ${'y '.repeat(600)}`;
  const PHRASE = /Project Nightingale/u;

  beforeEach(() => { unwrap(repairAtStart(p)); });

  async function stored(rows: readonly FormRow[]): Promise<SessionId> {
    return (await agentSession(p, { agent: 'codex', nativeId: 'pieces-1', rows })).sessionId;
  }
  const texts = (id: SessionId): string[] => storedEvents(p, id).map(event => event.text);
  const loseSide = (id: SessionId): void => rmSync(join(p.root, unwrap(pathsForHeader(header(id))).side));
  const hits = async (regex: RegExp) => unwrap(await matchSessions(p, regex, BUDGET)).sessions;

  it.each([['with its side file', false], ['with a lost side file', true]])(
    'matches a phrase over a border, %s', async (_name, lost) => {
      const id = await stored([said(PROMPT)]);
      expect(texts(id).map(text => text.slice(-8))[0]).toBe('Project ');
      if (lost) loseSide(id);

      expect(await hits(PHRASE)).toEqual([id]);
    });

  it.each([['with its side file', false], ['with a lost side file', true]])(
    'matches a phrase over a border at the end of a page, %s', async (_name, lost) => {
      // The first piece is the 500th event, so the second one starts the next page.
      const id = await stored([...Array.from({ length: 499 }, () => replied('done')), said(PROMPT)]);
      expect(texts(id)).toHaveLength(501);
      if (lost) loseSide(id);

      expect(await hits(PHRASE)).toEqual([id]);
    });

  it('matches a text of one piece, and ^ and $ still hold at the ends of each piece', async () => {
    const id = await stored([said(PROMPT)]);

    for (const regex of [/private/u, /^Nightingale/u, /Project $/u]) expect(await hits(regex)).toEqual([id]);
    expect(await hits(/^stays/u)).toEqual([]);
  });

  it('does not join two prompts that the side file holds apart', async () => {
    await stored([said('the plan is called Project '), said('Nightingale is a bird of the night')]);

    expect(await hits(PHRASE)).toEqual([]);
  });

  it('does not join the events of a session of Claude Code', async () => {
    captureIndexed(p, SESSION, [{ text: 'Project ' }, { text: 'Nightingale' }]);

    expect(await hits(PHRASE)).toEqual([]);
  });
});

describe('matchSessions', () => {
  it('lists the sessions whose events match, in id order, and says the scan is complete', async () => {
    captureIndexed(p, SESSION, [{ text: 'plain words' }, { text: 'the quokka token is here' }]);
    captureIndexed(p, OTHER_SESSION, [{ text: 'another quokka line' }]);
    const report = unwrap(await matchSessions(p, /quokka/u, BUDGET));
    expect(report).toEqual({ sessions: [OTHER_SESSION, SESSION], complete: true });
  });

  it('lists nothing for a regex that no event matches, and still says complete', async () => {
    captureIndexed(p, SESSION, [{ text: 'plain words' }]);
    expect(unwrap(await matchSessions(p, /zzz-no-match/u, BUDGET))).toEqual({ sessions: [], complete: true });
  });

  it('never returns matched text: the report holds session ids and a flag only', async () => {
    captureIndexed(p, SESSION, [{ text: 'a secret-ish quokka value' }]);
    const report = unwrap(await matchSessions(p, /quokka/u, BUDGET));
    expect(JSON.stringify(report)).not.toContain('quokka');
    expect(Object.keys(report).sort()).toEqual(['complete', 'sessions']);
  });

  it('changes no file', async () => {
    captureIndexed(p, SESSION, [{ text: 'quokka' }]);
    const before = snapshot(p.root);
    unwrap(await matchSessions(p, /quokka/u, BUDGET));
    expect(snapshot(p.root)).toEqual(before);
  });

  it('finds no session after the session was forgotten', async () => {
    captureIndexed(p, SESSION, [{ text: 'quokka' }]);
    unwrap(forget(p, [SESSION]));
    expect(unwrap(await matchSessions(p, /quokka/u, BUDGET))).toEqual({ sessions: [], complete: true });
  });

  it('stops a regex that does not end at the deadline, says not complete and keeps the hits found before', async () => {
    captureIndexed(p, OTHER_SESSION, [{ text: 'first quokka' }]);
    captureIndexed(p, SESSION, [{ text: `${'a'.repeat(40)}!` }]);
    const budgetMs = 3_000;
    const elapsed = await bestOf(budgetMs, async () => {
      const start = performance.now();
      const report = unwrap(await matchSessions(p, /(?:a+)+$|quokka/u, 400));
      const matchMs = performance.now() - start;
      expect(report.complete).toBe(false);
      // A slow thread can miss the deadline before the first hit.
      if (report.sessions.length === 0) return false;
      expect(report).toEqual({ sessions: [OTHER_SESSION], complete: false });
      return matchMs;
    });
    expect(elapsed).toBeLessThan(budgetMs);
  });

  it('says not complete, and still lists the other sessions, when the events file of a session cannot be read', async () => {
    captureIndexed(p, SESSION, [{ text: 'quokka' }]);
    captureIndexed(p, OTHER_SESSION, [{ text: 'quokka' }]);
    const events = unwrap(pathsForHeader(header(SESSION))).events;
    writeFileSync(join(p.root, events), 'not json\n');
    expect(unwrap(await matchSessions(p, /quokka/u, BUDGET))).toEqual({ sessions: [OTHER_SESSION], complete: false });
  });

  it('says not complete when no regex thread can run', async () => {
    captureIndexed(p, SESSION, [{ text: 'quokka' }]);
    const missing = new URL('./no-such-worker.js', import.meta.url);
    const report = unwrap(await matchSessions(p, /quokka/u, BUDGET, { workerUrl: missing }));
    expect(report).toEqual({ sessions: [], complete: false });
  });

  it('runs the built worker file next to the built module', async () => {
    captureIndexed(p, SESSION, [{ text: 'quokka' }]);
    const built = new URL('../dist/match-worker.js', import.meta.url);
    expect(fileURLToPath(built)).toMatch(/dist\/match-worker\.js$/u);
    expect(unwrap(await matchSessions(p, /quokka/u, BUDGET, { workerUrl: built })).sessions).toEqual([SESSION]);
  });

  it.each([
    ['a string', 'quokka'],
    ['a null', null],
    ['a source over 1,024 characters', new RegExp('a'.repeat(1_025))],
  ])('refuses %s as the regex before it reads any file', async (_name, value) => {
    expect(await matchSessions(p, value, BUDGET)).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY, '5', undefined])('refuses %s as the time budget', async budget => {
    expect(await matchSessions(p, /quokka/u, budget)).toMatchObject({ ok: false, error: { code: 'BAD_INPUT' } });
  });

  it('refuses a project that is not active', async () => {
    const stale = { ...p, root: join(p.root, 'missing') } as ProjectRef;
    expect(await matchSessions(stale, /quokka/u, BUDGET)).toMatchObject({ ok: false });
  });
});
