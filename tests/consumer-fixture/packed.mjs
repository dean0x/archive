import * as curation from '@dean0x/curation';

const cwd = process.cwd();
const reports = [];
const status = await curation.runCurationCommand(['status'], { cwd });
const notes = typeof curation.runNotesCommand === 'function'
  ? await curation.runNotesCommand(['seedlings'], { cwd, env: process.env, report: message => reports.push(message) })
  : null;
process.stdout.write(JSON.stringify({ status, notes, reports }));
