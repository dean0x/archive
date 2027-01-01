import { isAbsolute } from 'node:path';
import { checkActiveProject, guardPath, loadSecretScan, readConsent, recheckProject } from '@internal/archive';
import { NAMES, ok } from '@internal/contract';
import type { Result } from '@internal/contract';
import { NO_NOTES, UNREADABLE_NOTES, activeNote, parseLedger, parseNotesQuery, renderNotes } from '../core/notes.js';
import type { Note } from '../core/notes.js';
import { containsSecret } from '../core/text.js';
import { GIT_TIMEOUT_MS, git } from './git.js';
import { readLegacyLedger } from './legacy-ledger.js';
import { loadIndexFile } from './loader.js';
import { unsupportedRecordMessage } from './project-record.js';

export interface NotesContext {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly report?: (message: string) => void;
}

async function checkedLedgerNotes(files: readonly string[]): Promise<readonly Note[]> {
  const scan = await loadSecretScan();
  // A scan error, also for an entry over the input cap, omits the entry.
  return scan.ok ? files.flatMap(parseLedger).filter(note => !containsSecret(scan.value, note.text)) : [];
}

/** The command reads a guarded snapshot and the old ledger. It does not load the curation store. */
export async function runNotes(args: readonly string[], { cwd, env, report }: NotesContext): Promise<Result<string>> {
  const query = parseNotesQuery(args);
  if (!query.ok) return query;
  const consentPath = env[NAMES.consentFileEnv];
  const project = checkActiveProject(cwd, 'notes');
  if (!project.ok) {
    const { error } = project;
    const { code } = error;
    if (code === 'UNSUPPORTED_PROJECT_RECORD') {
      report?.(unsupportedRecordMessage(error.schema));
      return project;
    }
    if (code === 'BAD_INPUT' || code === 'UNTRUSTED_FILE') report?.('The project record could not be read.');
    return ok(consentPath !== undefined || ['NOT_A_PROJECT', 'NOT_ACTIVE', 'BAD_INPUT'].includes(code) ? NO_NOTES : UNREADABLE_NOTES);
  }
  const { project: p, consentPath: saved } = project.value;
  const path = consentPath ?? saved;
  const refuse = (reason = 'Notes need a readable consent file with current project consent.') => {
    report?.(reason);
    return ok(NO_NOTES);
  };
  if (path === '') return refuse('The consent file path is not known.');
  if (path !== undefined && !isAbsolute(path)) return refuse('The consent file path is not absolute.');
  const consent = readConsent(p, path);
  if (consent?.id === null) return refuse();
  const location = recheckProject(p);
  if (!location.ok) return ok(UNREADABLE_NOTES);
  if (location.value.commonDir === null) return ok(NO_NOTES);
  const index = loadIndexFile(p, { guardPath });
  if (!index.ok) return ok(UNREADABLE_NOTES);
  const ledger = readLegacyLedger(p, cwd, { git, timeoutMs: GIT_TIMEOUT_MS });
  if (!ledger.ok) return ok(UNREADABLE_NOTES);
  const old = ledger.value.kind === 'readable' ? await checkedLedgerNotes(ledger.value.files) : [];
  const active = index.value !== undefined && 'items' in index.value ? index.value.items.map(activeNote) : [];
  const text = renderNotes([...old, ...active], query.value);
  return consent?.isCurrent() === false ? refuse() : ok(text);
}
