import { readFileSync, readdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { err, ok, parseAgentKey } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { agentSession, called, resulted } from '../../../tests/helpers/agent-session.js';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureSession, storedEvents } from '../../../tests/helpers/session-capture.js';
import { assistantEntry, resultEntry, toolUse, userEntry } from '../../../tests/helpers/transcript.js';
import { writeSession } from '../../../tests/helpers/worker-fixture.js';
import { sessionIdFor } from '../src/agents/identity.js';
import { checkActiveProject } from '../src/project.js';
import { redactText } from '../src/redact/engine.js';
import * as listedParts from '../src/redact/listed-parts.js';
import { rerunRedaction } from '../src/redact/rerun.js';
import { RULESET_ID, RULESET_VERSION } from '../src/redact/rules.js';
import type { ThreadRunner } from '../src/redact/runner.js';
import { LISTED_FILE_DROP as DROP } from '../src/redact/secret-files.js';
import { repairAtStart } from '../src/store/repair.js';

const FOLDER = '/work/shop';

/** The lines after the cut. The cut text is cut no further, and a text with nothing listed comes back as it is. */
function cut(lines: readonly string[], folder = FOLDER): string[] {
  const once = listedParts.withoutListedParts(lines.join('\n'), folder);
  expect(listedParts.withoutListedParts(once, folder)).toBe(once);
  return once.split('\n');
}

const stays = (lines: readonly string[], folder = FOLDER): void => {
  expect(cut(lines, folder)).toEqual([...lines]);
};

const diffLine = (name: string): string => `diff --git a/${name} b/${name}`;
const diffOf = (name: string): string[] => [
  diffLine(name), 'index 1a2b3c4..5d6e7f8 100644', `--- a/${name}`, `+++ b/${name}`, '@@ -1 +1 @@',
  `-old words of ${name}`, `+new words of ${name}`, ' kept context',
];
const dropped = (name: string): string[] => [diffLine(name), DROP];
const HASH = 'b'.repeat(40);

