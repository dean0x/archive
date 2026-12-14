import { mkdtempSync, rmSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll } from 'vitest';

// Vitest loads this file before each test file. Do not load application code here.
const home = mkdtempSync(join(tmpdir(), 'archive-test-home-'));

for (const key of Object.keys(process.env)) {
  if (key.startsWith('CLAUDE_') || key.startsWith('GIT_') ||
      key === 'XDG_CONFIG_HOME' || key === 'ARCHIVE_INTERNAL') {
    delete process.env[key];
  }
}
process.env.HOME = home;
process.env.GIT_CONFIG_NOSYSTEM = '1';

if (homedir() !== home) {
  rmSync(home, { recursive: true, force: true });
  throw new Error('Test HOME isolation failed');
}

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});
