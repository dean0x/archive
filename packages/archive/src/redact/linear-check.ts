const MAX_PATTERN = 8192;
const MAX_DEPTH = 32;
const MAX_REPEAT = 1024;
const BOUNDS = /^\{(\d{1,4})(?:,(\d{0,4}))?\}/;

interface Group {
  variable: boolean;
}

/** Certify a fixed subset of JavaScript patterns, not all linear patterns. */
export function isLinearPattern(pattern: string): boolean {
  if (pattern.length === 0 || pattern.length > MAX_PATTERN) return false;
  const groups: Group[] = [{ variable: false }];
  let inClass = false;
  let variableAtom = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const char = pattern[i];
    const group = groups.at(-1);
    if (group === undefined) return false;
    if (char === '\\') {
      const escape = pattern[i + 1];
      if (escape === undefined || (!inClass && /[1-9k]/.test(escape))) return false;
      i += 1;
      variableAtom = false;
      continue;
    }
    if (inClass) {
      if (char === ']') inClass = false;
      continue;
    }
    if (char === '[') inClass = true;
    if (char === '(') {
      if (pattern[i + 1] === '?') {
        if (!pattern.startsWith('(?:', i)) return false;
        i += 2;
      }
      if (groups.length === MAX_DEPTH) return false;
      groups.push({ variable: false });
    }
    if (char === ')') {
      if (groups.length === 1) return false;
      groups.pop();
      const parent = groups.at(-1);
      if (parent === undefined) return false;
      parent.variable ||= group.variable;
      variableAtom = group.variable;
      continue;
    }
    if (char === '|') group.variable = true;
    if (char === '+' || char === '*') return false;
    if (char === '?' || char === '{') {
      let max = 1;
      if (char === '{') {
        const bound = BOUNDS.exec(pattern.slice(i));
        if (bound === null || bound[2] === '') return false;
        max = Number(bound[2] ?? bound[1]);
        if (max > MAX_REPEAT || max < Number(bound[1])) return false;
        i += bound[0].length - 1;
      }
      // A repeat over alternatives or other repeats can have too many paths.
      if (max > 1 && variableAtom) return false;
      group.variable = true;
      if (pattern[i + 1] === '?') i += 1;
    }
    variableAtom = false;
  }
  return !inClass && groups.length === 1;
}
