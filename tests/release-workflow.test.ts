import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CURATION_PACKAGE_NAME, PUBLISHED_PACKAGE_NAME } from '@internal/contract';
import { describe, expect, it } from 'vitest';
import { SPAWN_KILL_MS } from './helpers/spawn.js';

const workflowDir = fileURLToPath(new URL('../.github/workflows/', import.meta.url));
const workflows = readdirSync(workflowDir)
  .filter((name) => name.endsWith('.yml') || name.endsWith('.yaml'))
  .map((name) => ({ name, text: readFileSync(workflowDir + name, 'utf8') }));
const release = readFileSync(workflowDir + 'release.yml', 'utf8');

/** The text of one job: from its key line to the next job key line, or to the end of the file. */
function jobText(text: string, job: string): string {
  const lines = text.split('\n');
  const start = lines.indexOf(`  ${job}:`);
  expect(start, `job ${job}`).toBeGreaterThan(-1);
  const end = lines.findIndex((line, index) => index > start && /^ {2}[a-z][\w-]*:$/.test(line));
  return lines.slice(start, end === -1 ? undefined : end).join('\n');
}

describe('workflows', () => {
  it.each(workflows)('$name uses no npm token and no registry login', ({ text }) => {
    const code = text
      .split('\n')
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    expect(code).not.toMatch(/NPM_TOKEN|NODE_AUTH_TOKEN|registry-url|_authToken/);
  });

  it.each(workflows)('$name pins each action to a full commit SHA', ({ text }) => {
    const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((match) => match[1]);
    expect(uses.length).toBeGreaterThan(0);
    for (const ref of uses) expect(ref).toMatch(/@[0-9a-f]{40}$/);
  });
});

