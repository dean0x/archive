import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { NAMES, ok } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { checkActiveProject } from '../src/project.js';
import { encodeFolderName, sourceCwd, sourceOwner, sourceRoot } from '../src/capture/source-root.js';
import type { RootCache } from '../src/capture/source-root.js';

let base: string;
beforeEach(() => { base = realpathSync(mkdtempSync(join(homedir(), 'source-root-'))); });
afterEach(() => rmSync(base, { recursive: true }));

function projectsUnder(parent: string): string {
  const folder = join(parent, NAMES.claudeProjectsDir);
  mkdirSync(folder, { recursive: true });
  return realpathSync(folder);
}

describe('sourceRoot', () => {
  it('is the projects folder under HOME/.claude when no config folder is set', () => {
    const projects = projectsUnder(join(base, NAMES.claudeDir));
    expect(unwrap(sourceRoot({ HOME: base }))).toBe(projects);
  });

  it('is the projects folder under CLAUDE_CONFIG_DIR when it is set, and HOME does not matter then', () => {
    const projects = projectsUnder(join(base, 'alt'));
    expect(unwrap(sourceRoot({ HOME: join(base, 'nowhere'), [NAMES.claudeConfigDirEnv]: join(base, 'alt') }))).toBe(projects);
  });

  it('follows a link in the config folder path and gives the real folder', () => {
    const projects = projectsUnder(join(base, 'dotfiles'));
    symlinkSync(join(base, 'dotfiles'), join(base, 'alt'));
    expect(unwrap(sourceRoot({ [NAMES.claudeConfigDirEnv]: join(base, 'alt') }))).toBe(projects);
  });

  it('is not changed by any other variable', () => {
    const projects = projectsUnder(join(base, NAMES.claudeDir));
    const other = projectsUnder(join(base, 'other'));
    const env = {
      HOME: base, ARCHIVE_SOURCE_DIR: other, MEMORY_SOURCE_DIR: other, CLAUDE_PROJECTS_DIR: other,
      XDG_CONFIG_HOME: join(base, 'other'), [NAMES.projectRootEnv]: other,
    };
    expect(unwrap(sourceRoot(env))).toBe(projects);
  });

  it('resolves under the isolated test home, never the real Claude Code folder', () => {
    mkdirSync(join(homedir(), NAMES.claudeDir, NAMES.claudeProjectsDir), { recursive: true });
    const root = unwrap(sourceRoot(process.env));
    expect(root.startsWith(realpathSync(homedir()))).toBe(true);
    expect(root.startsWith(realpathSync(tmpdir()))).toBe(true);
  });

  it.each([
    ['no variable', {}],
    ['an empty HOME', { HOME: '' }],
    ['a relative HOME', { HOME: 'home/user' }],
    ['a relative config folder', { [NAMES.claudeConfigDirEnv]: 'config' }],
    ['a path with a control character', { [NAMES.claudeConfigDirEnv]: '/tmp/a\nb' }],
  ])('refuses %s', (_label, env) => {
    const result = sourceRoot(env);
    expect(result.ok ? 'ok' : result.error.code).toBe('BAD_INPUT');
  });

  it('gives NOT_FOUND when the projects folder is absent', () => {
    const result = sourceRoot({ HOME: base });
    expect(result.ok ? 'ok' : result.error.code).toBe('NOT_FOUND');
  });
});

describe('encodeFolderName', () => {
  it('turns each character outside A-Z, a-z and 0-9 into a dash', () => {
    expect(encodeFolderName('/Users/me/my_project.v2')).toBe('-Users-me-my-project-v2');
    expect(encodeFolderName('/a b/c')).toBe('-a-b-c');
  });
});

