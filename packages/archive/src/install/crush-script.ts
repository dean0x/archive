/**
 * `crushrc` is a shell script that Crush runs at each start, and `mcp add <name>` in it adds a server. We never write
 * or run it. We only look in its text for such a command with a name. The look reads words, not the shell: a command
 * that builds the name from a variable, or that another file holds, is not seen.
 */

const BLANKS: ReadonlySet<string> = new Set([' ', '\t', '\r']);
/** Each one ends a command of a line. */
const ENDS: ReadonlySet<string> = new Set([';', '&', '|', '(', ')', '`']);

/**
 * The words of each command, with no quotes and no comment. A line end ends a command and also a quote, so that one
 * quote with no end hides nothing that follows. A backslash before a line end joins the two lines.
 */
function commandsOf(text: string): readonly (readonly string[])[] {
  const commands: (readonly string[])[] = [];
  let words: string[] = [];
  let word: string | undefined;
  let quote: string | undefined;
  const endWord = (): void => {
    if (word !== undefined) words.push(word);
    word = undefined;
  };
  const endCommand = (): void => {
    endWord();
    commands.push(words);
    words = [];
  };
  for (let at = 0; at < text.length; at += 1) {
    const char = text.charAt(at);
    if (char === '\n') {
      endCommand();
      quote = undefined;
    } else if (char === '\\' && quote !== "'") {
      at += text.startsWith('\r\n', at + 1) ? 2 : 1;
      const next = text.charAt(at);
      if (next !== '\n') word = (word ?? '') + next;
    } else if (quote !== undefined) {
      if (char === quote) quote = undefined;
      else word = (word ?? '') + char;
    } else if (char === '"' || char === "'") {
      quote = char;
      word ??= '';
    } else if (char === '#' && word === undefined) {
      const end = text.indexOf('\n', at);
      at = (end < 0 ? text.length : end) - 1;
    } else if (BLANKS.has(char)) {
      endWord();
    } else if (ENDS.has(char)) {
      endCommand();
    } else {
      word = (word ?? '') + char;
    }
  }
  endCommand();
  return commands;
}

/**
 * Do the words of one command add a server of this name? The name is the first word after `mcp add` that is no option.
 * An option can take the next word as its value, so the name can also come after such a word.
 */
function addsIn(words: readonly string[], name: string): boolean {
  let before = '';
  let naming = false;
  let afterOption = false;
  for (const word of words) {
    if (before === 'mcp' && word === 'add') {
      naming = true;
      afterOption = false;
    } else if (naming) {
      const option = word.startsWith('-');
      if (word === name) return true;
      naming = option || afterOption;
      afterOption = option && !word.includes('=');
    }
    before = word;
  }
  return false;
}

/** Does a line of the script add an MCP server of this name? */
export const scriptAddsServer = (bytes: Buffer, name: string): boolean =>
  commandsOf(bytes.toString('utf8')).some(words => addsIn(words, name));