function runBodies(text: string): string[] {
  const lines = text.split('\n');
  return lines.flatMap((line, index) => {
    const match = /^( *)(- )?run: *(.*)$/.exec(line);
    if (match === null) return [];
    const body = match[3] ?? '';
    if (!/^(?:&[\w-]+ +)?[|>]/.test(body)) return [body];
    const indent = (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
    const end = lines.findIndex((next, at) => at > index && next.trim() !== '' && next.search(/\S/) <= indent);
    return [lines.slice(index + 1, end === -1 ? undefined : end).join('\n')];
  });
}

function stepBody(job: string, name: string): string {
  const lines = jobText(release, job).split('\n');
  const heading = `      - name: ${name}`;
  const start = lines.indexOf(heading);
  expect(start, `${job}: ${name}`).toBeGreaterThanOrEqual(0);
  expect(lines.lastIndexOf(heading), heading).toBe(start);
  const next = lines.findIndex((line, index) => index > start && line.startsWith('      - '));
  const step = lines.slice(start + 1, next === -1 ? undefined : next);
  expect(step.filter((line) => /^ {8}run: (?:&[\w-]+ )?\|$/.test(line)), heading).toHaveLength(1);
  const bodies = runBodies(step.join('\n'));
  expect(bodies, heading).toHaveLength(1);
  const body = bodies[0] ?? '';
  expect(body, heading).toMatch(/^ {10}\S/);
  return body.replace(/^ {10}/gm, '');
}

const fakeNpx = `#!/bin/bash
set -eu
[ "$#" -eq 6 ] && [ "$1 $2 $3 $6" = '-y npm@11.19.1 view --json' ] || exit 90
case "$4 $5" in
  "$NAME@$VERSION version")
    if [ "$EXISTS" = true ]; then
      printf '"%s"\\n' "$VERSION"
    else
      printf '%s\\n' '{"error":{"code":"E404"}}'
      exit 1
    fi
    ;;
  "$NAME dist-tags.latest")
    printf '%s' "$LATEST_RESULT"
    exit "$LATEST_STATUS"
    ;;
  *) exit 91 ;;
esac
`;

function runStep(
  job: string, name: string, env: Readonly<Record<string, string>>,
  fixtures: { readonly changelog?: string; readonly npx?: boolean } = {},
) {
  const body = stepBody(job, name);
  const dir = mkdtempSync(join(tmpdir(), 'archive-release-test-'));
  try {
    const script = join(dir, 'step.sh');
    const output = join(dir, 'output');
    writeFileSync(script, body);
    writeFileSync(output, '');
    if (fixtures.npx) writeFileSync(join(dir, 'npx'), fakeNpx, { mode: 0o700 });
    if (fixtures.changelog !== undefined) {
      const pkg = join(dir, 'packages/cli');
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, 'CHANGELOG.md'), fixtures.changelog);
    }
    const result = spawnSync('bash', ['--noprofile', '--norc', '-eo', 'pipefail', script], {
      cwd: dir, encoding: 'utf8', timeout: SPAWN_KILL_MS, killSignal: 'SIGKILL', maxBuffer: 64 * 1024,
      env: { ...env, PATH: `${dir}${delimiter}${process.env.PATH ?? ''}`, GITHUB_OUTPUT: output, RUNNER_TEMP: dir },
    });
    expect(result.error).toBeUndefined();
    const notes = join(dir, 'release-notes.md');
    return {
      status: result.status, stdout: result.stdout, stderr: result.stderr,
      output: readFileSync(output, 'utf8'),
      notes: fixtures.changelog === undefined ? undefined : readFileSync(notes, 'utf8'),
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('release steps', () => {
  it.each([
    ['archive-v1.2.3', 'packages/cli', PUBLISHED_PACKAGE_NAME, '1.2.3'],
    ['curation-v1.2.3-preview.1', 'packages/curation', CURATION_PACKAGE_NAME, '1.2.3-preview.1'],
  ])('selects the package for %s', (tag, dir, name, version) => {
    const result = runStep('verify', 'Select the release package', { GITHUB_REF_NAME: tag });
    expect(result).toMatchObject({ status: 0, output: `dir=${dir}\nname=${name}\nversion=${version}\n` });
  });

  it.each([
    ['other-v1.2.3', 'Unknown release tag prefix'],
    ['archive-v1.2', 'Release tag needs a version such as 1.2.3 or 1.2.3-preview.1'],
    ['curation-v1.2.3-foo;bar', 'Release tag needs a version such as 1.2.3 or 1.2.3-preview.1'],
  ])('rejects the tag %s', (tag, error) => {
    const result = runStep('verify', 'Select the release package', { GITHUB_REF_NAME: tag });
    expect(result).toMatchObject({ status: 1, output: '', stdout: `::error::${error}\n` });
  });

  it.each([
    ['1.2.3', 'latest'], ['1.2.3-preview.1', 'preview'], ['1.2.3-latest.1', 'next'],
    ['1.2.3-x', 'next'], ['1.2.3-X', 'next'], ['1.2.3-*', 'next'],
    ['1.2.3-v1', 'next'], ['1.2.3-1beta', 'next'],
  ])('selects the npm dist-tag for %s', (version, tag) => {
    const result = runStep('publish', 'Select the npm dist-tag', { VERSION: version });
    expect(result).toMatchObject({ status: 0, output: `tag=${tag}\n` });
  });

  it.each([
    {
      label: 'copies only the requested section', status: 0, error: '', notes: '\n- Exact notes.\n',
      changelog: '## [Unreleased]\n\n## [1.2.3] - DATE\n\n- Exact notes.\n## [1.2.2] - DATE\n- Older notes.\n',
    },
    {
      label: 'rejects a heading within a line', status: 1, notes: '',
      error: '::error::The package changelog has no section for this version\n',
      changelog: '- Example: ## [1.2.3] - DATE\n- Not the notes.\n',
    },
    {
      label: 'rejects a section with no notes', status: 1, notes: '\n \t\n',
      error: '::error::The package changelog has no notes for this version\n',
      changelog: '## [1.2.3] - DATE\n\n \t\n## [1.2.2] - DATE\n- Older notes.\n',
    },
  ])('$label in verify', ({ changelog, status, error, notes }) => {
    const result = runStep('verify', 'Extract the release notes', { DIR: 'packages/cli', VERSION: '1.2.3' }, { changelog });
    expect(result).toMatchObject({ status, stdout: error, notes });
  });

  const notNewer = '::error::The release version is not newer than latest\n';
  it.each([
    { label: 'accepts a newer version', reply: '"1.2.9"', code: '0', status: 0 },
    { label: 'rejects an older version', reply: '"1.2.11"', code: '0', status: 1, error: notNewer },
    { label: 'rejects an equal version', reply: '"1.2.10"', code: '0', status: 1, error: notNewer },
    { label: 'accepts a package without latest', reply: '', code: '0', status: 0 },
    { label: 'accepts an absent package', reply: '{"error":{"code":"E404"}}', code: '1', status: 0 },
    {
      label: 'fails on another npm error', reply: '{"error":{"code":"E500"}}', code: '1', status: 1,
      error: '::error::Cannot verify the latest version on npm\n',
    },
    {
      label: 'fails on an invalid latest version', reply: '"unexpected"', code: '0', status: 1,
      error: '::error::npm did not return a release version for latest\n',
    },
    { label: 'skips a version that exists', reply: '', code: '1', status: 0, exists: 'true' },
    { label: 'does not check latest for a pre-release', reply: '', code: '1', status: 0, tag: 'next' },
  ])('$label', ({ reply, code, status, error, exists = 'false', tag = 'latest' }) => {
    const result = runStep('publish', 'Check for the package version on npm', {
      NAME: PUBLISHED_PACKAGE_NAME, VERSION: tag === 'latest' ? '1.2.10' : '1.2.10-next', NPM_DIST_TAG: tag,
      EXISTS: exists, LATEST_RESULT: reply, LATEST_STATUS: code,
    }, { npx: true });
    expect(result).toMatchObject({
      status,
      stdout: error ?? (exists === 'true' ? 'This package version exists on npm. Skip publish.\n' : ''),
      output: status === 0 ? `skip=${exists}\n` : '',
    });
  });
});

describe('release workflow', () => {
  it('starts only on the two version tag prefixes and grants no permission by default', () => {
    expect(release).toMatch(/^on:\n {2}push:\n {4}tags:\n {6}- "archive-v\*"\n {6}- "curation-v\*"\n\n/m);
    expect(release).toMatch(/^permissions: \{\}$/m);
  });

  it('requires the tag commit on main', () => {
    expect(jobText(release, 'verify')).toContain('git merge-base --is-ancestor "${GITHUB_SHA}" origin/main');
  });

  it('exports the package data and uploads the checked tarball', () => {
    const verify = jobText(release, 'verify');
    for (const field of ['dir', 'name', 'version', 'tarball', 'sha256']) {
      expect(verify).toMatch(new RegExp(`^ {6}${field}: \\u0024\\{\\{ steps\\.`, 'm'));
    }
    expect(verify).toContain('node scripts/pack-check.ts "${DIR}" --out "${RUNNER_TEMP}/pack"');
    expect(verify).toMatch(/sha256sum[^\n]*pack\/\$\{TARBALL\}/);
    expect(verify).toContain('uses: actions/upload-artifact@');
    expect(verify).toContain('if-no-files-found: error');
    expect(verify).toMatch(/^ {10}retention-days: 7$/m);
    expect(verify.indexOf('- name: Extract the release notes')).toBeLessThan(verify.indexOf('- name: Upload the checked tarball'));
  });

  it('gives the OIDC permission only to the publish job, in the npm-publish environment', () => {
    expect(release.match(/id-token: write/g)).toHaveLength(1);
    const publish = jobText(release, 'publish');
    expect(publish).toContain('id-token: write');
    expect(publish).toContain('environment: npm-publish');
    expect(publish).toContain('needs: verify');
  });

  it('checks the downloaded tarball and publishes that same file without the workspace', () => {
    const publish = jobText(release, 'publish');
    expect(publish).not.toMatch(/actions\/checkout@|npm ci|npm run build|--workspace/);
    expect(publish).toContain('uses: actions/download-artifact@');
    expect(publish).toContain('sha256sum -c');
    expect(publish).toMatch(/npm@11\.19\.1 publish "\$\{RUNNER_TEMP\}\/pack\/\$\{TARBALL\}" --ignore-scripts --provenance --access public --tag/);
  });

  it('skips npm publish only when the exact version exists and accepts only E404 as absence', () => {
    const publish = jobText(release, 'publish');
    expect(publish).toContain('npm@11.19.1 view "${NAME}@${VERSION}" version --json');
    expect(publish).toContain('.[0] == $version');
    expect(publish).toContain('.error.code == "E404"');
    expect(publish).toContain("if: steps.lookup.outputs.skip == 'false'");
  });

  it('passes workflow values to shell steps through the environment', () => {
    const bodies = runBodies(release);
    expect(bodies.length).toBeGreaterThan(0);
    for (const body of bodies) expect(body).not.toContain('${{');
  });

  it('creates an absent GitHub release after publish and uses that package’s changelog', () => {
    const githubRelease = jobText(release, 'github-release');
    expect(githubRelease).toContain('needs: [verify, publish]');
    expect(githubRelease).toContain('run: *release-notes');
    expect(githubRelease).toContain('--notes-file "${RUNNER_TEMP}/release-notes.md"');
    expect(githubRelease).toContain('gh release view "${GITHUB_REF_NAME}"');
    expect(githubRelease).toContain('case "${VERSION}" in');
  });
});
