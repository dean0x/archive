// Values that nest very deep, for the tests of the readers. `JSON.stringify` can not write such a value, so a test
// writes its rows with a mark and puts the value in as text.

/** The mark in the place of a deep value. */
export const DEEP = '@@DEEP@@';
/** The text at the bottom of each deep value. */
export const DEEP_TEXT = 'Invented deep text.';
/** Far more levels than `JSON.stringify` can write. */
export const TOO_DEEP = 20_000;

/** The JSON of an object that nests `levels` deep. */
export const deepJson = (levels: number): string => `${'{"a":'.repeat(levels)}"${DEEP_TEXT}"${'}'.repeat(levels)}`;

/** The text with each mark, quotes included, as a value of `levels` levels. */
export const withDeep = (text: string, levels: number = TOO_DEEP): string =>
  text.replaceAll(`"${DEEP}"`, deepJson(levels));
