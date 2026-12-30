import { err } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import type { ArchivePort } from '../../src/shell/ports.js';

export type ArchiveScript = {
  readonly [Name in keyof ArchivePort]?: readonly Awaited<ReturnType<ArchivePort[Name]>>[];
};

export interface ArchiveCall {
  readonly name: keyof ArchivePort;
  readonly args: readonly unknown[];
}

export interface ArchiveStub {
  readonly port: ArchivePort;
  readonly calls: readonly ArchiveCall[];
}

// Brand a synthetic ProjectRef only in test code. Only archive checks do this in production.
export function fixtureProjectRef(root: string = '/fixture/project'): ProjectRef {
  return { root, projectId: '01234567-89ab-4def-8123-456789abcdef' } as ProjectRef;
}

export function createArchiveStub(script: ArchiveScript = {}): ArchiveStub {
  const calls: ArchiveCall[] = [];
  const exhausted = err('INTERNAL');

  function scripted<T>(
    name: keyof ArchivePort,
    responses: readonly Result<T>[] = [],
  ): (...args: readonly unknown[]) => Result<T> {
    let index = 0;
    return (...args) => {
      calls.push({ name, args });
      const response = responses[index];
      if (response === undefined) return exhausted;
      index += 1;
      return response;
    };
  }

  const appendFeedback = scripted('appendFeedback', script.appendFeedback);
  const copyGroups = scripted('copyGroups', script.copyGroups);
  return {
    port: {
      agentSessionCounts: scripted('agentSessionCounts', script.agentSessionCounts),
      checkActiveProject: scripted('checkActiveProject', script.checkActiveProject),
      checkClaudeDir: scripted('checkClaudeDir', script.checkClaudeDir),
      guardPath: scripted('guardPath', script.guardPath),
      currentCursor: scripted('currentCursor', script.currentCursor),
      listSessions: scripted('listSessions', script.listSessions),
      listRecentSessions: scripted('listRecentSessions', script.listRecentSessions),
      projectFolders: scripted('projectFolders', script.projectFolders),
      readEvents: scripted('readEvents', script.readEvents),
      sessionOrigins: scripted('sessionOrigins', script.sessionOrigins),
      copyGroups: async (p, ids) => copyGroups(p, ids),
      listDeletions: scripted('listDeletions', script.listDeletions),
      resolveCitation: scripted('resolveCitation', script.resolveCitation),
      appendFeedback: async (p, e) => appendFeedback(p, e),
      countSkippedStart: scripted('countSkippedStart', script.countSkippedStart),
      removeSkippedStarts: scripted('removeSkippedStarts', script.removeSkippedStarts),
      scanSecrets: scripted('scanSecrets', script.scanSecrets),
      writeAnchorSibling: scripted('writeAnchorSibling', script.writeAnchorSibling),
      readAnchorSibling: scripted('readAnchorSibling', script.readAnchorSibling),
      removeAnchorSibling: scripted('removeAnchorSibling', script.removeAnchorSibling),
    },
    get calls(): readonly ArchiveCall[] {
      return [...calls];
    },
  };
}
