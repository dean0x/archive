// Opens a file as Node does, says ready, and waits. node hold-file.mjs <file> <ms>
import { closeSync, openSync } from 'node:fs';
const fd = openSync(process.argv[2], 'r');
console.log('ready');
setTimeout(() => closeSync(fd), Number(process.argv[3]));
