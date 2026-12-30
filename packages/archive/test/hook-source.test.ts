import { mkdirSync, mkdtempSync, realpathSync, symlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, relative } from 'node:path';
import { NAMES, err, ok } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { PROJECT_ID } from '../../../tests/helpers/archive-project.js';
import { transcriptPath } from '../../../tests/helpers/claude-payload.js';
import { checkSessionPath } from '../src/hook-source.js';

const CLAUDE = ok({ kind: 'claude-code' });
const OTHER = ok({ kind: 'other' });
const LEAF = `${PROJECT_ID}${NAMES.jsonlSuffix}`;

const defaultConfig = (): string => join(homedir(), NAMES.claudeDir);
const projects = (config = defaultConfig()): string => join(config, NAMES.claudeProjectsDir);
const check = (path: unknown, config?: string) => checkSessionPath({ transcript_path: path }, config);

/** A config folder that is a link: the written form and the form with its links resolved. */
function linkedConfig(): { readonly written: string; readonly resolved: string } {
  const folder = mkdtempSync(join(homedir(), 'linked-config-'));
  const real = join(folder, 'real');
  const written = join(folder, 'link');
  mkdirSync(real);
  symlinkSync(real, written, 'dir');
  return { written, resolved: realpathSync(real) };
}

describe('a path of a session file in the config folder', () => {
  it('is the proof, with no file and no config folder', () => {
    expect(check(transcriptPath())).toEqual(CLAUDE);
  });

  it.each(['/', '//'])('has one slash when CLAUDE_CONFIG_DIR ends with %j', end => {
    const config = join(homedir(), 'other-config');

    expect(check(transcriptPath(PROJECT_ID, config), `${config}${end}`)).toEqual(CLAUDE);
  });

  it('can have the written form or the resolved form of a config folder that is a link', () => {
    const { written, resolved } = linkedConfig();

    expect(check(transcriptPath(PROJECT_ID, written), written)).toEqual(CLAUDE);
    expect(check(transcriptPath(PROJECT_ID, resolved), written)).toEqual(CLAUDE);
  });

  it('can write an accent of the config folder in the other Unicode form', () => {
    const config = join(homedir(), 'caf\u00e9');

    expect(check(transcriptPath(PROJECT_ID, config), config.normalize('NFD'))).toEqual(CLAUDE);
    expect(check(transcriptPath(PROJECT_ID, config.normalize('NFD')), config)).toEqual(CLAUDE);
  });

  it('is in the default folder when CLAUDE_CONFIG_DIR is empty', () => {
    expect(check(transcriptPath(), '')).toEqual(CLAUDE);
  });

  it('can have the name of any one folder, and a file name that is not the session of the payload', () => {
    const path = join(projects(), '-another-project', `fedcba98-1234-4234-8234-123456789abc${NAMES.jsonlSuffix}`);

    expect(checkSessionPath({ session_id: PROJECT_ID, transcript_path: path })).toEqual(CLAUDE);
  });

  it('is compared as text: the file may be a folder', () => {
    const path = transcriptPath(PROJECT_ID, join(homedir(), 'text-only'));
    mkdirSync(path, { recursive: true });

    expect(check(path, join(homedir(), 'text-only'))).toEqual(CLAUDE);
  });
});

describe('any other path', () => {
  it.each([
    ['a relative config folder', () => transcriptPath(), () => relative(process.cwd(), defaultConfig())],
    ['a relative config folder and path', () => join('rel', NAMES.claudeProjectsDir, 'a', LEAF), () => 'rel'],
    ['the default folder when the config folder is another one', () => transcriptPath(), () => join(homedir(), 'elsewhere')],
  ])('is not the proof: %s', (_name, path, config) => {
    expect(check(path(), config())).toEqual(OTHER);
  });

  it.each([
    ['no project folder', () => `${projects()}/${LEAF}`],
    ['a deeper path', () => `${projects()}/a/b/${LEAF}`],
    ['a subagent file', () => `${projects()}/a/${PROJECT_ID}/${NAMES.subagentsDir}/agent-a1.jsonl`],
    ['a step up to the same folder', () => `${projects()}/a/../a/${LEAF}`],
    ['a step up as the folder name', () => `${projects()}/../${LEAF}`],
    ['a dot as the folder name', () => `${projects()}/./${LEAF}`],
    ['two slashes', () => `${projects()}//a/${LEAF}`],
    ['a slash at the end', () => `${projects()}/a/${LEAF}/`],
    ['another suffix', () => `${projects()}/a/${PROJECT_ID}.json`],
    ['a second suffix', () => `${projects()}/a/${LEAF}.bak`],
    ['a name that is no UUID', () => `${projects()}/a/session.jsonl`],
    ['a UUID in capital letters', () => `${projects()}/a/${LEAF.toUpperCase().replace('.JSONL', '.jsonl')}`],
    ['a relative path', () => `${NAMES.claudeDir}/${NAMES.claudeProjectsDir}/a/${LEAF}`],
    ['the folder of a project that is not the config folder', () => `${join(homedir(), 'work', NAMES.claudeDir)}/${NAMES.claudeProjectsDir}/a/${LEAF}`],
    ['the path of another program', () => `${homedir()}/.codex/sessions/2026/12/01/rollout-${LEAF}`],
    ['an empty text', () => ''],
    ['a number', () => 5],
    ['an object', () => ({ path: transcriptPath() })],
  ])('is not the proof: %s', (_name, path) => {
    expect(check(path())).toEqual(OTHER);
  });
});

it.each([
  ['absent', { session_id: PROJECT_ID }],
  ['null', { session_id: PROJECT_ID, transcript_path: null }],
])('gives the other fields when the path is %s', (_name, input) => {
  expect(checkSessionPath(input)).toEqual(ok({ kind: 'absent', rest: { session_id: PROJECT_ID } }));
});

it.each([
  [null], ['text'], [5], [true], [[]], [[{ transcript_path: '/a' }]],
])('gives BAD_INPUT for %j, which is no JSON object', input => {
  expect(checkSessionPath(input)).toEqual(err('BAD_INPUT'));
});