describe('sourceCwd and sourceOwner', () => {
  const file = (name: string, content: string): string => {
    const path = join(base, name);
    writeFileSync(path, content, { mode: 0o644 });
    return path;
  };

  it('takes the cwd of the first entry that has one within the first lines', () => {
    const path = file('a.jsonl', `{"type":"summary","summary":"x"}\n\n{"type":"user","cwd":"/work/x"}\n`);
    expect(unwrap(sourceCwd(path))).toBe('/work/x');
  });

  describe('the lead of 16 lines', () => {
    const plain = '{"type":"summary","summary":"x"}';
    const withCwd = '{"type":"user","cwd":"/work/lead"}';
    const many = (text: string, count: number): string[] => Array<string>(count).fill(text);
    const source = (before: readonly string[]): string => file('lead.jsonl', `${[...before, withCwd].join('\n')}\n`);

    it('takes the cwd of an entry on line 16, after 15 entries without one', () => {
      expect(unwrap(sourceCwd(source(many(plain, 15))))).toBe('/work/lead');
    });

    it('refuses a source whose cwd entry is on line 17, after 16 entries without one', () => {
      const result = sourceCwd(source(many(plain, 16)));
      expect(result.ok ? 'ok' : result.error.code).toBe('BAD_INPUT');
    });

    it('counts a blank line as a lead line: the cwd entry on line 16 after 8 blank lines and 7 entries is found', () => {
      expect(unwrap(sourceCwd(source([...many('', 8), ...many(plain, 7)])))).toBe('/work/lead');
    });

    it('counts a blank line as a lead line: the cwd entry on line 17 after 8 blank lines and 8 entries is refused', () => {
      const result = sourceCwd(source([...many('', 8), ...many(plain, 8)]));
      expect(result.ok ? 'ok' : result.error.code).toBe('BAD_INPUT');
    });
  });

  it('takes the cwd of a first entry that is longer than the first head size', () => {
    const big = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(200 * 1024) }, cwd: '/work/big' });
    const path = file('big.jsonl', `${big}\n${JSON.stringify({ type: 'user', cwd: '/work/later' })}\n`);
    expect(unwrap(sourceCwd(path))).toBe('/work/big');
  });

  it('refuses a first entry that has no end within the largest head size', () => {
    const huge = JSON.stringify({ type: 'user', message: { content: 'x'.repeat(2 * 1024 * 1024) }, cwd: '/work/huge' });
    const result = sourceCwd(file('huge.jsonl', `${huge}\n`));
    expect(result.ok ? 'ok' : result.error.code).toBe('BAD_INPUT');
  });

  it.each([
    ['a file with no complete line', '{"type":"user","cwd":"/work/x"}'],
    ['a file with no cwd', '{"type":"user"}\n'],
    ['a cwd that is not text', '{"type":"user","cwd":7}\n'],
    ['a file that is not JSON', 'not json\n'],
    ['an empty file', ''],
  ])('finds no cwd yet in %s', (_label, content) => {
    expect(sourceCwd(file('b.jsonl', content))).toEqual(ok(undefined));
  });

  it('names the owner of a source from its cwd: this project, another one, or not known yet', () => {
    const p = unwrap(checkActiveProject(initializedRoot(true)));
    const other = unwrap(checkActiveProject(initializedRoot(true)));
    const mine = file('c.jsonl', `${JSON.stringify({ type: 'user', cwd: p.root })}\n`);
    const theirs = file('d.jsonl', `${JSON.stringify({ type: 'user', cwd: other.root })}\n`);
    const gone = file('e.jsonl', `${JSON.stringify({ type: 'user', cwd: join(p.root, 'gone') })}\n`);
    const early = file('f.jsonl', '{"type":"mode"}\n');
    const cache: RootCache = new Map();
    expect(sourceOwner(p, mine, cache)).toEqual(ok('this-project'));
    expect(sourceOwner(p, theirs, cache)).toEqual(ok('other'));
    expect(sourceOwner(p, gone, cache)).toEqual(ok('other'));
    expect(sourceOwner(p, early, cache)).toEqual(ok('unknown'));
    expect(cache.size).toBe(3);
    rmSync(p.root, { recursive: true });
    rmSync(other.root, { recursive: true });
  });
});
