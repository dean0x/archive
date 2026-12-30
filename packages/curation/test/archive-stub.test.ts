import * as publicArchive from '@internal/archive';
import { err, ok } from '@internal/contract';
import type { FeedbackInput } from '@internal/contract';
import { expect, it } from 'vitest';
import * as ports from '../src/shell/ports.js';
import { createArchiveStub, fixtureProjectRef } from './fixtures/archive-stub.js';

it('binds only the required public archive functions', async () => {
  const loaded = await publicArchive.loadSecretScan();
  if (!loaded.ok) return expect.unreachable();
  const { scanSecrets, ...bound } = ports.archive;
  expect(scanSecrets('ordinary text')).toEqual(loaded.value('ordinary text'));
  expect(scanSecrets('x'.repeat(65_537))).toEqual(err('INPUT_TOO_LARGE'));
  expect(Object.keys(ports.archive).sort()).toEqual([...Object.keys(bound), 'scanSecrets'].sort());
  expect(bound).toEqual({
    agentSessionCounts: publicArchive.agentSessionCounts,
    checkActiveProject: publicArchive.checkActiveProject,
    checkClaudeDir: publicArchive.checkClaudeDir,
    countSkippedStart: publicArchive.countSkippedStart,
    removeSkippedStarts: publicArchive.removeSkippedStarts,
    guardPath: publicArchive.guardPath,
    currentCursor: publicArchive.currentCursor,
    listSessions: publicArchive.listSessions,
    listRecentSessions: publicArchive.listRecentSessions,
    projectFolders: publicArchive.projectFolders,
    readEvents: publicArchive.readEvents,
    sessionOrigins: publicArchive.sessionOrigins,
    copyGroups: publicArchive.copyGroups,
    listDeletions: publicArchive.listDeletions,
    resolveCitation: publicArchive.resolveCitation,
    appendFeedback: publicArchive.appendFeedback,
    writeAnchorSibling: publicArchive.writeAnchorSibling,
    readAnchorSibling: publicArchive.readAnchorSibling,
    removeAnchorSibling: publicArchive.removeAnchorSibling,
  });
});

it('scripts the published cursor as an archive result', () => {
  const project = fixtureProjectRef();
  const stub = createArchiveStub({ currentCursor: [ok(23), err('LOCK_BUSY')] });

  expect(stub.port.currentCursor(project)).toEqual(ok(23));
  expect(stub.port.currentCursor(project)).toEqual(err('LOCK_BUSY'));
});

it('returns each scripted result in order', () => {
  const project = fixtureProjectRef();
  const { port } = createArchiveStub({ checkActiveProject: [err('LOCK_BUSY'), ok(project)] });

  expect([port.checkActiveProject(project.root), port.checkActiveProject(project.root)])
    .toEqual([err('LOCK_BUSY'), ok(project)]);
});

it('refuses each call after its script ends', () => {
  const project = fixtureProjectRef();
  const { port } = createArchiveStub({ checkClaudeDir: [ok(undefined)] });
  port.checkClaudeDir(project.root);

  expect([port.checkClaudeDir(project.root), port.checkClaudeDir(project.root)])
    .toEqual([err('INTERNAL'), err('INTERNAL')]);
});

it('scripts the origins of sessions and their copy groups', async () => {
  const project = fixtureProjectRef();
  const stub = createArchiveStub({ sessionOrigins: [ok(new Map())], copyGroups: [ok(new Map())] });
  const { port } = stub;

  expect(port.sessionOrigins(project, [])).toEqual(ok(new Map()));
  await expect(port.copyGroups(project, [])).resolves.toEqual(ok(new Map()));
  await expect(port.copyGroups(project, [])).resolves.toEqual(err('INTERNAL'));
  expect(stub.calls.map(call => call.name)).toEqual(['sessionOrigins', 'copyGroups', 'copyGroups']);
});

it('returns a promise for scripted and unscripted feedback calls', async () => {
  const project = fixtureProjectRef();
  const feedback: FeedbackInput = {
    kind: 'item_applied', item_id: 'item-1', session_id: null, citation: null, note: 'Fixture note.',
  };
  const { port } = createArchiveStub({ appendFeedback: [ok({ id: 'fb-1' })] });

  await expect(port.appendFeedback(project, feedback)).resolves.toEqual(ok({ id: 'fb-1' }));
  await expect(port.appendFeedback(project, feedback)).resolves.toEqual(err('INTERNAL'));
});

it('records calls and arguments in call order, also for refusals', () => {
  const project = fixtureProjectRef();
  const opts = { afterCursor: 3, limit: 2 };
  const stub = createArchiveStub({ listSessions: [ok({ sessions: [], cursor: 3 })] });

  stub.port.listSessions(project, opts);
  stub.port.checkClaudeDir(project.root);

  expect(stub.calls).toEqual([
    { name: 'listSessions', args: [project, opts] },
    { name: 'checkClaudeDir', args: [project.root] },
  ]);
});
