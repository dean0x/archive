import { appendFileSync } from 'node:fs';
import { registerHooks } from 'node:module';

// A preload for the built CLI. It writes each module that `bin.js` loads for a command, one line for each. The shared
// chunks load before every command, so they do not count.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (context.parentURL?.endsWith('/dist/bin.js') && specifier.startsWith('./') && !specifier.startsWith('./chunk-')) {
      appendFileSync(process.env.RECORD_IMPORTS_FILE, `${specifier}\n`);
    }
    return nextResolve(specifier, context);
  },
});
