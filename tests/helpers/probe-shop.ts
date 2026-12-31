// What the probes of our server with a real agent share: a project with one stored session and one active note, and how
// to look at the requests of the model and at the store.
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { coverAllAgents } from '../../packages/archive/src/agents/decision.js';
import { readEvents } from '../../packages/archive/src/api.js';
import { install } from '../../packages/archive/src/install/install.js';
import { listProject } from '../../packages/archive/src/install/machine-file.js';
import { checkActiveProject } from '../../packages/archive/src/project.js';
import { scanAllHeaders } from '../../packages/archive/src/store/headers.js';
import { repairAtStart } from '../../packages/archive/src/store/repair.js';
import { encodeIndexFile } from '../../packages/curation/src/core/hook-files.js';
import { INSTALL_RECORD_NAME, encodeInstallRecord } from '../../packages/curation/src/core/install.js';
import { CONTEXT_FRAME } from '../../packages/curation/src/core/render.js';
import { writeGuarded } from '../../packages/curation/src/shell/guarded-file.js';
import { archive } from '../../packages/curation/src/shell/ports.js';
import { itemId } from '../../packages/curation/test/fixtures/curation-store.js';
import { activeTable } from './agent-server.js';
import { initializedRoot, projectBytes, unwrap } from './archive-project.js';
import { SESSION } from './capture-batch.js';
import type { ModelRequest } from './fake-model.js';
import { runGit } from './git.js';
import { captureIndexed } from './recall-fixture.js';

export interface Shop {
  readonly p: ProjectRef;
  /** A text that only the store of this project holds. */
  readonly fact: string;
  readonly note: string;
}

/** A project on the machine list of the scratch home, with one stored session, one active note and the agent joined. */
export function shop(name: string, id: string, home: string, agent: string): Shop {
  const root = initializedRoot(true);
  writeFileSync(join(root, NAMES.dataDir, NAMES.project), projectBytes(id), { mode: 0o600 });
  writeFileSync(join(root, NAMES.gitDir, NAMES.anchor), `${id}\n`, { mode: 0o600 });
  runGit(root, ['commit', '--allow-empty', '-m', 'first']);
  const p = unwrap(checkActiveProject(root));
  // The server serves only a project that is set up.
  unwrap(install(p));
  const fact = `the invented ${name} migration failed`;
  const note = `lesson: Check the ${name} shop before a commit.`;
  unwrap(repairAtStart(p));
  captureIndexed(p, SESSION, [{ text: fact, kind: 'assistant' }], { git_branch: 'main' });
  unwrap(coverAllAgents(p, { table: activeTable(null, [agent]) }));
  unwrap(listProject(p, home));

  // Curation uses the built archive, so its reference comes from that module.
  const own = unwrap(archive.checkActiveProject(root));
  unwrap(archive.writeAnchorSibling(own, INSTALL_RECORD_NAME, encodeInstallRecord({ path: '/a/b', dev: '1', ino: '2' })));
  mkdirSync(join(root, NAMES.dataDir, NAMES.curationDir), { recursive: true, mode: 0o700 });
  const items = [{ id: itemId('note'), title: 'Title', body: 'Body', why: 'Reason' }];
  const bytes = encodeIndexFile({ project: own.projectId, generation: 1, revision: 1, text: `${CONTEXT_FRAME}${note}`, items });
  if (!bytes.ok) throw new Error(bytes.error.code);
  const written = writeGuarded(own, 'index.json', bytes.value, { archive });
  if (!written.ok) throw new Error(written.error.code);
  return { p, fact, note };
}

export const textOf = (request: ModelRequest | undefined): string => JSON.stringify(request?.body ?? {});
/** How many times a request holds a text. */
export const count = (text: string, part: string): number => text.split(JSON.stringify(part).slice(1, -1)).length - 1;
/** The texts of the sessions that another agent wrote into the store. A worker can write at the same time. */
export const stored = (p: ProjectRef): string[] => unwrap(scanAllHeaders(p)).filter(header => header.session_id !== SESSION)
  .flatMap(header => {
    const read = readEvents(p, header.session_id, { limit: 1_000 });
    return read.ok ? read.value.events.map(event => event.text) : [];
  });
