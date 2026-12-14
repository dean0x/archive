import { err, ok } from '@internal/contract';
import type { FeedbackInput } from '@internal/contract';
import { expect, it } from 'vitest';
import { createArchiveStub, fixtureProjectRef } from './fixtures/archive-stub.js';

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
