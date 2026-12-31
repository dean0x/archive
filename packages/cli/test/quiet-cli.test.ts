import { rmSync } from 'node:fs';
import { afterEach, expect, it } from 'vitest';
import { emptyRoot } from '../../../tests/helpers/archive-project.js';
import { runBuiltCommand } from '../../../tests/helpers/built-bin.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { useFakeClaude } from '../../../tests/helpers/fake-claude.js';

// Each command runs the built bin: run `npm run build` first.

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
// The curation install needs a trusted `claude` file on the search path. The tests use the fake one.
useFakeClaude();

/** Each command of a person, in an order in which each one finds what it needs, with its exit status. */
const COMMANDS: readonly (readonly [status: number, ...args: string[]])[] = [
  [0, 'init'],
  [0, 'doctor'],
  [1, 'recall', 'search', 'invented'],
  [1, 'recall', 'show', `${SESSION}#1`],
  [0, 'notes'],
  [1, 'add', '--held', SESSION],
  [0, 'forget', '--match', 'invented'],
  [0, 'forget', SESSION],
  [0, 'redact', '--rerun'],
  [0, 'reindex'],
  [0, 'curation', 'status'],
  [0, 'uninstall'],
  [0, 'init'],
  [0, 'uninstall', '--purge'],
  // With no project left, both take their other way to SQLite.
  [1, 'doctor'],
  [0, 'uninstall'],
];

it('prints no notice of Node about SQLite from any command of a person', () => {
  const root = emptyRoot(true);
  roots.push(root);

  const runs = COMMANDS.map(([, ...args]) => ({ command: args.join(' '), run: runBuiltCommand(root, ...args) }));

  expect(runs.map(({ command, run }) => [command, run.status]))
    .toEqual(COMMANDS.map(([status, ...args]) => [args.join(' '), status]));
  expect(runs.filter(({ run }) => run.stderr.includes('SQLite')).map(({ command }) => command)).toEqual([]);
});