describe('a diff', () => {
  const [A, B, C] = [diffOf('.env'), diffOf('src/a.ts'), diffOf('src/b.ts')];

  it.each([
    ['first', [A, B, C], [dropped('.env'), B, C]],
    ['in the middle', [B, A, C], [B, dropped('.env'), C]],
    ['last', [B, C, A], [B, C, dropped('.env')]],
    ['twice in turn', [A, diffOf('keys/id_rsa'), B], [dropped('.env'), dropped('keys/id_rsa'), B]],
  ])('loses the part of a listed file that stands %s', (_name, parts, kept) => {
    expect(cut(parts.flat())).toEqual(kept.flat());
  });

  it.each([`commit ${HASH}`, `commit ${'c'.repeat(64)} (HEAD -> main)`])(
    'ends a listed part at `%s`, and keeps the next message', commit => {
      const next = [commit, 'Author: A <a@example.test>', '', '    the next message', ''];
      expect(cut([...A, ...next, ...B])).toEqual([...dropped('.env'), ...next, ...B]);
    },
  );

  it('ends no listed part at a line that only starts like a commit', () => {
    expect(cut([...A, 'commit to this later', `commit ${'d'.repeat(39)}`])).toEqual(dropped('.env'));
  });

  it.each(['diff --cc .env', 'diff --combined config/prod.tfvars'])('reads the name of `%s`', line => {
    const merged = [line, 'index 1a2b3c4,5d6e7f8..9a9a9a9', '@@@ -1,1 -1,1 +1,1 @@@', '- words', ' +words'];
    expect(cut([...B, ...merged, ...C])).toEqual([...B, line, DROP, ...C]);
  });

  it.each([
    ['no prefix', 'diff --git .env .env'],
    ['no prefix and a path with a space', 'diff --git my keys/server.pem my keys/server.pem'],
    ['a path with a space', 'diff --git a/my config/.env b/my config/.env'],
    ['quoted names', 'diff --git "a/caf\\303\\251/.env" "b/caf\\303\\251/.env"'],
    ['a path of Windows', 'diff --git a/conf\\.env b/conf\\.env'],
  ])('reads a diff line with %s', (_name, line) => {
    expect(cut([line, '@@ -1 +1 @@', '+words'])).toEqual([line, DROP]);
  });

  it.each([
    ['from a listed name', 'diff --git a/.env b/settings.txt', ['rename from .env', 'rename to settings.txt']],
    ['to a listed name', 'diff --git a/x b/y', ['rename from x', 'rename to .env']],
    ['copied from a listed name', 'diff --git a/x b/y', ['copy from .env', 'copy to y']],
    ['with the name below it only', 'diff --git a/x b/y', ['--- a/.env\t2026-01-01', '+++ /dev/null']],
  ])('drops a renamed file %s', (_name, line, headers) => {
    expect(cut([line, 'similarity index 90%', ...headers, '@@ -1 +1 @@', '+words'])).toEqual([line, DROP]);
  });

  it('takes no name from the lines below the first `@@`', () => {
    stays([...B, '--- a/.env', '+++ b/.env', '-.env:3:words', '\\ No newline at end of file']);
  });

  it('keeps the lines of a diff that is not listed, also where they look like a search', () => {
    stays([...diffOf('notes.md'), '+.env:1:words', ' .env:2:words', '-id_rsa:words', '@@ -9 +9 @@ .env:1:x']);
  });

  it('tests the lines of a search after the diff', () => {
    expect(cut([...B, '.env:3:words'])).toEqual([...B, `.env:3:${DROP}`]);
  });

  it('reads the lines through color codes, and keeps the bytes of the lines that stay', () => {
    const colored = (line: string) => `\u001b[1m${line}\u001b[m\u001b[K`;
    const kept = [colored(diffLine('src/a.ts')), '\u001b[32m+words\u001b[m'];
    expect(cut([colored(diffLine('.env')), '\u001b[32m+words\u001b[m', ...kept]))
      .toEqual([colored(diffLine('.env')), DROP, ...kept]);
  });

  it('reads the lines of a text with `\\r\\n`', () => {
    const text = [...A, ...B].map(line => `${line}\r`);
    expect(cut(text)).toEqual([`${diffLine('.env')}\r`, DROP, ...B.map(line => `${line}\r`)]);
  });

  const COUNTED = [diffLine('.env'), '--- a/.env', '+++ b/.env', '@@ -1 +1 @@', '-PORT=1', '+PORT=2'];

  it.each([
    ['a report after `git diff; npm test`', ['', '> shop@1.0.0 test', ' Tests  12 passed (12)']],
    ['the text after an example in a fence', ['```', '', '## Next steps', 'Start the server.']],
    ['the next subject of `git log -p --oneline`', ['1a2b3c4 feat: add the cart', ...diffOf('src/a.ts')]],
  ])('ends a listed part where its counts end, and keeps %s', (_name, after) => {
    expect(cut([...COUNTED, ...after])).toEqual([...dropped('.env'), ...after]);
  });

  it('counts each hunk, with an empty line and a file with no last newline', () => {
    const hunks = [diffLine('.env'), '@@ -1,2 +1,3 @@ title', ' a', '', '+b', '@@ -9 +10,0 @@', '-c', '\\ No newline at end of file'];
    expect(cut([...hunks, 'done'])).toEqual([...dropped('.env'), 'done']);
  });

  it.each([
    ['a context line after the counts', ['@@ -1 +1 @@', '-a', '+b', ' more']],
    ['a removed line after the counts', ['@@ -1 +1 @@', '-a', '+b', '-more']],
    ['an added line after the counts', ['@@ -1 +1 @@', '-a', '+b', '+more']],
    ['a line of `@` after the counts', ['@@ -1 +1 @@', '-a', '+b', '@ more']],
    ['a hunk header after the counts that can not be read', ['@@ -1 +1 @@', '-a', '+b', '@@ -x +1 @@']],
    ['a line of a backslash after the counts', ['@@ -1 +1 @@', '-a', '+b', '\\ other']],
    ['no hunk', ['Binary files a/.env and b/.env differ']],
    ['a first hunk header that can not be read', ['@@ -1 @@']],
    ['another first character in a hunk', ['@@ -2 +2 @@', 'words']],
    ['a count below 0', ['@@ -1,0 +1 @@', '-a']],
    ['a cut in the middle of a line', ['@@ -1 +1 @@', '-a', '+b ... [42 chars truncated] ...']],
    ['lines that are left out after the counts', ['@@ -1 +1 @@', '-a', '+b', '... 9 lines omitted ...']],
  ])('keeps the end at the next diff where a hunk is not clear: %s', (_name, body) => {
    expect(cut([diffLine('.env'), ...body, 'done', ...diffOf('src/a.ts')])).toEqual([...dropped('.env'), ...diffOf('src/a.ts')]);
  });

  it('keeps the end at the next diff for a merge diff', () => {
    expect(cut(['diff --cc .env', '@@@ -1 -1 +1 @@@', '- a', ' +b', 'words', '', 'more'])).toEqual(['diff --cc .env', DROP]);
  });

  it.each([diffLine('src/a.ts'), `commit ${HASH}`])('ends a listed part inside a count at `%s`', line => {
    const after = [line, '', 'words'];
    expect(cut([diffLine('.env'), '@@ -1,9 +1,9 @@', ' a', ...after])).toEqual([...dropped('.env'), ...after]);
  });

  it('keeps the text after a marker that stands directly below a diff line', () => {
    stays([...dropped('.env'), ' Tests  12 passed (12)', 'done']);
  });

  it.each([
    ['in the first line', ['diff --git "a/credentials-\\303\\251t\\303\\251.json" "b/credentials-\\303\\251t\\303\\251.json"']],
    ['after a dot', ['diff --git "a/.env.caf\\303\\251" "b/.env.caf\\303\\251"']],
    ['next to a name with no quotes', ['diff --git a/x "b/.env.caf\\303\\251"']],
    ['in the lines `---` and `+++`', ['diff --git a/x b/y', '--- "a/.env.\\303\\251"\t', '+++ /dev/null']],
    ['in a rename', ['diff --git a/x b/y', 'rename from x', 'rename to "my \\"old\\" keys\\\\\\t/.env.\\303\\251"']],
    ['in a copy', ['diff --git a/x b/y', 'copy from "id_rsa.\\303\\251"', 'copy to y']],
  ])('reads a name that Git writes with quotes %s', (_name, headers) => {
    expect(cut([...headers, '@@ -1 +1 @@', '+words'])).toEqual([headers[0], DROP]);
  });

  it('reads a line that starts with one `@` after a diff as no diff text', () => {
    expect(cut([...B, '@shop/api/.env:3:words'])).toEqual([...B, `@shop/api/.env:3:${DROP}`]);
  });
});

