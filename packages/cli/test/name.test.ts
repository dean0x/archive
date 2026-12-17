import { readFileSync, readdirSync } from 'node:fs';
import { CLI_COMMAND_NAME, PUBLISHED_PACKAGE_NAME } from '@internal/contract';
import { forEachChild, isLiteralTypeNode, isStringLiteralLike, createSourceFile, ScriptTarget } from 'typescript';
import { expect, it } from 'vitest';

const packages = new URL('../../', import.meta.url);

it('maps the contract command to one private bin', () => {
  const manifest: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(manifest).toMatchObject({ name: '@internal/cli', private: true, bin: { [CLI_COMMAND_NAME]: './dist/bin.js' } });
  expect(manifest).toHaveProperty('bin', { [CLI_COMMAND_NAME]: './dist/bin.js' });
});

it('keeps the published names in the contract source', () => {
  const duplicates: string[] = [];
  const files = readdirSync(packages, { recursive: true, encoding: 'utf8' });
  for (const file of files) {
    if (!/^[^/]+\/(?:src\/.*|build)\.[cm]?[jt]sx?$/u.test(file) || file === 'contract/src/names.ts') continue;
    const source = createSourceFile(file, readFileSync(new URL(file, packages), 'utf8'), ScriptTarget.Latest);
    forEachChild(source, function check(node) {
      // A literal type names a property key, as in `Pick<Deps, 'archive'>`. It is no value that a user can see.
      if (isLiteralTypeNode(node)) return;
      if (isStringLiteralLike(node) && (node.text === CLI_COMMAND_NAME || node.text === PUBLISHED_PACKAGE_NAME)) {
        duplicates.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
      }
      forEachChild(node, check);
    });
  }
  expect(duplicates).toEqual([]);
});
