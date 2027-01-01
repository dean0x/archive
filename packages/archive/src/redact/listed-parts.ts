import { LISTED_FILE_DROP, isSecretFilePath } from './secret-files.js';

/** A line of a search with line numbers: `<path>:<line>:<text>`. */
const NUMBERED_LINE = /^(.+?):\d+:/u;

/** The text with each line of a listed file in a search as the marker. The same text is given if there is none. */
export function withoutListedParts(text: string, folder: string): string {
  return text.split('\n').map(line => {
    const found = NUMBERED_LINE.exec(line);
    const path = found?.[1];
    return path !== undefined && (isSecretFilePath(path) || isSecretFilePath(`${folder}/${path}`))
      ? `${found?.[0] ?? ''}${LISTED_FILE_DROP}` : line;
  }).join('\n');
}