describe('a search with line numbers', () => {
  it.each([
    ['.env:3:words', '.env:3:'], ['config/.env-4-words', 'config/.env-4-'], ['C:\\work\\.env:3:words', 'C:\\work\\.env:3:'],
    ['HEAD:.env:3:words', 'HEAD:.env:3:'], ['HEAD:.env-3-words', 'HEAD:.env-3-'], ['keys/server.pem:3:5:words', 'keys/server.pem:3:'],
    ['run-1-of/.env-12-words', 'run-1-of/.env-12-'], ['.env-3-see http://host:80:words', '.env-3-'],
    ['\u001b[35m.env\u001b[m\u001b[36m:\u001b[m\u001b[32m3\u001b[m\u001b[36m:\u001b[mwords', '.env:3:'],
  ])('keeps the place of `%j` and drops its text', (line, place) => {
    expect(cut([line])).toEqual([`${place}${DROP}`]);
  });

  it('makes one line of the lines of one listed file that follow each other', () => {
    expect(cut(['.env:1:a', '.env:2:b', '.env-3-c', 'src/a.ts:1:d', '.env:9:e', 'id_rsa:1:f', '--', 'id_rsa:5:g']))
      .toEqual([`.env:1:${DROP}`, 'src/a.ts:1:d', `.env:9:${DROP}`, `id_rsa:1:${DROP}`, '--', `id_rsa:5:${DROP}`]);
  });

  it('keeps the lines of other files', () => {
    stays(['src/env.ts:3:const a = 1', 'src/a.ts-4-// .env', '2026-01-01 12:30:45 started', 'a.ts:12:5 - error']);
  });

  it.each([
    'Credentials expire at 12:30:45 and the job starts again.',
    '    Credentials moved on 2026-01-02, see the release notes.',
    '| /credentials | 2026-01-02 | gives the account of the user |',
    'GET /v1/credentials at 2026-01-02 took 30 ms and gave 500',
    '{"path":"src/credentials.ts","changed":"2026-01-02T12:30:45Z"}',
    'see `credentials` at 12:30:45',
  ])('keeps words before a number that can be no file name: %j', line => {
    stays([line]);
  });

  it.each([
    ['my key.pem:3:words', 'my key.pem:3:'], ['credentials old.json:3:words', 'credentials old.json:3:'],
    ['my app/.env-4-words', 'my app/.env-4-'], ['  .env:3:words', '  .env:3:'], ['id_rsa copy:3:words', 'id_rsa copy:3:'],
    ['id_rsa copy 2-3-words', 'id_rsa copy 2-3-'],
  ])('takes a name with white space that can be a file name: `%s`', (line, place) => {
    expect(cut([line])).toEqual([`${place}${DROP}`]);
  });

  it.each([
    ['"caf\\303\\251/.env":3:words', '"caf\\303\\251/.env":3:'],
    ['"caf\\303\\251/server.pem"-3-words', '"caf\\303\\251/server.pem"-3-'],
    ['HEAD:"caf\\303\\251/.env":3:words', 'HEAD:"caf\\303\\251/.env":3:'],
    ['"caf\\303\\251/.env"=3=words', '"caf\\303\\251/.env"=3='],
  ])('reads a name that Git writes with quotes in `%s`', (line, place) => {
    expect(cut([line])).toEqual([`${place}${DROP}`]);
  });
});

