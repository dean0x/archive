import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { NAMES, err, ok } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { OTHER_SESSION, SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { captureSession, storedEvents } from '../../../tests/helpers/session-capture.js';
import { userEntry } from '../../../tests/helpers/transcript.js';
import { writeSession } from '../../../tests/helpers/worker-fixture.js';
import { archivePath } from '../src/guards.js';
import { forget, reindex, rerunRedaction } from '../src/maintenance.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import { REDACTION_DROP } from '../src/redact/runner.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { findHeader, writeHeader } from '../src/store/headers.js';
import { repairAtStart } from '../src/store/repair.js';
import { readState } from '../src/store/state.js';
import { appendTombstone } from '../src/store/tombstones.js';

let p: ProjectRef;
beforeEach(() => { p = unwrap(checkActiveProject(initializedRoot())); });
afterEach(() => rmSync(p.root, { recursive: true }));

const state = () => unwrap(readState(p));
const engine: ThreadRunner = { redact: (text, cap) => Promise.resolve(redactText(text, cap)), close: () => undefined, spent: () => false };
const dropping: ThreadRunner = { redact: () => Promise.resolve(ok(REDACTION_DROP)), close: () => undefined, spent: () => false };
const hits = (word: string): number => {
  const file = join(p.root, archivePath(`${NAMES.indexPrefix}${state().index_gen}${NAMES.databaseSuffix}`));
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    return (db.prepare('SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH ?').get(word) as { n: number }).n;
  } finally {
    db.close();
  }
};

describe('reindex', () => {
  it('builds the next generation from the record, drops a tombstoned session and keeps the cursor', () => {
    captureIndexed(p, SESSION, [{ text: 'keepword one' }]);
    captureIndexed(p, OTHER_SESSION, [{ text: 'goneword two' }]);
    unwrap(appendTombstone(p, { sessionId: OTHER_SESSION, reason: 'forget', deletedAt: '2026-12-14T00:00:00Z' }));
    const before = state();
    expect(unwrap(reindex(p))).toEqual({ generation: before.index_gen + 1 });
    expect(state().index_gen).toBe(before.index_gen + 1);
    expect(state().published).toBe(before.published);
    expect(hits('keepword')).toBe(1);
    expect(hits('goneword')).toBe(0);
  });
});

describe('forget', () => {
  it('forgets a session and reports it', () => {
    captureIndexed(p, SESSION, [{ text: 'forgetword one' }]);
    expect(unwrap(forget(p, [SESSION]))).toMatchObject({ sessions: 1, tombstoned: 1 });
    expect(hits('forgetword')).toBe(0);
  });

  it('refuses a list that is not a list of session ids', () => {
    expect(forget(p, 'not a list')).toEqual(err('BAD_INPUT'));
    expect(forget(p, [])).toEqual(err('BAD_INPUT'));
    expect(forget(p, ['../x'])).toEqual(err('BAD_INPUT'));
  });
});

describe('rerun with the sources that an environment names', () => {
  const env = (): NodeJS.ProcessEnv => ({ HOME: homedir() });
  const secret = ['zq8vx2', 'lm9rt4', 'wn7kd3'].join('');

  async function capturedWithDrops(): Promise<void> {
    unwrap(repairAtStart(p));
    const path = writeSession(p.root, SESSION, [userEntry(1, `please run the check\nMY_API_KEY=${secret}`, {}, p.root)]);
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }], runner: dropping });
    // An older rule set stored this session, so the pass has work for it.
    const header = unwrap(findHeader(p, SESSION));
    unwrap(writeHeader(p, { ...header, redaction: { rules: 'fixture', version: 0 }, redaction_floor: 0 }));
  }

  it('restores the redacted text from the source of the session', async () => {
    await capturedWithDrops();
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
    expect(unwrap(await rerunRedaction(p, env(), { makeRunner: () => engine }))).toMatchObject({ sessions: 1 });
    const [event] = storedEvents(p, SESSION);
    expect(event?.text).toContain('please run the check');
    expect(event?.text).not.toContain(secret);
  });

  it('redacts the stored text when the environment names no Claude Code folder', async () => {
    await capturedWithDrops();
    expect(unwrap(await rerunRedaction(p, {}, { makeRunner: () => engine }))).toMatchObject({ sessions: 1 });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual([REDACTION_DROP.text]);
  });

  it('refuses an environment that is not an object with string values', async () => {
    for (const bad of [null, undefined, 'HOME=/x', 5, { HOME: 5 }, { [NAMES.claudeConfigDirEnv]: {} }]) {
      expect(await rerunRedaction(p, bad, { makeRunner: () => engine }), String(bad)).toEqual(err('BAD_INPUT'));
    }
    expect(existsSync(join(p.root, archivePath(NAMES.state)))).toBe(false);
  });
});
