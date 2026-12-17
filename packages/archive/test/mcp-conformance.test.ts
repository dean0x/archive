import { rmSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import type { VersionNegotiationMode } from '@modelcontextprotocol/client';
import { ERROR_MESSAGES, NAMES } from '@internal/contract';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot, initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureIndexed } from '../../../tests/helpers/recall-fixture.js';
import { checkActiveProject } from '../src/project.js';
import { search, show } from '../src/recall/engine.js';
import { INSTRUCTIONS } from '../src/mcp/instructions.js';

// The official client talks to the built bin, the way Claude Code does. Claude Code is built on this SDK. It sends
// a `server/discover` probe first and falls back to `initialize` when the server is not of the newest protocol era.
const bin = fileURLToPath(new URL('../../cli/dist/bin.js', import.meta.url));
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0)) await cleanup(); });

interface Connected {
  readonly client: Client;
  readonly root: string;
  readonly stderr: () => string;
}

async function connect(mode: VersionNegotiationMode): Promise<Connected> {
  const root = initializedRoot(true);
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  captureIndexed(unwrap(checkActiveProject(root)), SESSION, [
    { text: 'the migration failed on the staging database', kind: 'tool_result', tool: 'Bash' },
    { text: 'second turn about the rollback plan', kind: 'assistant' },
  ], { git_branch: 'main' });
  const elsewhere = emptyRoot(false);
  cleanups.push(() => rmSync(elsewhere, { recursive: true, force: true }));
  const transport = new StdioClientTransport({
    command: process.execPath, args: [bin, 'mcp'], cwd: elsewhere, stderr: 'pipe',
    env: { PATH: process.env['PATH'] ?? '', HOME: process.env['HOME'] ?? '', [NAMES.claudeProjectDirEnv]: root },
  });
  let stderr = '';
  transport.stderr?.on('data', (piece: Buffer) => { stderr += piece.toString('utf8'); });
  const client = new Client({ name: 'conformance-test', version: '1.0.0' }, { versionNegotiation: { mode } });
  cleanups.push(() => client.close());
  await client.connect(transport);
  return { client, root, stderr: () => stderr };
}

it.each([
  ['the plain handshake', 'legacy'],
  ['the probe of Claude Code, which falls back to the handshake', 'auto'],
] as const)('gives instructions, only the search and show tools and isError results over %s', async (_name, mode) => {
  const { client, root, stderr } = await connect(mode);
  const p = unwrap(checkActiveProject(root));

  expect(client.getNegotiatedProtocolVersion()).toBe('2025-11-25');
  expect(client.getProtocolEra()).toBe('legacy');
  expect(client.getInstructions()).toBe(INSTRUCTIONS);
  const { tools } = await client.listTools();
  expect(tools.map(tool => tool.name)).toEqual(['search', 'show']);
  expect(tools.every(tool => tool.annotations?.readOnlyHint === true)).toBe(true);

  const searched = await client.callTool({ name: 'search', arguments: { query: 'migration staging' } });
  expect(searched).toMatchObject({ content: [{ type: 'text', text: unwrap(search(p, { query: 'migration staging' })) }] });
  expect(searched.isError ?? false).toBe(false);
  const shown = await client.callTool({ name: 'show', arguments: { citation: `${SESSION.slice(0, 8)}#2`, context: 1 } });
  expect(shown).toMatchObject({ content: [{ type: 'text', text: unwrap(show(p, { citation: `${SESSION.slice(0, 8)}#2`, context: 1 })) }] });

  const refused = await client.callTool({ name: 'search', arguments: { query: 'migration', limit: 9 } });
  expect(refused).toMatchObject({ isError: true, content: [{ type: 'text', text: `LIMIT_TOO_LARGE: ${ERROR_MESSAGES.LIMIT_TOO_LARGE}` }] });
  await expect(client.callTool({ name: 'delete', arguments: {} })).rejects.toThrow();
  await expect(client.ping()).resolves.toBeDefined();
  expect(stderr()).toBe('');
});

it('does not serve the newest protocol era, so a client that pins it fails to connect', async () => {
  await expect(connect({ pin: '2026-07-28' })).rejects.toThrow();
});
