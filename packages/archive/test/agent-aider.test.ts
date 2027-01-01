import {
  appendFileSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, truncateSync, writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { parseAgentKey } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  AIDER_TIME, HISTORY_FILE, aiderAnswer, aiderError, aiderNotice, aiderPrompt, aiderSession, aiderStart, aiderTokens,
  aiderTurn, writeHistory,
} from '../../../tests/helpers/agent-aider.js';
import { unwrap } from '../../../tests/helpers/archive-project.js';
import type { FormRow } from '../src/agents/form.js';
import { AGENT_READERS, LIST_LIMITS } from '../src/agents/readers.js';
import type { AgentReader, ListedSession, Listing } from '../src/agents/readers.js';
import { LISTED_FILE_DROP } from '../src/redact/secret-files.js';

const AIDER = unwrap(parseAgentKey('aider'));
const KEY = Buffer.alloc(32);
/** An invented value that no redaction rule masks. */
const VALUE = '4821-0093';

/** The main checkout: it holds the Git folder. */
let root: string;
let outside: string;
let zone: string | undefined;

beforeEach(() => {
  zone = process.env['TZ'];
  process.env['TZ'] = 'UTC';
  root = realpathSync(mkdtempSync(join(homedir(), 'aider-root-')));
  mkdirSync(join(root, '.git'));
  outside = realpathSync(mkdtempSync(join(homedir(), 'aider-trees-')));
});
afterEach(() => {
  if (zone === undefined) delete process.env['TZ'];
  else process.env['TZ'] = zone;
  rmSync(root, { recursive: true, force: true });
  rmSync(outside, { recursive: true, force: true });
});

const reader = (): AgentReader => AGENT_READERS.find(one => one.agent === AIDER) as AgentReader;
const history = (folder = root): string => join(folder, HISTORY_FILE);
/** A linked work folder: a file stands in the place of the Git folder. */
function tree(name: string): string {
  const folder = join(outside, name);
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, '.git'), 'gitdir: invented\n');
  return folder;
}
const listing = (folders: readonly string[] = [root], key: Buffer = KEY): Listing =>
  unwrap(reader().list(folders.map(history), LIST_LIMITS, key));
const listed = (folders?: readonly string[]): readonly ListedSession[] =>
  listing(folders).sessions.toSorted((a, b) => (a.id < b.id ? -1 : 1));
const ids = (folders?: readonly string[]): string[] => listed(folders).map(session => session.id);
/** The time of each id, which is its part before the digest. */
const stamps = (folders?: readonly string[]): string[] => ids(folders).map(id => id.slice(0, AIDER_TIME.length));
const ID = /^2026-12-29 09:00:00\/[0-9a-f]{32}$/u;

function read(session: ListedSession) {
  const source = unwrap(reader().source(session, KEY));
  const opened = unwrap(source.open(undefined));
  const rows: FormRow[] = [];
  for (let chunks = 0; chunks < 1_000; chunks += 1) {
    const chunk = unwrap(opened.next());
    rows.push(...chunk.rows);
    if (chunk.done) return { rows, whole: chunk.whole === true, fromStart: opened.fromStart, session: source.session };
  }
  throw new Error('no end');
}
const told = (rows: readonly FormRow[]): string[] => rows.map(row => (row.type === 'prompt' ? `prompt ${row.mark}|${row.text}`
  : 'text' in row ? `${row.type}|${row.text}` : row.type === 'dropped' ? `dropped|${row.what}` : row.type));

/** The rows of the one session of a history with these parts. */
function rowsOf(parts: readonly string[], args?: string): string[] {
  rmSync(history(), { force: true });
  writeHistory(root, aiderSession(parts, AIDER_TIME, args));
  const [session] = listed();
  return session === undefined ? [] : told(read(session).rows);
}
const textOf = (rows: readonly string[]): string => rows.join('\n');

