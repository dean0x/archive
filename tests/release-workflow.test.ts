import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { CURATION_PACKAGE_NAME, PUBLISHED_PACKAGE_NAME } from '@internal/contract';
import { describe, expect, it } from 'vitest';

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
    if (!/^[|>]/.test(body)) return [body];
    const indent = (match[1]?.length ?? 0) + (match[2]?.length ?? 0);
    const end = lines.findIndex((next, at) => at > index && next.trim() !== '' && next.search(/\S/) <= indent);
    return [lines.slice(index + 1, end === -1 ? undefined : end).join('\n')];
  });
}

describe('release workflow', () => {
  it('starts only on the two version tag prefixes and grants no permission by default', () => {
    expect(release).toMatch(/^on:\n {2}push:\n {4}tags:\n {6}- "archive-v\*"\n {6}- "curation-v\*"\n\n/m);
    expect(release).toMatch(/^permissions: \{\}$/m);
  });

  it('selects one package from the tag and rejects all other prefixes', () => {
    const verify = jobText(release, 'verify');
    expect(verify).toContain('case "${GITHUB_REF_NAME}" in');
    expect(verify).toMatch(new RegExp(`archive-v\\*\\)[^\\n]*DIR=packages/cli; NAME=${PUBLISHED_PACKAGE_NAME};`));
    expect(verify).toMatch(new RegExp(`curation-v\\*\\)[^\\n]*DIR=packages/curation; NAME=${CURATION_PACKAGE_NAME};`));
    expect(verify).toMatch(/^ +\*\)[\s\S]*?exit 1\s+;;\s+esac/m);
    expect(verify).toContain('git merge-base --is-ancestor "${GITHUB_SHA}" origin/main');
    expect(verify).toContain('"${DIR}/CHANGELOG.md"');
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
    expect(githubRelease).toContain('"${DIR}/CHANGELOG.md"');
    expect(githubRelease).toContain('gh release view "${GITHUB_REF_NAME}"');
    expect(githubRelease).toContain('case "${VERSION}" in');
  });
});
