import { existsSync, realpathSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';

const root = realpathSync(process.cwd());
const action = process.argv[2];
if (dirname(root) !== realpathSync(homedir()) || !basename(root).startsWith('project-')) process.exit(2);

const project: typeof import('../../packages/archive/src/project.js') = await import(
  new URL('../../packages/archive/dist/project.js', import.meta.url).href
);
const lock: typeof import('../../packages/archive/src/lock.js') = await import(
  new URL('../../packages/archive/dist/lock.js', import.meta.url).href
);
const p = project.checkActiveProject(root);
if (!p.ok) process.exit(2);

if (action === 'crash') {
  const result = lock.withLock(p.value, 0, 2_000, () => {
    process.stdout.write('acquired\n');
    process.kill(process.pid, 'SIGKILL');
    return ok(undefined);
  });
  process.stdout.write(JSON.stringify(result));
} else if (action === 'replace-while-held') {
  const signal = join(root, 'waiter-ready-fixture');
  const projectFile = process.argv[3];  if (projectFile === undefined) process.exit(2);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const result = lock.withLock(p.value, 0, 2_000, () => {
    process.stdout.write('acquired\n');
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      if (existsSync(signal)) {
        const file = join(root, NAMES.dataDir, NAMES.archiveDir, NAMES.lock);
        renameSync(file, `${file}-old-fixture`);
        writeFileSync(file, '', { mode: 0o600 });
        writeFileSync(join(root, NAMES.dataDir, NAMES.project), projectFile);
        return ok(undefined);
      }
      Atomics.wait(wait, 0, 0, 10);
    }
    return err('IO_ERROR');
  });
  process.exitCode = result.ok ? 0 : 3;
} else if (action === 'git-install' || action === 'plain-install') {
  const path = action === 'git-install'
    ? join(root, NAMES.gitDir, NAMES.gitInstallLock) : join(root, NAMES.nonGitInstallLock);
  process.stdout.write(JSON.stringify(lock.withFileLock(path, 25, () => ok(true))));
} else if (action === 'hold-main') {
  const release = join(root, 'release-lock-fixture');
  const wait = new Int32Array(new SharedArrayBuffer(4));
  // The holder waits for the release file. Its cap (12 s) is above the hang limit of the lock wait test (8 s).
  const result = lock.withMaintLock(p.value, () => lock.withLock(p.value, 0, 10_000, () => {
    process.stdout.write('acquired\n');
    for (let attempt = 0; attempt < 1_200; attempt += 1) {
      if (existsSync(release)) {
        if (process.argv[3] === 'trace') writeFileSync(join(root, 'left-lock-fixture'), '');
        return ok(undefined);
      }
      Atomics.wait(wait, 0, 0, 10);
    }
    return err('IO_ERROR');
  }));
  process.exitCode = result.ok ? 0 : 3;
} else if (action === 'contend-main') {
  const first = lock.withLock(p.value, 0, 2_000, () => ok(undefined));
  if (first.ok || first.error.code !== 'LOCK_BUSY') process.exit(3);
  process.stdout.write('blocked\n');
  const next = lock.withLock(p.value, 2_000, 2_000, () =>
    existsSync(join(root, 'left-lock-fixture')) ? ok(undefined) : err('INTERNAL'));
  process.exitCode = next.ok ? 0 : 3;
} else if (action === 'purge-then-init') {
  // Holds the install lock, maint.db and the main lock. Purges and starts a new project, then releases everything.
  const signal = join(root, 'waiter-ready-fixture');
  const installLock: typeof import('../../packages/archive/src/install/install-lock.js') = await import(
    new URL('../../packages/archive/dist/install/install-lock.js', import.meta.url).href
  );
  const purge: typeof import('../../packages/archive/src/install/purge.js') = await import(
    new URL('../../packages/archive/dist/install/purge.js', import.meta.url).href
  );
  const folder: typeof import('../../packages/archive/src/install/data-folder.js') = await import(
    new URL('../../packages/archive/dist/install/data-folder.js', import.meta.url).href
  );
  const flow: typeof import('../../packages/archive/src/install/preflight.js') = await import(
    new URL('../../packages/archive/dist/install/preflight.js', import.meta.url).href
  );
  const plan = flow.preflightInit(root, { probe: () => ok(undefined) });
  if (!plan.ok) process.exit(2);
  const wait = new Int32Array(new SharedArrayBuffer(4));
  const result = installLock.withInstallLock(root, () => installLock.withPurgeLocks(p.value, () => {
    process.stdout.write('acquired\n');
    for (let attempt = 0; attempt < 1_000; attempt += 1) {
      if (existsSync(signal)) {
        const purged = purge.purgeData(p.value);
        if (!purged.ok) return purged;
        const created = folder.createProject(plan.value);
        return created.ok ? ok(undefined) : created;
      }
      Atomics.wait(wait, 0, 0, 10);
    }
    return err('IO_ERROR');
  }));
  process.exitCode = result.ok ? 0 : 3;
} else if (action === 'maint') {
  process.stdout.write(JSON.stringify(lock.withMaintLock(p.value, () => ok(true))));
} else if (action === 'main') {
  process.stdout.write(JSON.stringify(lock.withLock(p.value, 25, 2_000, () => ok(true))));
} else {
  process.exit(2);
}