describe('a search with no line numbers', () => {
  it.each([
    ['.env:KEY=words', '.env:'], ['config/server.pem:words', 'config/server.pem:'], ['D:\\keys\\id_rsa:words', 'D:\\keys\\id_rsa:'],
    ['HEAD:.env:KEY=words', 'HEAD:.env:'], ['credentials:words', 'credentials:'], ['src/credentials: words', 'src/credentials:'],
  ])('keeps the path of `%j` and drops its text', (line, place) => {
    expect(cut([line])).toEqual([`${place}${DROP}`]);
  });

  it('keeps a text that only speaks of a listed file', () => {
    stays(['Copy .env.example to .env before you start.', 'The file .env holds settings.', 'see .env: it is read',
      'open the key: server.key', '.env:', 'credentials:']);
  });

  it('keeps a numbered list and a YAML file', () => {
    stays(['1. Open the app.', '2. Read the credentials.', 'credentials:', '  user: someone', 'credentials: none',
      'kind: Config', '- name: first', 'port: 8080']);
  });

  it.each<[string, readonly string[], readonly string[]]>([
    ['a context line after the found line', ['.env:CARD_NAME=a', '.env-CARD_PIN=words'], [`.env:${DROP}`]],
    ['context lines before it', ['.env-CARD_PIN=words', '.env-more', '.env:CARD_NAME=a'], [`.env:${DROP}`]],
    ['a function line', ['prod.tfvars=resource {', 'prod.tfvars:words'], [`prod.tfvars:${DROP}`]],
    ['a function line with a number', ['prod.tfvars=3=words', 'prod.tfvars:9:words'], [`prod.tfvars:${DROP}`]],
    ['a line next to a numbered found line', ['.env:3:words', '.env-words'], [`.env:3:${DROP}`]],
    ['two files, one after the other', ['a/.env:x', 'a/.env-y', 'b/id_rsa-z', 'b/id_rsa:w'], [`a/.env:${DROP}`, `b/id_rsa:${DROP}`]],
    ['two groups', ['.env-a', '.env:b', '--', '.env:c', '.env-d'], [`.env:${DROP}`, '--', `.env:${DROP}`]],
    ['a line with no found line in its group', ['.env-words', '--', '.env:a'], ['.env-words', '--', `.env:${DROP}`]],
    ['a normal file next to a listed one', ['.env:x', 'a.ts-text', 'a.ts:words', 'id_rsa:y'],
      [`.env:${DROP}`, 'a.ts-text', 'a.ts:words', `id_rsa:${DROP}`]],
    ['a revision', ['HEAD:.env:a', 'HEAD:.env-b'], [`HEAD:.env:${DROP}`]],
  ])('takes the lines with no number of the file that was found: %s', (_name, lines, kept) => {
    expect(cut(lines)).toEqual(kept);
  });

  const KIND = ['PRIVATE', 'KEY'].join(' ');
  const [BEGIN, END] = [`-----BEGIN ${KIND}-----`, `-----END ${KIND}-----`];

  it.each<[string, readonly string[], readonly string[]]>([
    ['the next lines have no path', [`.env:KEY="${BEGIN}`, 'InventedBody', `${END}"`, 'done'], [`.env:${DROP}`, 'done']],
    ['the block does not end', [`.env:${BEGIN}`, 'InventedBody', 'more'], [`.env:${DROP}`]],
    ['the block ends in the line', [`.env:KEY=${BEGIN}\\nbody\\n${END}`, 'done'], [`.env:${DROP}`, 'done']],
    ['an end of another kind follows', [`.env:-----BEGIN RSA ${KIND}-----`, END, 'more'], [`.env:${DROP}`]],
    ['a heading part ends inside the block', ['.env', `1:${BEGIN}`, '', 'InventedBody', END, 'done'], ['.env', DROP, 'done']],
    ['a part holds the block and its end', ['.env', `1:${BEGIN}`, '2:body', `3:${END}`, '', 'done'], ['.env', DROP, '', 'done']],
    ['a diff ends inside the block', [diffLine('server.key'), '@@ -1 +1 @@', '-old', `+${BEGIN}`, '', 'InventedBody', END, 'done'],
      [diffLine('server.key'), DROP, 'done']],
  ])('takes a private key block to its end where %s', (_name, lines, kept) => {
    expect(cut(lines)).toEqual(kept);
  });

  it.each([
    ['"caf\\303\\251/.env":words', '"caf\\303\\251/.env":'], ['".env.\\t":words', '".env.\\t":'],
  ])('reads a name that Git writes with quotes in `%s`', (line, place) => {
    expect(cut([line])).toEqual([`${place}${DROP}`]);
  });

  it('keeps a line with a quoted word that Git did not write', () => {
    stays(['"credentials": "none",', '"server.key": "words"', '"say \\"no\\"": "see .env"']);
  });
});