describe('the sessions of a history file', () => {
  it('starts each session at a start line with an empty line before and after it', () => {
    writeHistory(root, aiderPrompt('Invented text before the first start line.'),
      aiderSession([
        aiderPrompt('Invented request.'),
        aiderAnswer('# aider chat started at 2026-12-29 09:01:00\nInvented line after it.'),
        `Invented line before it.\n# aider chat started at 2026-12-29 09:02:00\n\n`,
        `\n# aider chat started at 2026-12-29 09:03:00 and more\n\n`,
        aiderTokens(),
      ]),
      aiderSession([aiderTurn('Invented next request.', 'Invented next answer.')], '2026-12-29 09:10:00'));

    const sessions = listed();

    expect(stamps()).toEqual(['2026-12-29 09:00:00', '2026-12-29 09:10:00']);
    expect(textOf(told(read(sessions[0] as ListedSession).rows))).not.toContain('before the first start line');
    expect(told(read(sessions[1] as ListedSession).rows))
      .toEqual(['prompt claimed|Invented next request.', 'answer|Invented next answer.']);
  });

  it('reads a file with the line ends of Windows', () => {
    writeHistory(root, aiderSession([aiderTurn('Invented request.\nAnd its second line.', 'Invented answer.')])
      .replaceAll('\n', '\r\n'));

    expect(told(read(listed()[0] as ListedSession).rows))
      .toEqual(['prompt claimed|Invented request.\nAnd its second line.', 'answer|Invented answer.']);
  });

  const turn = aiderTurn('Invented request.', 'Invented answer.');
  const one = aiderSession([turn]);
  const otherAnswer = aiderSession([aiderTurn('Invented request.', 'Invented other answer.')]);
  const longer = aiderSession([turn, aiderTurn('Invented more.', 'Invented more answer.')]);

  it('names a session by its start time and a keyed digest, with no folder and no count', () => {
    writeHistory(root, aiderSession([]), one);
    const [id = ''] = ids();

    expect(id).toMatch(ID);
    expect(listing([root], Buffer.alloc(32, 1)).sessions[0]?.id).not.toBe(id);
    expect(id).not.toContain('Invented');
  });

  it('lists nothing with no key', () => {
    writeHistory(root, one);

    expect(reader().list([history()], LIST_LIMITS)).toEqual({ ok: false, error: expect.objectContaining({ code: 'BAD_INPUT' }) });
  });

  it('keeps each id when the main checkout and a work folder get another name', () => {
    const other = tree('feature-tree');
    writeHistory(root, one);
    writeHistory(other, aiderSession([aiderTurn('Invented other request.', 'Invented other answer.')]));
    const before = ids([other, root]);

    const moved = `${root}-renamed`;
    renameSync(root, moved);
    root = moved;
    const renamed = join(outside, 'FEATURE-TREE');
    renameSync(other, renamed);

    expect(before).toHaveLength(2);
    expect(ids([root, renamed])).toEqual(before);
  });

  it.each([
    ['a prompt', [aiderPrompt('Invented request.\nAnd its second line.'), aiderAnswer('Invented answer.'), aiderTokens()]],
    ['a wish from a watched file', [aiderNotice('Processing your request...'), aiderAnswer('Invented answer.'), aiderTokens()]],
  ])('keeps one id at each length of a file that grows, from %s', (_first, parts) => {
    const whole = Buffer.from(aiderSession([...parts, aiderTurn('Invented next.', 'Invented next answer.')]));
    const seen = new Set<string>();

    for (let length = 1; length <= whole.length; length += 1) {
      writeFileSync(history(), whole.subarray(0, length));
      for (const id of ids()) seen.add(id);
    }

    expect([...seen]).toEqual(ids());
    expect(seen.size).toBe(1);
  });

  it('gives two ids to two sessions of one second with one first prompt and other answers, in one file or two', () => {
    const other = tree('feature-tree');
    writeHistory(root, one);
    const [first = ''] = ids();
    writeHistory(other, otherAnswer);
    const apart = ids([other, root]);

    writeFileSync(history(), one + otherAnswer);

    expect(new Set(apart).size).toBe(2);
    expect(apart).toContain(first);
    expect(ids()).toEqual(apart);
  });

  it('gives the id with no number to the session of the main checkout, then by the place in the file', () => {
    const other = tree('feature-tree');
    writeHistory(other, otherAnswer);
    const [alone = ''] = ids([other]);
    writeHistory(root, one);

    const main = listing([other, root]).sessions.find(session => session.id === alone)?.files[0]?.path;

    expect(main).toBe(history());
  });

  it.each([
    ['in one file', one + longer, null],
    ['with the longer one first', longer + one, null],
    ['with empty lines at the end of the shorter one', `${one}\n\n\n${longer}`, null],
    ['in two files, the shorter one in the main checkout', one, longer],
    ['in two files, the longer one in the main checkout', longer, one],
    ['with a cut last line in the shorter one', longer, one.slice(0, -20)],
  ])('lists one session, the longer one, for a text that is the start of another one, %s', (_how, own, copy) => {
    const other = tree('feature-tree');
    writeHistory(root, own);
    if (copy !== null) writeHistory(other, copy);
    const alone = ((): string[] => {
      const path = tree('alone-tree');
      writeHistory(path, longer);
      return ids([path]);
    })();

    const sessions = listed([root, other]);

    expect(sessions.map(session => session.id)).toEqual(alone);
    expect(told(read(sessions[0] as ListedSession).rows)).toContain('answer|Invented more answer.');
  });

  it('lists no session with no prompt and no answer', () => {
    writeHistory(root, aiderSession([aiderNotice('Added src/a.ts to the chat.'), aiderNotice('Commit 1a2b3c4 feat: a')]));

    expect(ids()).toEqual([]);
  });

  const begun = aiderSession([aiderTurn('Invented request.', 'Invented answer.')]);
  const grown = begun + aiderTurn('Invented more.', 'Invented more answer.');

  it.each([
    ['equal', begun, begun],
    ['a start of the one of the main checkout', grown, begun],
    ['longer than the one of the main checkout', begun, grown],
  ])('lists no copy in another work folder that is %s', (_how, own, copy) => {
    const other = tree('feature-tree');
    writeHistory(root, own);
    writeHistory(other, copy);

    expect(stamps([root, other])).toEqual(['2026-12-29 09:00:00']);
  });

  it('lists both sessions of one second whose texts differ', () => {
    const other = tree('feature-tree');
    writeHistory(root, aiderSession([aiderTurn('Invented request.', 'Invented answer.')]));
    writeHistory(other, aiderSession([aiderTurn('Invented request.', 'Invented other answer.')]));

    expect(ids([root, other])).toHaveLength(2);
  });

  it('changes the signal of one session only when text is added to it', () => {
    writeHistory(root, aiderSession([aiderTurn('Invented request.', 'Invented answer.')]),
      aiderSession([aiderTurn('Invented next.', 'Invented next answer.')], '2026-12-29 09:10:00'));
    const before = listed().map(session => session.files[0]);

    writeHistory(root, aiderTurn('Invented third.', 'Invented third answer.'));
    const after = listed().map(session => session.files[0]);

    expect(after[0]).toEqual(before[0]);
    expect(after[1]?.signal).not.toBe(before[1]?.signal);
  });

  it('gives no rows of bytes that changed after the listing', () => {
    writeHistory(root, aiderSession([aiderTurn('Invented request.', 'Invented answer.')]));
    const [session] = listed();
    writeFileSync(history(), aiderSession([aiderTurn('Invented request.', 'Invented answer!')]));

    const opened = unwrap(reader().source(session as ListedSession, KEY)).open(undefined);

    expect(opened.ok ? 'read' : opened.error.code).toBe('CONCURRENT_CHANGE');
  });

  it('gives the folder of the file, the first version, no branch, no parent and no copy', () => {
    writeHistory(root, aiderSession([
      aiderTurn('Invented request.', 'Invented answer.'), aiderNotice('Aider v9.9.9'),
    ]));
    const [session] = listed();

    const head = unwrap(reader().head(session as ListedSession, KEY));
    const source = read(session as ListedSession);

    expect(head).toEqual({
      nativeId: expect.stringMatching(ID), folder: root, startedAt: '2026-12-29T09:00:00.000Z', parents: [],
    });
    expect(source.session).toMatchObject({
      folder: root, productVersion: '0.86.2', gitBranch: null, parent: null, copyOf: null,
      startedAt: { at: '2026-12-29T09:00:00.000Z', exact: false },
    });
    expect([source.fromStart, source.rows.every(row => row.time?.exact === false && row.nativeId === null)])
      .toEqual([true, true]);
  });

  it('gives no version for a line with another form', () => {
    writeHistory(root, aiderStart(), aiderNotice('Aider v0.86 (invented)'), aiderTurn('Invented.', 'Invented.'));

    expect(read(listed()[0] as ListedSession).session.productVersion).toBeNull();
  });

  it.each([
    ['a zone west of UTC', 'America/New_York', '2026-12-29T14:00:00.000Z', '2026-12-29T09:00:00.000Z'],
    ['a zone east of UTC', 'Asia/Tokyo', '2026-12-29T00:00:00.000Z', '2026-12-29T00:00:00.000Z'],
  ])('reads the start in %s, and takes the earlier reading for the head', (_name, tz, local, earliest) => {
    process.env['TZ'] = tz;
    writeHistory(root, aiderSession([aiderTurn('Invented request.', 'Invented answer.')]));
    const [session] = listed();

    expect([read(session as ListedSession).session.startedAt.at, unwrap(reader().head(session as ListedSession, KEY)).startedAt])
      .toEqual([local, earliest]);
  });

  it('lists no session of a date that does not exist, and gives its text to no other one', () => {
    writeHistory(root, aiderSession([aiderTurn('Invented request.', 'Invented answer.')]),
      aiderSession([aiderTurn('Invented bad request.', 'Invented bad answer.')], '2026-13-29 09:10:00'),
      aiderSession([aiderTurn('Invented last request.', 'Invented last answer.')], '2026-12-29 09:20:00'));

    const sessions = listed();

    expect(sessions).toHaveLength(2);
    expect(textOf(sessions.flatMap(session => told(read(session).rows)))).not.toContain('bad');
  });

  it('opens no file but the history file of a work folder', () => {
    writeFileSync(join(root, '.aider.input.history'), '\n# 2026-12-29 09:00:00.000000\n+Invented input.\n');
    writeFileSync(join(root, '.aider.conf.yml'), 'chat-history-file: other.md\n');
    writeFileSync(join(root, 'other.md'), aiderSession([aiderTurn('Invented other.', 'Invented other.')]));

    expect([ids(), reader().watched?.([], [root])]).toEqual([[], [history()]]);
  });

  it('opens no file over the limit, and lists the sessions of the other files', () => {
    const other = tree('feature-tree');
    writeHistory(root, aiderSession([aiderTurn('Invented request.', 'Invented answer.')]));
    truncateSync(history(), 64 * 1024 * 1024 + 1);
    writeHistory(other, aiderSession([aiderTurn('Invented other.', 'Invented other answer.')]));

    const found = listing([root, other]);

    // A text of one id can be in the file that was not read, so no listed session is whole.
    expect([found.unread, found.partial, found.sessions.map(session => session.files[0]?.path)])
      .toEqual(['INPUT_TOO_LARGE', true, [history(other)]]);
  });

  it('lists nothing of another work folder while the file of the main checkout can not be read', () => {
    const other = tree('feature-tree');
    // A folder in the place of the file: it can not be read as a file now.
    mkdirSync(history());
    writeHistory(other, aiderSession([aiderTurn('Invented other.', 'Invented other answer.')]));

    const found = listing([root, other]);

    expect([found.unread !== undefined, found.sessions]).toEqual([true, []]);
  });

  it('gives the latest sessions up to the limit, and says that more are there', () => {
    const turn = [aiderTurn('Invented request.', 'Invented answer.')];
    writeHistory(root, aiderSession(turn), aiderSession(turn, '2026-12-29 09:10:00'));

    const found = unwrap(reader().list([history()], { ...LIST_LIMITS, files: 1 }, KEY));

    expect([found.limited, found.sessions.map(session => session.id.slice(0, AIDER_TIME.length))])
      .toEqual([true, ['2026-12-29 09:10:00']]);
  });
});

