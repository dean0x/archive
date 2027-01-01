import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createScratch } from './helpers/agent-scratch.js';
import { OPENCODE_GOOSE, probePrograms } from './helpers/probe-programs.js';
import type { ProgramName } from './helpers/probe-programs.js';

const FILES = [
  'oc1/node_modules/opencode-darwin-arm64/bin/opencode', 'oc2/node_modules/@opencode/cli-darwin-arm64/bin/opencode',
  'goose/goose',
] as const;
const LATER_FILES = [
  'cline/node_modules/@cline/cli-darwin-arm64/bin/cline', 'crush/crush_1.2.1_Darwin_arm64/crush', 'aider/bin/aider',
] as const;

describe('the programs of a probe', () => {
  let folder = '';
  beforeEach(() => {
    folder = realpathSync(mkdtempSync(join(tmpdir(), 'archive-programs-')));
  });
  afterEach(() => rmSync(folder, { recursive: true, force: true }));

  /** An invented program at each of these places. Nothing runs it. */
  const invent = (...files: readonly string[]): void => {
    for (const file of files) {
      mkdirSync(dirname(join(folder, file)), { recursive: true });
      writeFileSync(join(folder, file), 'invented\n');
      chmodSync(join(folder, file), 0o700);
    }
  };
  const refusal = (env: NodeJS.ProcessEnv, names: readonly ProgramName[] = OPENCODE_GOOSE): string => {
    try {
      probePrograms(names, env);
    } catch (error) {
      return (error as Error).message;
    }
    return 'no refusal';
  };
  const from = (value: string): string => refusal({ ARCHIVE_PROOF_DIR: value });

  it('gives the programs that a probe names, at their places in the folder of the variable', () => {
    invent(...FILES);

    expect(probePrograms(OPENCODE_GOOSE, { ARCHIVE_PROOF_DIR: folder })).toEqual({
      folder, opencode1: join(folder, FILES[0]), opencode2: join(folder, FILES[1]), goose: join(folder, FILES[2]),
    });
  });

  it('gives Cline, Crush and Aider, with no program of OpenCode or Goose there', () => {
    invent(...LATER_FILES);

    expect(probePrograms(['cline', 'crush', 'aider'], { ARCHIVE_PROOF_DIR: folder })).toEqual({
      folder, cline: join(folder, LATER_FILES[0]), crush: join(folder, LATER_FILES[1]),
      aider: join(folder, LATER_FILES[2]),
    });
  });

  it('asks for no program that the probe does not name', () => {
    invent(LATER_FILES[1]);

    expect(Object.keys(probePrograms(['crush'], { ARCHIVE_PROOF_DIR: folder }))).toEqual(['folder', 'crush']);
    expect(refusal({ ARCHIVE_PROOF_DIR: folder }, ['aider', 'crush']))
      .toBe(`ARCHIVE_PROOF_DIR has no program file at: ${LATER_FILES[2]}`);
  });

  it('says in one line that the variable is missing, also for an empty one', () => {
    const line = 'Set ARCHIVE_PROOF_DIR to the folder that holds the programs of the probe.';

    expect([refusal({}), from('')]).toEqual([line, line]);
  });

  it('refuses a folder that is not a full path', () => {
    expect(from('invented/programs')).toBe('ARCHIVE_PROOF_DIR must be a full path.');
  });

  it('names each file that an empty folder lacks, in one line', () => {
    expect(from(folder)).toBe(`ARCHIVE_PROOF_DIR has no program file at: ${FILES.join(', ')}`);
  });

  it('names only the file that is missing', () => {
    invent(FILES[0], FILES[2]);

    expect(from(folder)).toBe(`ARCHIVE_PROOF_DIR has no program file at: ${FILES[1]}`);
  });

  it('takes a folder at the place of a program as no program', () => {
    invent(FILES[0], FILES[1]);
    mkdirSync(join(folder, FILES[2]), { recursive: true });

    expect(from(folder)).toBe(`ARCHIVE_PROOF_DIR has no program file at: ${FILES[2]}`);
  });

  it('stops for a folder in the real home, before it looks for a program there', () => {
    expect(from(userInfo().homedir)).toContain('is in the real home folder');
  });
});

describe('the programs that a run left', () => {
  // `ps` gives the full path of a program on macOS only. The probes use macOS programs.
  it.skipIf(process.platform !== 'darwin')('lists a process of a program below the named folder, which is not below the scratch folder', async () => {
    const scratch = createScratch('invented-left');
    const running = scratch.start('/bin/sleep', ['20'], { env: scratch.env({}), cwd: scratch.work, timeoutMs: 30_000 });
    try {
      const listed = (below?: string): boolean => scratch.leftPrograms(below).some(line => line.endsWith('/bin/sleep'));

      expect([listed('/bin'), listed()]).toEqual([true, false]);
    } finally {
      running.kill();
      await running.exit;
      scratch.close();
    }
  });
});
