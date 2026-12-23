import { checkActiveProject, guardPath, readConsent, recheckProject } from '@internal/archive';
import { NAMES, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { NO_NOTES, UNREADABLE_NOTES, activeNote, parseLedger, parseNotesQuery, renderNotes } from '../core/notes.js';
import { GIT_TIMEOUT_MS, git } from './git.js';
import { readLegacyLedger } from './legacy-ledger.js';
import { loadIndexFile } from './loader.js';

export interface NotesContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}

/** The command reads a guarded snapshot and the old ledger. It does not load the curation store. */
export function runNotes(args: readonly string[], { cwd, env }: NotesContext): Result<string> {
  const query = parseNotesQuery(args);
  if (!query.ok) return query;
  const consentPath = env[NAMES.consentFileEnv];
  const project = checkActiveProject(cwd);
  if (!project.ok) {
    const code = project.error.code;
    return ok(consentPath !== undefined || code === 'NOT_A_PROJECT' || code === 'NOT_ACTIVE' ? NO_NOTES : UNREADABLE_NOTES);
  }
  const p = project.value;
  const consent = readConsent(p, consentPath);
  if (consent?.id === null) return ok(NO_NOTES);
  const location = recheckProject(p);
  if (!location.ok) return ok(UNREADABLE_NOTES);
  if (location.value.commonDir === null) return ok(NO_NOTES);
  const index = loadIndexFile(p, { guardPath });
  if (!index.ok) return ok(UNREADABLE_NOTES);
  const ledger = readLegacyLedger(p, cwd, { git, timeoutMs: GIT_TIMEOUT_MS });
  if (!ledger.ok) return ok(UNREADABLE_NOTES);
  const old = ledger.value.kind === 'readable' ? ledger.value.files.flatMap(parseLedger) : [];
  const active = index.value?.v === 2 ? index.value.items.map(activeNote) : [];
  const text = renderNotes([...old, ...active], query.value);
  return ok(consent?.isCurrent() === false ? NO_NOTES : text);
}
