import { expect, it } from 'vitest';
import { loadLifecycle } from '../src/install/launch.js';

// Keep this file free of every other import that loads SQLite. Node writes its notice one time in a process, so only
// the first load can show it.

it('gives no notice of Node when the lifecycle loads SQLite for the first time', async () => {
  const seen: string[] = [];
  const real = process.emitWarning;
  process.emitWarning = ((warning: string | Error) => { seen.push(String(warning)); }) as typeof process.emitWarning;
  try {
    const loaded = await loadLifecycle();

    expect(loaded.ok).toBe(true);
    expect(seen.filter(warning => warning.includes('SQLite'))).toHaveLength(0);
  } finally {
    process.emitWarning = real;
  }
});