describe('a line behind the words of a shell result', () => {
  it.each(['Output: ', 'Output (stdout and stderr combined): '])('is read with no `%s`', prefix => {
    const head = 'Directory: (root)';
    expect(cut([`${prefix}${diffLine('.env')}`, '@@ -1 +1 @@', '+words'])).toEqual([`${prefix}${diffLine('.env')}`, DROP]);
    expect(cut([`${prefix}.env:3:words`])).toEqual([`${prefix}.env:3:${DROP}`]);
    expect(cut([`${prefix}.env:KEY=words`, '.env-more'])).toEqual([`${prefix}.env:${DROP}`]);
    expect(cut([head, `${prefix}.env`, '1:words'])).toEqual([head, `${prefix}.env`, DROP]);
    expect(cut([head, `${prefix}my app/.env`, '1:words'])).toEqual([head, `${prefix}my app/.env`, DROP]);
    expect(cut([head, `${prefix}--- /w/.env ---`, 'words'])).toEqual([head, `${prefix}--- /w/.env ---`, DROP]);
  });
});

describe('a search with the path as a heading', () => {
  const listed = ['.env', '1:KEY=words', '2-context', '--', '9:KEY=more'];
  const other = ['src/a.ts', '3:const a = 1'];

  it.each([
    ['first', [listed, [''], other], [['.env', DROP], [''], other]],
    ['in the middle', [other, [''], listed, [''], other], [other, [''], ['.env', DROP], [''], other]],
    ['last', [other, [''], listed], [other, [''], ['.env', DROP]]],
    ['with no empty line after it', [listed, other], [['.env', DROP], other]],
    ['twice in turn', [listed, ['id_rsa', '1:words'], other], [['.env', DROP], ['id_rsa', DROP], other]],
  ])('loses the lines of a listed file that stands %s', (_name, parts, kept) => {
    expect(cut(parts.flat())).toEqual(kept.flat());
  });

  it('keeps a line in the part that has no numbered line after it', () => {
    expect(cut(['.env', '1:words', 'a wrapped rest', '', 'done'])).toEqual(['.env', DROP, '', 'done']);
  });

  it('is no heading with no numbered line below it', () => {
    stays(['.env', 'src/a.ts', '.env.example', 'README.md']);
  });

  it('drops the lines below a path that also reads as a search line', () => {
    expect(cut(['credentials-2024-old.txt', '1:words'])).toEqual([`credentials-2024-${DROP}`, DROP]);
  });

  it.each([
    ['`git grep --heading` puts no empty line between files', ['src/a.ts', '3:const a = 1', '.env']],
    ['a report stands before the search', [' Tests  2 passed', '.env']],
    ['a path with a space is the first line', ['my app/.env']],
    ['a path with a space follows an empty line', ['words', '', 'my app/.env']],
    ['a path with a space follows a numbered line', ['src/a.ts', '3:words', 'my app/.env']],
    ['a path starts with digits and `-`', ['words', '', '12-old/.env']],
    ['Git writes the name with quotes', ['"caf\\303\\251/.env"']],
  ])('is a heading where %s', (_name, lines) => {
    expect(cut([...lines, '1:words'])).toEqual([...lines, DROP]);
  });

  it('takes the function lines of `git grep -p` below a heading', () => {
    expect(cut(['prod.tfvars', '3=words', '9:words', '--', '12=more', '14:more', '', 'done'])).toEqual(['prod.tfvars', DROP, '', 'done']);
  });

  it.each([
    ['a time follows', ['.env', '12:30:45 started']],
    ['a date follows', ['Credentials', '2026-01-01: asked for an account', '2026-01-02: got it']],
    ['the line starts with a number and `:`', ['3:/app/.env', '4:words']],
    ['a full path stands in a sentence', ['reading /etc/ssl/server.key', '4:words']],
    ['a log with dates names a file', ['2026-01-01 12:00:00 reading /etc/ssl/server.key', '2026-01-01 12:00:01 done']],
    ['a log with dates has a request', ['2026-01-01 12:00:00 GET /api/credentials 200', '2026-01-01 12:00:01 done']],
    ['dated lines of `git log` follow a subject', ['2026-01-03 fix: read src/credentials.ts', '2026-01-02 feat: add']],
    ['a path with a space stands inside a block', ['words', 'the app/.env', '4:words']],
    ['a number and `-` follow a numbered line', ['1:words', '2-old/.env', '3:words']],
    ['the last word can be no file name', ['Credentials of the team', '1:words']],
  ])('is no heading where %s', (_name, lines) => {
    stays(lines);
  });

  it.each([
    ['a source file', ['import { load } from \'./credentials\';', 'import { tax } from \'./tax\';', '', 'export const price = () => {',
      '  const keys = load();', '  if (keys === undefined) {', '    return 0;', '  }', '  // The job starts at 10:30.',
      '  return tax(keys);', '};', 'export default price;']],
    ['a document', ['# Setup', '', 'Copy the example to /app/.env', 'Old sessions are in ~/.codex/sessions', 'Then start it.',
      'The limit of a search is 20.', '', '## Keys', 'Put server.key in the folder', '1. Run it.', '2. Run it again.', 'Done.',
      'See the notes.']],
    ['a log', ['2026-01-01 12:00:00 INFO reading /etc/ssl/server.key', ...Array.from(
      { length: 10 }, (_, at) => `2026-01-01 12:00:0${at} INFO listening on ${8080 + at}`)]],
    ['a page with a table', ['The file `.env` and the file `id_rsa`', '', '| File | Use |', '|---|---|', '| `.env` | settings |',
      '| `id_rsa` | a key |', '| /credentials | 2026-01-02 |', '', '## Notes', 'Updated at 12:30:45.', 'The end.', '', 'More.']],
  ])('keeps each line of %s with its number', (_name, text) => {
    for (const mark of [':', ': ', '-', '\t']) stays(text.map((line, at) => `${at + 1}${mark}${line}`));
  });
});

