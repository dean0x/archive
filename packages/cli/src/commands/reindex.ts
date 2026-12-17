import { checkActiveProject, reindexArchive } from '@internal/archive';
import { failure, success } from './types.js';
import type { CommandResult } from './types.js';

/** `reindex` (contract 7.4): build a new index generation from the record. The cursor and every record stay. */
export async function runReindex(args: readonly string[], context: { readonly cwd: string }): Promise<CommandResult> {
  if (args.length > 0) return failure('BAD_INPUT');
  const project = checkActiveProject(context.cwd);
  if (!project.ok) return failure(project.error.code);
  const done = await reindexArchive(project.value);
  return done.ok ? success('reindexed') : failure(done.error.code);
}
