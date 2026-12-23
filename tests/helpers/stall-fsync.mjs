// Preload for a child process: every asynchronous `fsync` starts and never ends, like a stalled disk.
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';

fs.fsync = () => undefined;
syncBuiltinESMExports();
