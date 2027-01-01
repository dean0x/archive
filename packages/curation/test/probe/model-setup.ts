import { mkdtempSync } from 'node:fs';
import { userInfo } from 'node:os';
import { join } from 'node:path';
import { err, ok } from '@internal/contract';
import { git } from '../../src/shell/git.js';
import { install, validateExecutable } from '../../src/shell/install.js';
import { archive, noStages } from '../../src/shell/ports.js';
import type { CuratorDeps } from '../../src/shell/spawn.js';
import { stoppedClock } from '../fixtures/busy.js';
import { T0 } from '../fixtures/curation-store.js';
import { createTestProject } from '../fixtures/env.js';
import type { ProbeDeps } from './model-harness.js';

interface Options {
  readonly programDir: string;
  readonly home: string;
  readonly path: string;
  readonly spawn?: CuratorDeps['spawn'];
  readonly limits?: CuratorDeps['limits'];
}

export function probeSetup(options: Options): ProbeDeps['setup'] {
  return scratch => {
    try {
      const project = createTestProject();
      const installed = install(project.project, {
        archive, stages: noStages, git, now: () => T0, busyMs: 500, clock: stoppedClock, nameSuffix: () => 'modelprobe',
        env: () => ({ PATH: options.programDir }), cwd: () => project.root,
      });
      if (!installed.ok) return installed;
      const trusted = validateExecutable(project.project, { archive });
      if (!trusted.ok) return trusted;
      const tmp = mkdtempSync(join(scratch, 'tmp-'));
      return ok({ p: project.project, curator: {
        archive, env: () => ({ HOME: options.home, PATH: options.path,
          USER: userInfo().username, LANG: 'C.UTF-8', TMPDIR: tmp }),
        ...(options.spawn === undefined ? {} : { spawn: options.spawn }),
        ...(options.limits === undefined ? {} : { limits: options.limits }),
      } });
    } catch {
      return err('IO_ERROR');
    }
  };
}
