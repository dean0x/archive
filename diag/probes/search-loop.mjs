// Searches again and again for at most one minute. node search-loop.mjs <bin> <project>
import { spawnSync } from 'node:child_process';
const [, , bin, cwd] = process.argv;
const end = performance.now() + 60_000;
while (performance.now() < end) spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', bin, 'recall', 'search', 'walnut'], { cwd, stdio: 'ignore', windowsHide: true });
