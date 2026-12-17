import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

describe('release workflow', () => {
  it('starts only on a version tag and grants no permission by default', () => {
    expect(release).toMatch(/^on:\n {2}push:\n {4}tags:\n {6}- "v\*"\n/m);
    expect(release).toMatch(/^permissions: \{\}$/m);
  });

  it('gives the OIDC permission only to the publish job, in the npm-publish environment', () => {
    expect(release.match(/id-token: write/g)).toHaveLength(1);
    const publish = jobText(release, 'publish');
    expect(publish).toContain('id-token: write');
    expect(publish).toContain('environment: npm-publish');
    expect(publish).toContain('needs: verify');
    expect(publish).toContain('npm ci --ignore-scripts');
    expect(publish).toMatch(/publish --workspace "\$\{PACKAGE_DIR\}" --provenance --access public/);
  });

  it('creates the GitHub release only after the publish', () => {
    expect(jobText(release, 'github-release')).toContain('needs: publish');
  });
});
