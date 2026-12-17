import { isAbsolute } from 'node:path';
import { err, ok } from '@internal/contract';
import type { ProjectRef, Result } from '@internal/contract';
import { readAnchorSibling as readSibling } from './anchor.js';
import { checkClaudeDir as checkSettings, checkWriterFiles, guardPath as checkPath } from './guards.js';
import { recheckProject } from './project.js';
import { scanSecrets as scanSpans } from './redact/scan.js';

export { removeAnchorSibling, writeAnchorSibling } from './anchor.js';
export { currentCursor, listDeletions, listRecentSessions, listSessions, readEvents, resolveCitation } from './api.js';
// The public resolver returns an active reference, not the internal location.
export { checkActiveProject, checkActiveProject as resolveProject, resolveHookProject } from './project.js';
export { runCaptureWorker } from './capture/launch.js';
export { handlers } from './handlers.js';
export { hookEntries } from './install/hook-command.js';
export type { HookSpec } from './install/hook-command.js';
export { install, ownedHooks, recordHooks, uninstall } from './install/install.js';
export { doctor, loadLifecycle } from './install/launch.js';
export { preflightInit } from './install/preflight.js';
export type { InitPlan } from './install/preflight.js';
export { settingsFile } from './install/settings-file.js';
export { logHookError } from './errlog.js';
export { forgetSessions, matchSessions, reindexArchive, rerunRedaction, runMcpServer, searchRecall, showRecall } from './lookup.js';
export type { ForgetReport, MatchReport, ReindexReport, RerunReport } from './maintenance.js';
export { appendFeedback } from './store/feedback.js';

export function checkClaudeDir(root: string): Result<void> {
  if (typeof root !== 'string' || !isAbsolute(root) || /[\u0000-\u001f\u007f-\u009f]/u.test(root)) return err('BAD_INPUT');
  return checkSettings(root);
}

export function guardPath(p: ProjectRef, relPath: string, mode: 'read' | 'write'): Result<void> {
  if (typeof relPath !== 'string' || (mode !== 'read' && mode !== 'write')) return err('BAD_INPUT');
  const project = recheckProject(p);
  if (!project.ok) return project;
  if (mode === 'write') {
    const files = checkWriterFiles(p);
    if (!files.ok) return files;
  }
  return checkPath(p, relPath, mode);
}

export function readAnchorSibling(p: ProjectRef, name: string): Result<Uint8Array> {
  return readSibling(p, name);
}

export function scanSecrets(text: string): Result<{ hits: { ruleId: string; start: number; end: number }[] }> {
  const result = scanSpans(text);
  return result.ok ? ok({ hits: [...result.value] }) : result;
}
