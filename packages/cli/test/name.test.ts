import { readFileSync, readdirSync } from 'node:fs';
import { sep } from 'node:path';
import { CLI_COMMAND_NAME, CURATION_PACKAGE_NAME, PUBLISHED_PACKAGE_NAME } from '@internal/contract';
import { createSourceFile, forEachChild, isCallExpression, isImportDeclaration, isLiteralTypeNode, isStringLiteralLike, ScriptTarget, SyntaxKind } from 'typescript';
import { expect, it } from 'vitest';

const packages = new URL('../../', import.meta.url);

it('maps the contract command to one published bin', () => {
  const manifest: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  expect(manifest).toHaveProperty('name', PUBLISHED_PACKAGE_NAME);
  expect(manifest).not.toHaveProperty('private');
  expect(manifest).toHaveProperty('bin', { [CLI_COMMAND_NAME]: './dist/bin.js' });
});

it('maps the curation package to the contract name without a bin', () => {
  const manifest: unknown = JSON.parse(readFileSync(new URL('curation/package.json', packages), 'utf8'));
  expect(manifest).toHaveProperty('name', CURATION_PACKAGE_NAME);
  expect(manifest).not.toHaveProperty('private');
  expect(manifest).not.toHaveProperty('bin');
});

it('keeps the published names in the contract source', () => {
  const duplicates: string[] = [];
  const files = readdirSync(packages, { recursive: true, encoding: 'utf8' }).map(file => file.replaceAll(sep, '/'));
  expect(files).toContain('cli/src/bin.ts');
  for (const file of files) {
    if (!/^[^/]+\/(?:src\/.*|build)\.[cm]?[jt]sx?$/u.test(file) || file === 'contract/src/names.ts') continue;
    const source = createSourceFile(file, readFileSync(new URL(file, packages), 'utf8'), ScriptTarget.Latest, true);
    forEachChild(source, function check(node) {
      // A literal type names a property key, as in `Pick<Deps, 'archive'>`. It is no value that a user can see.
      if (isLiteralTypeNode(node)) return;
      if (isStringLiteralLike(node)) {
        const parent = node.parent;
        const importSpecifier = (isImportDeclaration(parent) && parent.moduleSpecifier === node) ||
          (isCallExpression(parent) && parent.expression.kind === SyntaxKind.ImportKeyword && parent.arguments[0] === node);
        if (node.text === CLI_COMMAND_NAME || node.text === PUBLISHED_PACKAGE_NAME ||
            (node.text === CURATION_PACKAGE_NAME && !importSpecifier)) {
          duplicates.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1}`);
        }
      }
      forEachChild(node, check);
    });
  }
  expect(duplicates).toEqual([]);
});
