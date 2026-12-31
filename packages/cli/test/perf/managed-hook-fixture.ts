import { cpSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { checkActiveProject, guardPath, readAnchorSibling, writeConsentMark } from '@internal/archive';
import { NAMES } from '@internal/contract';
import { expect } from 'vitest';
import { emptyRoot, unwrap } from '../../../../tests/helpers/archive-project.js';
import { recordWorkersUrl } from '../../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../../tests/helpers/capture-batch.js';
import { envWithoutClaude, installFakeClaude } from '../../../../tests/helpers/fake-claude.js';
import { spawnWithStdin } from '../../../../tests/helpers/spawn.js';
import { DEVFLOW_DIR } from '../../../curation/src/core/devflow-config.js';
import { INDEX_FILE, encodeIndexFile } from '../../../curation/src/core/hook-files.js';
import { INSTALL_RECORD_NAME, parseInstallRecord } from '../../../curation/src/core/install.js';
import { CONTEXT_FRAME, MAX_INDEX_LINES } from '../../../curation/src/core/render.js';
import { parseItemId } from '../../../curation/src/core/schema.js';
import { writeGuarded } from '../../../curation/src/shell/guarded-file.js';

const BUNDLE = '0.0.0';
const CONSENT_ID = 'fixture-project-consent';
const PRIVATE = { mode: 0o600 };
// Import the selected bundle in the same Node process. Keep argv[1] so both workers use this entry too.
const ENTRY_SCRIPT = `import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
const consent = fileURLToPath(new URL('../archive/consent.json', import.meta.url));
let version;
try {
  version = JSON.parse(readFileSync(consent, 'utf8')).bundle;
} catch {}
if (typeof version !== 'string' || !/^\\d+\\.\\d+\\.\\d+$/u.test(version)) {
  if (process.argv[2] === 'notes') process.stdout.write('(none)\\n');
} else {
  process.env.${NAMES.consentFileEnv} = consent;
  await import(new URL('../archive/' + version + '/bin.js', import.meta.url).href);
}
`;

function installEntry(bin: string, roots: string[]): { entry: string; consent: string; home: string } {
  const home = mkdtempSync(join(realpathSync(homedir()), 'entry-'));
  roots.push(home);
  const devflow = join(home, DEVFLOW_DIR);
  const archive = join(devflow, NAMES.archiveDir);
  const entry = join(devflow, 'scripts', 'archive.mjs');
  mkdirSync(dirname(entry), { recursive: true, mode: 0o700 });
  cpSync(dirname(bin), join(archive, BUNDLE), { recursive: true });
  // A hook can start a curation worker that no run waits for, so each process of this entry records what it starts.
  writeFileSync(entry, `await import(${JSON.stringify(recordWorkersUrl())});\n${ENTRY_SCRIPT}`, PRIVATE);
  return { entry, consent: join(archive, 'consent.json'), home };
}

export const INDEX_LINES = Array.from({ length: MAX_INDEX_LINES }, (_, n) =>
  `lesson: ${`Garden note ${n + 1} `.padEnd(110, 'a')}`);

function writeFullIndex(p: ReturnType<typeof projectAt>): void {
  // Use four-byte letters to exercise the field caps and a large valid UTF-8 index.
  const items = INDEX_LINES.map((_, n) => {
    const id = parseItemId(`garden-${n.toString().padStart(12, '0')}`);
    if (!id.ok) throw new Error(id.error.code);
    return { id: id.value, title: '𐐷'.repeat(80), body: '𐐷'.repeat(1_000), why: '𐐷'.repeat(300) };
  });
  const bytes = unwrap(encodeIndexFile({
    project: p.projectId, generation: 1, revision: 1, text: CONTEXT_FRAME + INDEX_LINES.join('\n'), items,
  }));
  unwrap(writeGuarded(p, INDEX_FILE, bytes, { archive: { guardPath } }));
}

const projectAt = (root: string) => unwrap(checkActiveProject(root));

export async function managedHookFixture(bin: string, roots: string[], withLedger: boolean) {
  const root = emptyRoot(true);
  roots.push(root);
  const { entry, consent, home } = installEntry(bin, roots);
  const fake = installFakeClaude();
  const fakeDir = realpathSync(fake.dir);
  const path = [fakeDir, envWithoutClaude()['PATH']].filter(Boolean).join(delimiter);
  const env = {
    ...fake.env, HOME: home, PATH: path,
    [NAMES.claudeProjectDirEnv]: root, [NAMES.claudeConfigDirEnv]: join(homedir(), NAMES.claudeDir),
  };
  writeFileSync(consent, JSON.stringify({ v: 1, all: false, bundle: BUNDLE, projects: {
    [join(root, NAMES.gitDir)]: { state: 'on', id: CONSENT_ID, at: '2000-01-01T00:00:00.000Z' },
  } }), PRIVATE);
  if (withLedger) {
    const folder = join(root, DEVFLOW_DIR, NAMES.curationDir);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    writeFileSync(join(folder, 'decisions.md'), '## ADR-1: Garden notes\n\n- **Decision**: Check the seedlings.\n', PRIVATE);
  }

  expect(spawnWithStdin(process.execPath, [entry, 'init'], { input: '', cwd: root, env }))
    .toMatchObject({ kind: 'clean', stdout: 'initialized\n', stderr: '' });
  const project = projectAt(root);
  const recorded = parseInstallRecord(unwrap(readAnchorSibling(project, INSTALL_RECORD_NAME)));
  expect(recorded).toMatchObject({ ok: true, value: { path: join(fakeDir, 'claude') } });
  if (!withLedger) unwrap(writeConsentMark(project, SESSION, CONSENT_ID));
  writeFullIndex(project);
  return { root, project, entry, env, consentId: CONSENT_ID };
}
