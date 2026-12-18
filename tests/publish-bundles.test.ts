import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, realpathSync } from 'node:fs';
import { isBuiltin } from 'node:module';
import { MessageChannel, Worker } from 'node:worker_threads';
import { CURATION_PACKAGE_NAME, PUBLISHED_PACKAGE_NAME } from '@internal/contract';
import { preProcessFile } from 'typescript';
import { expect, it } from 'vitest';

const root = new URL('../', import.meta.url);
const cli = new URL('packages/cli/', root);
const curation = new URL('packages/curation/', root);
const marker = '/*! curation-library-bundle */';

it('links both published packages at the workspace root without a nested curation copy', () => {
  expect(realpathSync(new URL(`node_modules/${PUBLISHED_PACKAGE_NAME}`, root))).toBe(realpathSync(cli));
  expect(realpathSync(new URL(`node_modules/${CURATION_PACKAGE_NAME}`, root))).toBe(realpathSync(curation));
  expect(existsSync(new URL(`node_modules/${CURATION_PACKAGE_NAME}`, cli))).toBe(false);
});

it.each([['CLI', cli], ['curation', curation]] as const)('uses only built-in modules and local chunks in %s', (_name, folder) => {
  const dist = new URL('dist/', folder);
  const files = readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter(file => file.endsWith('.js'));
  expect(files.length).toBeGreaterThan(0);
  const invalid: string[] = [];
  for (const file of files) {
    const url = new URL(file, dist);
    const source = readFileSync(url, 'utf8');
    for (const { fileName } of preProcessFile(source, true, true).importedFiles) {
      if (isBuiltin(fileName)) continue;
      const target = new URL(fileName, url);
      if (!fileName.startsWith('./') || !target.href.startsWith(dist.href) || !existsSync(target)) {
        invalid.push(`${file} -> ${fileName}`);
      }
    }
    for (const [, , path] of source.matchAll(/\bnew\s+URL\s*\(\s*(['"])(\.\/[^'"\r\n]+\.js)\1\s*,\s*import\.meta\.url\s*\)/g)) {
      if (path === undefined) continue;
      const target = new URL(path, url);
      if (!target.href.startsWith(dist.href) || !existsSync(target)) invalid.push(`${file} -> ${path}`);
    }
  }
  expect(invalid).toEqual([]);
});

it('marks the library bundle but keeps it out of the CLI bundle', () => {
  const dist = new URL('dist/', cli);
  expect(readFileSync(new URL('dist/index.js', curation), 'utf8')).toContain(marker);
  for (const file of readdirSync(dist, { recursive: true, encoding: 'utf8' }).filter(path => path.endsWith('.js'))) {
    expect(readFileSync(new URL(file, dist), 'utf8'), file).not.toContain(marker);
  }
});

it('ships the library entry and all three worker entries', () => {
  expect(readdirSync(new URL('dist/', curation))).toEqual(expect.arrayContaining([
    'index.js', 'curation-match-worker.js', 'match-worker.js', 'worker-entry.js',
  ]));
});

it('matches text in the published curation worker', async () => {
  const entry = new URL('dist/curation-match-worker.js', curation);
  expect(existsSync(entry)).toBe(true);
  const channel = new MessageChannel();
  const signal = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
  const worker = new Worker(entry, {
    workerData: { signal, port: channel.port2, source: '^match$', flags: 'u' },
    transferList: [channel.port2],
  });
  try {
    const reply = once(channel.port1, 'message', { signal: AbortSignal.timeout(5_000) });
    channel.port1.postMessage({ texts: ['skip', 'match', 'also skip'] });
    await expect(reply).resolves.toEqual([{ hits: [1] }]);
  } finally {
    channel.port1.close();
    await worker.terminate();
  }
});

it('gives both packages the full workspace license', () => {
  const license = readFileSync(new URL('LICENSE', root));
  for (const folder of [cli, curation]) {
    expect(readFileSync(new URL('LICENSE', folder)).equals(license)).toBe(true);
  }
});