describe('the prompts of an Aider session', () => {
  it('takes the lines with the mark and two spaces, after an empty line, without them', () => {
    expect(rowsOf([
      aiderPrompt('Use pnpm here.\n\nAnd add a test.'),
      aiderAnswer('#### Invented heading\nInvented answer.\n#### Another one  '),
      aiderTokens(),
    ])).toEqual([
      'prompt claimed|Use pnpm here.\n\nAnd add a test.',
      'answer|#### Invented heading\nInvented answer.\n#### Another one  ',
    ]);
  });

  it.each(['--message x', '--msg=x', '-m x', '-mx', '--message-file notes.txt', '-f notes.txt', '-fnotes.txt', '--mess x'])(
    'claims no prompt of a session with %s on its command line', flag => {
      expect(rowsOf([aiderTurn('Invented request.', 'Invented answer.')], `--model gpt-4o ${flag}`)[0])
        .toBe('prompt no|Invented request.');
    },
  );

  it('claims a wish of a command to the model, and no other command', () => {
    const asked = ['/ask why', '/as why', '/code do', '/architect do', '/context find', '/con find'];
    const other = ['/add src/a.ts', '!ls', '/ask', '/commit', '/a file', '/co x'];

    const rows = rowsOf([...asked, ...other].map(text => `${aiderPrompt(text)}${aiderTokens()}`));

    expect(rows).toEqual([...asked.map(text => `prompt claimed|${text}`), ...other.map(text => `prompt no|${text}`)]);
  });

  it('drops the texts that Aider writes as a prompt, and takes the answers to them', () => {
    const question = 'Add file to the chat? (Y)es/(N)o/(A)ll/(S)kip all [Yes]: all';
    const written = [
      '# Fix any errors below, if possible.\n\nsrc/a.ts:1: invented error',
      '# Question: how?\n\n# Relevant docs:\n\nInvented page.',
      'Ok, please go ahead and make those changes.',
      "What's wrong? Fix",
    ];
    const parts = written.flatMap((text, at) => [aiderPrompt('/drop'), aiderTurn(text, `Invented answer ${at}.`)]);

    const rows = rowsOf([
      aiderPrompt('Invented request.'), aiderPrompt('<blank>'), aiderPrompt(question), aiderAnswer('Invented first.'),
      aiderTokens(), ...parts,
    ]);

    expect(rows.filter(row => !row.startsWith('prompt no|/drop'))).toEqual([
      'prompt claimed|Invented request.', 'answer|Invented first.',
      ...written.map((_, at) => `answer|Invented answer ${at}.`),
    ]);
  });

  it('stores the text of /ask one time, also with other spaces in the copy', () => {
    expect(rowsOf([aiderPrompt('/ask why is it slow'), aiderPrompt(' why is it  slow'), aiderAnswer('Invented answer.'),
      aiderTokens()])).toEqual(['prompt claimed|/ask why is it slow', 'answer|Invented answer.']);
  });

  it('does not store an answer that comes again as a prompt, and takes the next answer', () => {
    const plan = 'Change the parser.\n> a quoted line\n#### a heading\nThen add a test.';

    expect(rowsOf([
      aiderPrompt('Invented request.'), aiderAnswer(`<think>\nInvented reasoning.\n</think>\n\n${plan}`), aiderTokens(),
      aiderNotice('Edit the files? (Y)es/(N)o [Yes]: y'), aiderPrompt(plan), aiderAnswer('Invented edit.'), aiderTokens(),
    ])).toEqual([
      'prompt claimed|Invented request.', 'dropped|reasoning', `answer|${plan}`, 'answer|Invented edit.',
    ]);
  });

  it('does not store a long part of an answer that comes again, and keeps a short typed text that stands in it', () => {
    const long = 'Invented step of the plan. '.repeat(12).trim();

    const rows = rowsOf([
      aiderPrompt('Invented request.'), aiderAnswer(`First.\n${long}\nDo the second step.`), aiderTokens(),
      aiderPrompt('Do the second step.'), aiderAnswer(`${long}\nLast.`), aiderTokens(), aiderPrompt(long),
      aiderAnswer('Invented end.'), aiderTokens(),
    ]);

    expect(rows.filter(row => row.startsWith('prompt'))).toEqual([
      'prompt claimed|Invented request.', 'prompt claimed|Do the second step.',
    ]);
    expect(rows.at(-1)).toBe('answer|Invented end.');
  });
});