describe('a search of Gemini CLI', () => {
  const listed = ['File: .env', 'L1: KEY=words', 'L2: more', '---', 'still words'];
  const other = ['File: src/a.ts', 'L2: const a = 1'];
  const head = ['Found 3 matches for pattern "KEY":', '---'];

  it.each([
    ['first', [listed, other], [['File: .env', DROP], other]],
    ['in the middle', [other, listed, other], [other, ['File: .env', DROP], other]],
    ['last', [other, listed], [other, ['File: .env', DROP]]],
  ])('loses the lines of a listed file that stands %s', (_name, parts, kept) => {
    const joined = (blocks: readonly string[][]) => [...head, ...blocks.flatMap((block, at) => (at === 0 ? block : ['---', ...block]))];
    expect(cut(joined(parts))).toEqual(joined(kept));
  });
});

describe('a folder read of Gemini CLI', () => {
  const END = '--- End of content ---';
  const file = (path: string, ...body: string[]) => [`--- ${path} ---`, '', ...body, ''];
  const listed = file('/work/shop/.env', 'KEY=words', '--- notes ---', 'more words', '--- relative/a.ts ---');
  const other = file('/work/shop/a.ts', 'const a = 1');
  const gone = ['--- /work/shop/.env ---', DROP];

  it.each([
    ['first', [listed, other, other], [gone, other, other]],
    ['in the middle', [other, listed, other], [other, gone, other]],
    ['last', [other, other, listed], [other, other, gone]],
    ['twice in turn', [listed, file('/work/id_rsa', 'words'), other], [gone, ['--- /work/id_rsa ---', DROP], other]],
  ])('loses the text of a listed file that stands %s', (_name, parts, kept) => {
    expect(cut([...parts.flat(), END])).toEqual([...kept.flat(), END]);
  });

  it.each(['C:\\work\\.env', '\\\\host\\share\\.env', 'D:/work/.env'])('takes `%s` as a full path', path => {
    expect(cut([...file(path, 'words'), ...other])).toEqual([`--- ${path} ---`, DROP, ...other]);
  });

  it('is found after a diff in the same result', () => {
    expect(cut([...diffOf('notes.patch'), ...listed])).toEqual([...diffOf('notes.patch'), ...gone]);
  });

  it('keeps a heading of a relative path', () => {
    stays(['--- .env ---', 'words', END]);
  });
});

describe('the folder of the search', () => {
  it.each([
    ['/home/a/.docker', ['config.json:3:"auth": "words"'], [`config.json:3:${DROP}`]],
    ['/home/a/.docker', ['config.json', '3:"auth": "words"'], ['config.json', DROP]],
    ['/home/a/project/.crush', ['logs/a.txt:2:words'], [`logs/a.txt:2:${DROP}`]],
    ['/home/a/.codex/sessions', ['2026/01/rollout.jsonl:2:words'], [`2026/01/rollout.jsonl:2:${DROP}`]],
    ['/home/a/.claude/projects/-work-shop', ['abc.jsonl', '2:words'], ['abc.jsonl', DROP]],
  ])('makes a short path in %s listed', (folder, lines, kept) => {
    expect(cut(lines, folder)).toEqual(kept);
    stays(lines);
  });

  it('cuts neither a marker line nor a cut line a second time', () => {
    const heading = ['notes.txt', '1:words'];
    expect(cut(heading, '/home/a/project/.crush')).toEqual(['notes.txt', DROP]);
    // The first cut line reads as a listed path, and a numbered line stands below it after the merge.
    expect(cut(['id_rsa:1:words', 'id_rsa:2:see a/b', '12:words'])).toEqual([`id_rsa:1:${DROP}`, '12:words']);
  });

  it('is not put before a full path', () => {
    stays(['/work/a.ts:3:words'], '/home/a/project/.crush');
  });
});

