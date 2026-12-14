import { lstatSync, mkdtempSync, realpathSync, statSync } from 'node:fs';
import { homedir, tmpdir, userInfo } from 'node:os';
import { join } from 'node:path';
import { NAMES } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { OTHER_ID } from '../../../tests/helpers/archive-project.js';
import { createTestProject, fakeHome, installHomeTrap, realSettingsDirs, useHomeTrap } from './fixtures/env.js';

useHomeTrap();

describe('fake home', () => {
  it('is the isolated home and never the real user home', () => {
    expect(fakeHome()).toBe(homedir());
    expect(fakeHome()).not.toBe(userInfo().homedir);
    expect(fakeHome().startsWith(tmpdir())).toBe(true);
  });

  it('puts each test project under the fake home with a checked project reference', () => {
    const { root, project, curationDir } = createTestProject();
    expect(root.startsWith(realpathSync(fakeHome()))).toBe(true);
    expect(project.root).toBe(root);
    expect(curationDir).toBe(join(root, NAMES.dataDir, NAMES.curationDir));
  });
});

describe('home trap', () => {
  it('protects the settings directory of the real home', () => {
    expect(realSettingsDirs()).toEqual([join(userInfo().homedir, '.claude')]);
  });

  it('refuses and records a call that names the protected directory, also through named imports', () => {
    const protectedDir = join(mkdtempSync(join(fakeHome(), 'settings-')), '.claude');
    const trap = installHomeTrap([protectedDir]);
    try {
      expect(() => lstatSync(join(protectedDir, 'settings.json'))).toThrow(/protected settings/);
      expect(() => statSync(protectedDir)).toThrow(/protected settings/);
      expect(trap.violations).toHaveLength(2);
      expect(() => trap.assertClean()).toThrow(/settings\.json/);
    } finally {
      trap.restore();
    }
  });

  it('records a swallowed error so the test still fails', () => {
    const protectedDir = join(mkdtempSync(join(fakeHome(), 'settings-')), '.claude');
    const trap = installHomeTrap([protectedDir]);
    try {
      try { lstatSync(protectedDir); } catch { /* the code under test hides the failure */ }
      expect(() => trap.assertClean()).toThrow(/protected settings/);
    } finally {
      trap.restore();
    }
  });

  it('allows other paths and stops trapping after restore', () => {
    const base = mkdtempSync(join(fakeHome(), 'settings-'));
    const trap = installHomeTrap([join(base, '.claude')]);
    expect(lstatSync(base).isDirectory()).toBe(true);
    trap.restore();
    expect(trap.violations).toEqual([]);
    expect(() => lstatSync(join(base, '.claude'))).toThrow(/ENOENT/);
    expect(trap.violations).toEqual([]);
  });
});

describe('project identity', () => {
  it('gives each test project the shared identity unless the test names another one', () => {
    const shared = createTestProject();
    const named = createTestProject({ projectId: OTHER_ID });
    expect(named.project.projectId).toBe(OTHER_ID);
    expect(shared.project.projectId).not.toBe(OTHER_ID);
  });
});