describe('the answers and notices of an Aider session', () => {
  it('takes no answer before the first prompt, nor after a command up to the next prompt', () => {
    expect(rowsOf([
      aiderAnswer('Invented text before.'), aiderPrompt('/map'), aiderAnswer('Invented output.'), aiderTokens(),
      aiderTurn('Invented request.', 'Invented answer.'),
    ])).toEqual(['prompt no|/map', 'prompt claimed|Invented request.', 'answer|Invented answer.']);
  });

  it('takes the answer to a wish from a watched file', () => {
    expect(rowsOf([aiderNotice('Processing your request...'), aiderAnswer('Invented answer.'), aiderTokens()]))
      .toEqual(['answer|Invented answer.']);
  });

  it('keeps an edit and a commit as notes, and drops each other notice', () => {
    expect(rowsOf([
      aiderPrompt('Invented request.'), aiderAnswer('Invented first.'), aiderTokens(),
      aiderNotice('Applied edit to src/a.ts'), aiderNotice('Commit 1a2b3c4 feat: use pnpm'),
      aiderError('The LLM did not answer.', 'Invented error.'), aiderAnswer('Invented second.'),
      aiderNotice('Tokens: 1k sent, 2k cache hit, 80 received.\nCost: $0.01 message, $0.02 session.'),
      aiderPrompt('/undo'), aiderNotice('Removed: 1a2b3c4 feat: use pnpm'), aiderPrompt('/commit'),
      aiderNotice('Commit 2b3c4d5 feat: again\n\nInvented body of the message.'),
    ])).toEqual([
      'prompt claimed|Invented request.', 'answer|Invented first.', 'note|Applied edit to src/a.ts',
      'note|Commit 1a2b3c4 feat: use pnpm', 'answer|Invented second.', 'prompt no|/undo', 'prompt no|/commit',
      'note|Commit 2b3c4d5 feat: again',
    ]);
  });

  it('drops the rest of a commit message in an answer, and takes the text after it', () => {
    expect(rowsOf([
      aiderPrompt('Invented request.'), aiderAnswer('Invented first.'), aiderTokens(),
      aiderNotice('Commit 1a2b3c4 feat: x\n\nInvented body.\nInvented end of the body.'), aiderAnswer('Invented second.'),
      aiderTokens(),
    ])).toEqual([
      'prompt claimed|Invented request.', 'answer|Invented first.', 'note|Commit 1a2b3c4 feat: x', 'answer|Invented second.',
    ]);
  });

  it('keeps a quote in an answer, and drops a quoted line that ends with two spaces', () => {
    expect(rowsOf([
      aiderPrompt('Invented request.'),
      aiderAnswer('> a quote first\n> its second line\nThen text.\n> a line with a break  \nMore text.\n\n> a late quote'),
      aiderTokens(),
    ])).toEqual([
      'prompt claimed|Invented request.', 'answer|> a quote first\n> its second line\nThen text.\nMore text.\n\n> a late quote',
    ]);
  });

  it('takes nothing after the output of the program with more than one line', () => {
    const output = `# 1 SEARCH/REPLACE block failed to match!  \n`.replace('  \n', '\n') +
      `Did you mean to match some of these actual lines from .env?\nTOKEN=${VALUE}  \nOTHER=${VALUE}`;

    const rows = rowsOf([
      aiderPrompt('Invented request.'), aiderAnswer('Invented first.'), aiderTokens(),
      aiderError('The LLM did not conform to the edit format.'), aiderNotice(output), aiderAnswer('Invented retry.'),
      aiderTokens(), aiderTurn('Invented next.', 'Invented next answer.'),
    ]);

    expect(rows).toEqual([
      'prompt claimed|Invented request.', 'answer|Invented first.', 'prompt claimed|Invented next.',
      'answer|Invented next answer.',
    ]);
  });

  const env = `TOKEN=${VALUE}`;
  const show = '/git show HEAD:.env';
  const next = aiderTurn('Invented request.', 'Invented answer.');
  const kept = [`prompt no|${show}`, 'prompt claimed|Invented request.', 'answer|Invented answer.'];

  it.each([
    ['with an empty line before it', `A=1\n\n#### Database  \n${env}\n\n${env}`],
    ['with no empty line before it, and a second one after it', `A=1\n#### a  \n\n#### Database  \n${env}\n\n${env}`],
    ['with an empty line after it', `A=1\n\n#### Database  \n\n${env}\n\n${env}`],
    ['with more such lines after it', `A=1\n\n#### a  \n#### b  \n${env}\n\n#### c  \n\n#### d  \n${env}\n\n${env}`],
    ['as its last line', `A=1\n\n#### Database`],
    ['as its last lines', `A=1\n\n#### a  \n#### b`],
  ])('takes a line with the mark of a prompt in the output of a command as a part of it, %s', (_how, output) => {
    expect(rowsOf([aiderPrompt(show), aiderNotice(output), next])).toEqual(kept);
  });

  it('stores the next prompt after an output whose last line has the mark of a prompt, with no answer to it', () => {
    const output = aiderNotice('A=1\n\n#### Database');

    expect(rowsOf([aiderPrompt(show), output, aiderPrompt('Invented request.'), aiderNotice('^C KeyboardInterrupt'), next]))
      .toEqual([`prompt no|${show}`, 'prompt claimed|Invented request.', 'prompt claimed|Invented request.', 'answer|Invented answer.']);
  });

  // No write of Aider is known that leaves an output with no end line.
  it('takes no prompt that an answer follows while an output has no end line', () => {
    expect(rowsOf([aiderPrompt(show), '> A=1\n', next, aiderTurn('Invented next.', 'Invented next answer.')]))
      .toEqual([`prompt no|${show}`, 'prompt claimed|Invented next.', 'answer|Invented next answer.']);
  });

  it('reads 1,000,000 characters of such lines in an output in under two seconds', () => {
    const text = aiderSession([aiderPrompt(show), '> A=1\n', '\n#### a  \n'.repeat(100_000), `${env}  \n`, next]);
    expect(text.length).toBeGreaterThan(1_000_000);
    writeHistory(root, text);
    const began = performance.now();

    const { rows } = read(listed()[0] as ListedSession);

    expect(told(rows)).toEqual(kept);
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  it('makes one dropped row of the reasoning, with each form of its tags', () => {
    const tag = 'thinking-content-7bbeb8e1441453ad999a0bbba8a46d4b';
    const reasoning = `<${tag}>\n\nInvented thought ${VALUE}.\n</not-the-tag>\n\n</${tag}>`;

    expect(rowsOf([aiderTurn('Invented request.', `${reasoning}\n\nInvented answer.`),
      aiderTurn('Invented next.', `<think>${VALUE}</think>Invented short answer.`)])).toEqual([
      'prompt claimed|Invented request.', 'dropped|reasoning', 'answer|Invented answer.', 'prompt claimed|Invented next.',
      'dropped|reasoning', 'answer|Invented short answer.',
    ]);
  });

  it('cuts reasoning that holds the marks of a prompt to its end tag', () => {
    const reasoning = `<think>\nThey asked for this:\n\n#### a false prompt  \n\nmore of ${VALUE}\n</think>`;

    expect(rowsOf([aiderTurn('Invented request.', `${reasoning}\n\nInvented answer.`)]))
      .toEqual(['prompt claimed|Invented request.', 'dropped|reasoning', 'answer|Invented answer.']);
  });

  it('cuts reasoning with no end tag to the next prompt, which stays', () => {
    const stopped = [aiderPrompt('Invented request.'), aiderAnswer(`<think>\nInvented thought ${VALUE}.`),
      aiderNotice('^C KeyboardInterrupt')];

    expect(rowsOf([...stopped, aiderTurn('Invented next.', 'Invented next answer.')])).toEqual([
      'prompt claimed|Invented request.', 'dropped|reasoning', 'prompt claimed|Invented next.',
      'answer|Invented next answer.',
    ]);
    expect(rowsOf([...stopped, aiderTurn('Invented next.', '<think>\nsecond\n</think>\n\nInvented next answer.')]))
      .toContain('prompt claimed|Invented next.');
  });

  const prompted = (answer: string): string[] => rowsOf([aiderTurn('Invented request.', answer)]);
  const asked = 'prompt claimed|Invented request.';

  it('keeps the text of an answer that names the end tag in a sentence after the real end', () => {
    const plan = 'Invented plan: keep the port 8080.\n\nCut the text at `</think>` then.\n\nInvented end.';

    expect(prompted(`<think>\nInvented thought ${VALUE}.\n</think>\n\n${plan}`))
      .toEqual([asked, 'dropped|reasoning', `answer|${plan}`]);
  });

  it('keeps the next prompt when a reasoning ends inside a line and a later one has no start tag', () => {
    expect(rowsOf([aiderTurn('Invented request.', '<think>Invented thought.</think>Invented answer.'),
      aiderTurn('Invented next.', `Invented thought ${VALUE}.\n</think>\n\nInvented next answer.`)])).toEqual([
      'prompt claimed|Invented request.', 'dropped|reasoning', 'answer|Invented answer.', 'prompt claimed|Invented next.',
      'dropped|reasoning', 'answer|Invented next answer.',
    ]);
  });

  it('ends a reasoning at the first line that holds only its end tag, also with spaces around it', () => {
    const thought = `Invented thought </think> ${VALUE}.\n  </think>  `;

    expect(prompted(`<think>\n${thought}\n\nInvented answer with </think> in it.`))
      .toEqual([asked, 'dropped|reasoning', 'answer|Invented answer with </think> in it.']);
  });

  it.each([
    ['think', '</think>'],
    ['a tag of Aider', ' </thinking-content-7bbeb8e1441453ad999a0bbba8a46d4b> '],
  ])('cuts an answer with no start tag up to its last line that holds only the end tag, of %s', (_name, tag) => {
    const answer = `Invented thought ${VALUE}.\n${tag}\nInvented more of ${VALUE}.\n${tag}\n\nInvented answer.`;

    expect(prompted(answer)).toEqual([asked, 'dropped|reasoning', 'answer|Invented answer.']);
    expect(prompted(`Invented thought ${VALUE}.\n${tag}`)).toEqual([asked, 'dropped|reasoning']);
  });

  it('cuts nothing at an end tag inside a line of an answer', () => {
    const answer = 'Invented answer.\nThe tag </think> ends it.';

    expect(prompted(answer)).toEqual([asked, `answer|${answer}`]);
  });

  const edit = [aiderNotice('Edit the files? (Y)es/(N)o [Yes]: y'), aiderAnswer('Invented edit.'), aiderTokens()];
  /** The rows after an answer that Aider writes again as the prompt of its second model. */
  const repeated = (answer: string, block = answer): string[] => rowsOf([
    aiderTurn('Invented request.', answer), edit[0] as string, aiderPrompt(block), ...edit.slice(1),
  ]);

  it.each([
    ['its own tag', `<think>\nInvented thought ${VALUE}.\n</think>\n\nChange the parser.`],
    ['a tag in one line', `<think>Invented thought ${VALUE}.</think>\n\nChange the parser.`],
    ['no start tag', `Invented thought ${VALUE}.\n</think>\n\nChange the parser.`],
  ])('drops the prompt that repeats an answer with its reasoning, with %s', (_how, answer) => {
    const rows = repeated(answer);

    expect(rows.filter(row => row.startsWith('prompt'))).toEqual([asked]);
    expect(textOf(rows)).not.toContain(VALUE);
    expect(rows.at(-1)).toBe('answer|Invented edit.');
  });

  it('drops the prompt that repeats an answer that is reasoning only', () => {
    for (const answer of [`<think>\nInvented thought ${VALUE}.\n</think>`, `Invented thought ${VALUE}.\n</think>`]) {
      expect(textOf(repeated(answer))).not.toContain(VALUE);
    }
  });

  it('stores of another prompt with a reasoning tag only the text after it, and does not claim it', () => {
    const block = `<think>\nInvented thought ${VALUE}.\n</think>\n\nInvented other words.`;

    expect(rowsOf([aiderPrompt(block), aiderAnswer('Invented answer.'), aiderTokens()]))
      .toEqual(['prompt no|Invented other words.', 'answer|Invented answer.']);
    expect(rowsOf([aiderPrompt(`<think>\nInvented thought ${VALUE}.`), aiderAnswer('Invented answer.'), aiderTokens()]))
      .toEqual(['answer|Invented answer.']);
  });

  it('keeps a typed prompt that names an end tag', () => {
    expect(rowsOf([aiderTurn('Why is </think> in the text?', 'Invented answer.')])[0])
      .toBe('prompt claimed|Why is </think> in the text?');
  });

  it.each([
    ['lines of an end tag in an answer', () => aiderTurn('Invented.', '</think>\n'.repeat(120_000))],
    ['lines of an end tag in a reasoning', () => aiderTurn('Invented.', `<think>\n${'a </think> b\n'.repeat(80_000)}`)],
    ['a prompt of reasoning lines after an answer', () =>
      aiderTurn('Invented.', 'x'.repeat(500_000)) + aiderPrompt(`<think>\n${'y </think>\n'.repeat(50_000)}`)],
  ])('reads 1,000,000 characters of %s in under two seconds', (_name, part) => {
    const text = aiderSession([part()]);
    expect(text.length).toBeGreaterThan(1_000_000);
    writeHistory(root, text);
    const began = performance.now();

    read(listed()[0] as ListedSession);

    expect(performance.now() - began).toBeLessThan(2_000);
  });

  it('gives nothing of a reasoning that can still be written', () => {
    writeHistory(root, aiderStart(), aiderPrompt('Invented request.'), `\n<think>\n\n#### a false prompt  \n\nthought\n`);

    const { rows, whole } = read(listed()[0] as ListedSession);

    expect([told(rows), whole]).toEqual([['prompt claimed|Invented request.'], false]);
  });
});

describe('the text of a listed file in an answer', () => {
  const env = `TOKEN=${VALUE}`;
  const forms: ReadonlyArray<readonly [string, string]> = [
    ['diff', `.env\n\`\`\`\n<<<<<<< SEARCH\n${env}\n=======\n${env}1\n>>>>>>> REPLACE\n\`\`\``],
    ['diff with no fence', `.env\n<<<<<<< SEARCH\n${env}\n=======\n${env}1\n>>>>>>> REPLACE`],
    ['diff-fenced', `\`\`\`\n.env\n<<<<<<< SEARCH\n${env}\n=======\n\n>>>>>>> REPLACE\n\`\`\``],
    ['whole', `.env\n\`\`\`\n${env}\n\`\`\``],
    ['whole in tags', `**.env**\n<source>\n${env}\n</source>`],
    ['udiff', `\`\`\`diff\n--- a/.env\n+++ b/.env\n@@ @@\n-${env}\n\`\`\``],
    ['udiff of a second file', `\`\`\`diff\n--- a/a.ts\n+++ b/a.ts\n@@ @@\n-a\n+b\n c\n--- a/.env\n+++ b/.env\n@@ @@\n-${env}\n\`\`\``],
    ['patch', `*** Begin Patch\n*** Update File: .env\n@@\n-${env}\n*** End Patch`],
    ['patch of a second file', `*** Begin Patch\n*** Update File: a.ts\n@@\n-a\n+b\n c\n*** Add File: .env\n+${env}\n*** End Patch`],
    ['a named quote', `Your \`.env\` file has now:\n\n\`\`\`bash\n${env}\n\`\`\``],
    ['a false end fence', `.env\n\`\`\`\nA=1\n\`\`\`\n${env}\n\`\`\``],
  ];

  it.each(forms)('is cut in the form %s, and a file before it stays', (_form, edit) => {
    const rows = textOf(rowsOf([aiderTurn('Invented request.',
      `src/a.ts\n\`\`\`\nconst kept = items[0];\n\`\`\`\n\nInvented words.\nAnd more words.\nAnd more.\n\n${edit}`)]));

    expect(rows).toContain('const kept = items[0];');
    expect(rows).toContain(LISTED_FILE_DROP);
    expect(rows).not.toContain(VALUE);
  });

  it('keeps the text after the last end fence', () => {
    expect(rowsOf([aiderTurn('Invented request.', `.env\n\`\`\`\n${env}\n\`\`\`\nInvented words after it.`)])[1])
      .toBe(`answer|.env\n${LISTED_FILE_DROP}\n\`\`\`\nInvented words after it.`);
  });

  it('drops the later text of the turn when the block of the file has no end', () => {
    const rows = textOf(rowsOf([
      aiderPrompt('Invented request.'), `\n.env\n\`\`\`\nA=1\n\n> a line of the file  \n${env}\n\n`, aiderTokens(),
      aiderTurn('Invented next.', `Invented next answer ${VALUE.length}.`),
    ]));

    expect(rows).not.toContain(VALUE);
    expect(rows).toContain('Invented next answer');
  });

  it.each([
    ['a heading', 'Database'],
    ['a text that Aider writes, which gives no row', 'Ok, please go ahead and make those changes.'],
    ['a command', '/Database'],
  ])('keeps a line of the file with the mark of a prompt in the cut, %s, and all after it', (_what, line) => {
    const rows = textOf(rowsOf([aiderTurn('Invented request.',
      `.env\n\`\`\`\nA=1\n\n#### ${line}  \n${env}\n\n#### Second  \n${env}\n\n${env}\n\`\`\``)]));

    expect(rows).not.toContain(VALUE);
    expect(rows).not.toContain('Database');
    expect(rows).not.toContain('Second');
    expect(rows).toContain(LISTED_FILE_DROP);
  });

  it('stores the next prompt that follows the token report, after a cut with no end', () => {
    const rows = rowsOf([
      aiderTurn('Invented request.', '.env\n```\nA=1'), aiderTurn('Invented next.', 'Invented next answer.'),
    ]);

    expect(rows.slice(-2)).toEqual(['prompt claimed|Invented next.', 'answer|Invented next answer.']);
  });
});

describe('the end of a history file', () => {
  const read1 = (...parts: readonly string[]) => {
    rmSync(history(), { force: true });
    writeHistory(root, aiderStart(), ...parts);
    const [session] = listed();
    const given = session === undefined ? { rows: [], whole: false } : read(session);
    return [told(given.rows), given.whole] as const;
  };
  const first = aiderTurn('Invented request.', 'Invented answer.');
  const stored = ['prompt claimed|Invented request.', 'answer|Invented answer.'];

  it.each([
    ['a prompt that can still grow', aiderPrompt('Invented next.')],
    ['a line with no end', `${aiderPrompt('Invented next.')}> Tok`],
    ['an answer with no notice after it', aiderAnswer('Invented unfinished.')],
  ])('leaves out %s, and the read is not whole', (_name, tail) => {
    const [rows, whole] = read1(first, tail);

    expect([rows.slice(0, 2), rows.join().includes('unfinished'), whole]).toEqual([stored, false, false]);
    expect(rows.length).toBeLessThanOrEqual(3);
  });

  it('gives those blocks of a session that a later start line closed', () => {
    writeHistory(root, aiderStart(), first, aiderPrompt('Invented next.'), aiderAnswer('Invented unfinished.'),
      aiderStart('2026-12-29 09:10:00'));

    const { rows, whole } = read(listed()[0] as ListedSession);

    expect([told(rows), whole])
      .toEqual([[...stored, 'prompt claimed|Invented next.', 'answer|Invented unfinished.'], true]);
  });

  it('is whole when it ends with a notice', () => {
    expect(read1(first)).toEqual([stored, true]);
  });

  it.each([
    ['a line of 5 MB', () => aiderTurn('Invented request.', `${'<code '.repeat(900_000)}\n\`\`\``)],
    ['100,000 lines of a prompt', () => aiderTurn(Array.from({ length: 100_000 }, (_, n) => `line ${n}`).join('\n'), 'ok')],
    ['100,000 prompts', () => Array.from({ length: 100_000 }, (_, n) => aiderPrompt(`line ${n}`)).join('') + aiderTokens()],
    ['many starts of a reasoning', () => aiderTurn('Invented.', '<think>\n\n'.repeat(100_000))],
    ['many starts of a reasoning after a notice', () => `${aiderPrompt('Invented.')}> a  \n<think>\n`.repeat(30_000)],
    ['a long notice of spaces', () => aiderNotice(`Applied edit to a${' '.repeat(2_000_000)}b`) + aiderTurn('a', 'b')],
  ])('reads %s in bounded time', (_name, part) => {
    appendFileSync(history(), aiderSession([part()]));
    const began = performance.now();

    read(listed()[0] as ListedSession);

    expect(performance.now() - began).toBeLessThan(10_000);
  });

  it('reads 1,000 sessions of one file with one pass for the list and one range for each', () => {
    const long = 'Invented words of an answer. '.repeat(140);
    writeHistory(root, ...Array.from({ length: 1_000 }, (_, n) =>
      aiderSession([aiderTurn(`Invented request ${n}.`, long)], `2026-12-29 09:${String(n % 60).padStart(2, '0')}:00`)));
    const began = performance.now();

    const sessions = listed();
    const rows = sessions.reduce((sum, session) => sum + read(session).rows.length, 0);

    expect([sessions.length, rows]).toEqual([1_000, 2_000]);
    expect(performance.now() - began).toBeLessThan(10_000);
  });
});
