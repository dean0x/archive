/**
 * A value that came from JSON, written as JSON again, or undefined for one that nests too deep to be written. A file of
 * an agent can hold such a value: it is read, but `JSON.stringify` throws for it. So a caller treats undefined as a text
 * that it can not judge or keep, never as an empty text.
 */
export function jsonText(
  value: unknown, replacer?: (key: string, value: unknown) => unknown, space?: number,
): string | undefined {
  try {
    return JSON.stringify(value, replacer, space);
  } catch {
    return undefined;
  }
}