describe('a search line that ends with the marker', () => {
  it.each([
    ['a numbered line', `.env:3:words ${DROP}`, `.env:3:${DROP}`],
    ['a line with no number', `.env:KEY=words ${DROP}`, `.env:${DROP}`],
    ['a numbered `git grep` line with a revision', `HEAD~1:.env:3:words ${DROP}`, `HEAD~1:.env:3:${DROP}`],
    ['a `git grep` line with a revision and no number', `HEAD:.env:words ${DROP}`, `HEAD:.env:${DROP}`],
  ])('is cut like each other line: %s', (_name, line, kept) => {
    expect(cut([line])).toEqual([kept]);
  });

  it('stays if the marker is all that it holds after its place, also where each short path is listed', () => {
    const folder = '/home/a/.codex/sessions';
    const written = [DROP, `abc:${DROP}`, `a.jsonl:2:${DROP}`, `a.jsonl-3-${DROP}`];

    stays(written, folder);
    stays([`HEAD:.env:${DROP}`, `.env:${DROP}`]);
    expect(cut([`a.jsonl:2:words ${DROP}`, `abc:words ${DROP}`], folder)).toEqual([`a.jsonl:2:${DROP}`, `abc:${DROP}`]);
  });
});

describe('the time of the cut', () => {
  it.each(['-1', ':1', '.env ', '--- /a ---\n', 'diff --git a b\n', 'x'])('is linear for many of `%j`', unit => {
    // The listed name at the end keeps the fast way out away.
    const text = `${unit.repeat(Math.ceil(1_000_000 / unit.length))}\n.env`;
    const start = performance.now();

    listedParts.withoutListedParts(text, FOLDER);

    expect(performance.now() - start).toBeLessThan(500);
  });

  it('is linear for many lines of different listed paths', () => {
    const text = Array.from({ length: 100_000 }, (_, at) => `d${at >> 1}/.env${at % 2 === 0 ? ':' : '-'}words`).join('\n');
    const start = performance.now();

    const once = listedParts.withoutListedParts(text, FOLDER);

    expect(performance.now() - start).toBeLessThan(2_000);
    expect(once.includes('words')).toBe(false);
  });
});

