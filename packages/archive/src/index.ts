// The package index holds only re-exports. Each public function lives in its own module, so that a bundle keeps only
// the modules that it calls. The index has no static line to the feedback writer or the secret scan: each loads
// through its async door in lookup.ts, so the hook path loads no secret scan, no lock and no SQLite.
export { removeAnchorSibling, writeAnchorSibling } from './anchor.js';
export { currentCursor, listDeletions, listRecentSessions, listSessions, readEvents, resolveCitation } from './api.js';
export { agentSessionCounts } from './agents/counts.js';
export type { AgentSessionCounts } from './agents/counts.js';
export { sessionOrigins } from './agents/origin.js';
export type { SessionOrigin } from './agents/origin.js';
// The public resolver returns an active reference, not the internal location.
export {
  checkActiveProject, checkActiveProject as resolveProject, isManagedOnDisk, isManagedProject, recheckProject,
  resolveHookProject, standaloneWorkerProject,
} from './project.js';
export { countHookMiss } from './hook-misses.js';
export { checkSessionPath } from './hook-source.js';
export type { SessionPath } from './hook-source.js';
export { hasConsentMark, readConsent, writeConsentMark } from './capture/consent.js';
export type { Consent } from './capture/consent.js';
export { runCaptureWorker } from './capture/launch.js';
export { handlers } from './handlers.js';
export { hookEntries, resolveInstallCommand } from './install/hook-command.js';
export type { HookSpec } from './install/hook-command.js';
export { install, ownedHooks, recordHooks, uninstall } from './install/install.js';
export { doctor, loadLifecycle } from './install/launch.js';
export { system, whileBusy } from './system.js';
export { preflightInit } from './install/preflight.js';
export type { InitPlan } from './install/preflight.js';
export { settingsFile } from './install/settings-file.js';
export { openAgentStart } from './agents/start-hook.js';
export type { AgentStart, AgentStartOptions } from './agents/start-hook.js';
export { logHookError } from './errlog.js';
export { storePath } from './guards.js';
export {
  addSession, appendFeedback, copyGroups, forgetSessions, letInSession, loadSecretScan, matchSessions, planForget,
  reindexArchive, rerunRedaction, runAgentMcpServer, runMcpServer, searchRecall, showRecall,
} from './lookup.js';
export type { AgentServerOptions } from './mcp/agent.js';
export type { AgentTable } from './agents/table.js';
export type {
  AddReport, ForgetPlanned, ForgetReport, ForgetSelection, LetInReport, MatchReport, ReindexReport, RerunReport,
} from './maintenance.js';
export { checkClaudeDir, guardPath, projectFolders, readAnchorSibling } from './public-guards.js';
