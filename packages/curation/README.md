# Curation

Curation is an ESM library for local project knowledge. It includes the code it needs from the archive. It does not install a command.

Use Node.js 22.22.0 or later on macOS or Linux:

```sh
npm i @dean0x/curation
```

Use `runCurationCommand(argv, { cwd })` to run a curation subcommand in an active archive project. Use `runNotesCommand(argv, { cwd, env })` to search its notes. Use `runCurationWorker()` as the detached worker entry point. It reads the worker environment. These functions check the project and get its reference internally.

Curation 0.3.0 passed `status` and notes checks with stand-alone projects of Archive 0.2.3 and 0.2.5.

Curation 0.2.0 passed `status` and notes checks with projects from these archive versions:

- Archive 0.1.1: stand-alone projects. This archive version does not create managed projects.
- Archive 0.2.2 and 0.2.3: stand-alone and managed projects.

Curation 0.1.0 looks for `.archive/` and cannot find new Git stores under `.git/archive-store/`. It does not export `runNotesCommand`.

A project record does not hold its archive version. If the library reports `UNSUPPORTED_PROJECT_RECORD`, update to the latest version of `@dean0x/curation`. This error does not mean the project is off.

The hook handlers, the lifecycle slots, `sessionLessons` and `triggerNoteJob` are for the archive CLI. The last two first appear in 0.3.0. The CLI has its own copy of curation and the archive code. The library does not export a function to make the project reference that these interfaces need. It has no TypeScript declarations.

For the `archive` command, install `@dean0x/archive` instead. It already includes curation. See the [API page](https://github.com/dean0x/archive/blob/main/docs/api.md#curation-api) for the full API and limits.