describe('each user of the cut', () => {
  const NATIVE = '0199a213-81c0-7800-8aa1-bbab2a035a53';
  const AGENT_SESSION = unwrap(sessionIdFor('reader', unwrap(parseAgentKey('codex')), NATIVE));
  const VALUE = 'plainlistedwords';
  const OUTPUT = [...diffOf('.env'), ...diffOf('src/a.ts')].join('\n').replace('old words of .env', VALUE);
  const KEPT = [...dropped('.env'), ...diffOf('src/a.ts')].join('\n');
  const engine: ThreadRunner = {
    redact: (text, cap) => Promise.resolve(redactText(text, cap)), close: () => undefined, spent: () => false,
  };
  let p: ProjectRef;

  beforeEach(() => {
    p = unwrap(checkActiveProject(initializedRoot()));
    unwrap(repairAtStart(p));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(p.root, { recursive: true });
  });

  const holds = (word: string): boolean => readdirSync(p.root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .some(entry => readFileSync(join(entry.parentPath, entry.name)).includes(word));

  async function captureClaude(output: string): Promise<string> {
    const path = writeSession(p.root, SESSION, [
      userEntry(1, 'show the change', {}, p.root),
      assistantEntry(2, [toolUse('t1', 'Bash', { command: 'git diff' })], {}, p.root),
      resultEntry(3, 't1', output, p.root),
    ]);
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }] });
    return storedEvents(p, SESSION).at(-1)?.text ?? '';
  }

  async function captureAgent(output: string): Promise<string> {
    await agentSession(p, { agent: 'codex', nativeId: NATIVE, rows: [called('c1', 'git diff'), resulted('c1', output)] });
    return storedEvents(p, AGENT_SESSION).at(-1)?.text ?? '';
  }

  it.each([['Claude Code', captureClaude], ['another agent', captureAgent]])(
    'stores no listed part at the capture of %s', async (_name, capture) => {
      expect(await capture(OUTPUT)).toBe(KEPT);
      expect(holds(VALUE)).toBe(false);
    },
  );

  it.each([['Claude Code', captureClaude, SESSION], ['another agent', captureAgent, AGENT_SESSION]])(
    'drops the part from the stored text of %s in a rerun', async (_name, capture, sessionId) => {
      const spy = vi.spyOn(listedParts, 'withoutListedParts').mockImplementation(text => text);
      expect(await capture(OUTPUT)).toBe(OUTPUT);
      spy.mockRestore();

      const report = await rerunRedaction(p, {
        makeRunner: () => engine, ruleset: { rules: RULESET_ID, version: RULESET_VERSION + 1 },
      });

      expect(report.ok ? ok(true) : err(report.error.code)).toEqual(ok(true));
      expect(storedEvents(p, sessionId).at(-1)?.text).toBe(KEPT);
      expect(holds(VALUE)).toBe(false);
    },
  );

  const KIND = ['PRIVATE', 'KEY'].join(' ');
  // `rg -A`: the found line has `:` after the path, and a context line has `-`.
  const KEY_SEARCH = [`certs/server.key:-----BEGIN ${KIND}-----`,
    ...Array.from({ length: 6 }, (_, at) => `certs/server.key-${`InventedKeyBody${at}x`.repeat(3)}`),
    `certs/server.key:-----END ${KIND}-----`].join('\n');

  it.each([['Claude Code', captureClaude], ['another agent', captureAgent]])(
    'stores no line of a key that a search with context shows, at the capture of %s', async (_name, capture) => {
      expect(await capture(KEY_SEARCH)).toBe(`certs/server.key:${DROP}`);
      expect(holds('InventedKeyBody')).toBe(false);
    },
  );

  it.each([['Claude Code', captureClaude, SESSION], ['another agent', captureAgent, AGENT_SESSION]])(
    'brings no line of a key back into the stored text of %s in a rerun', async (_name, capture, sessionId) => {
      const spy = vi.spyOn(listedParts, 'withoutListedParts').mockImplementation(text => text);
      expect((await capture(KEY_SEARCH)).includes('InventedKeyBody')).toBe(false);
      spy.mockRestore();

      const report = await rerunRedaction(p, {
        makeRunner: () => engine, ruleset: { rules: RULESET_ID, version: RULESET_VERSION + 1 },
      });

      expect(report.ok).toBe(true);
      expect(storedEvents(p, sessionId).at(-1)?.text).toBe(`certs/server.key:${DROP}`);
      expect(holds('InventedKeyBody')).toBe(false);
    },
  );

  it('brings no line of a key from the session file of Claude Code into the store in a rerun', async () => {
    const spy = vi.spyOn(listedParts, 'withoutListedParts').mockImplementation(text => text);
    const path = writeSession(p.root, SESSION, [
      userEntry(1, 'look', {}, p.root),
      assistantEntry(2, [toolUse('t1', 'Bash', { command: 'rg -A 8 BEGIN certs' })], {}, p.root),
      resultEntry(3, 't1', KEY_SEARCH, p.root),
    ]);
    await captureSession(p, SESSION, { sources: [{ key: 'main', path }] });
    spy.mockRestore();
    expect(holds('InventedKeyBody')).toBe(false);

    const report = await rerunRedaction(p, {
      makeRunner: () => engine, ruleset: { rules: RULESET_ID, version: RULESET_VERSION + 1 },
      sources: () => ok([{ key: 'main', path }] as const),
    });

    expect(report.ok).toBe(true);
    expect(storedEvents(p, SESSION).at(-1)?.text).toBe(`certs/server.key:${DROP}`);
    expect(holds('InventedKeyBody')).toBe(false);
  });

  it('keeps the text after a listed part of more than 2,000 characters', async () => {
    const long = [diffLine('.env'), '@@ -1 +1 @@', `+${'word '.repeat(600)}`];
    const stored = await captureAgent([...long, ...diffOf('src/a.ts'), ...long].join('\n'));

    expect(stored).toBe([...dropped('.env'), ...diffOf('src/a.ts'), ...dropped('.env')].join('\n'));
  });

  it('stores no piece of a listed value that the size cut would split', async () => {
    const head = `${diffLine('.env')}\n@@ -1 +1 @@\n+`;
    const stored = await captureClaude(`${head}${'a '.repeat((1_990 - head.length) / 2 | 0)}${VALUE}`);

    expect(stored).toBe(dropped('.env').join('\n'));
    expect(holds(VALUE.slice(0, 5))).toBe(false);
  });
});
