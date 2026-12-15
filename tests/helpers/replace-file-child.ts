import { renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

// A second process that replaces a file with a new inode, as an editor does.
const [, , target, content] = process.argv;
if (target === undefined || content === undefined) process.exit(2);
const temp = join(dirname(target), 'replace-file-fixture');
writeFileSync(temp, content, { mode: 0o600 });
renameSync(temp, target);
