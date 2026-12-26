# Curation

Curation is an ESM library for local project knowledge. It includes the code it needs from the archive. It does not install a command.

Use Node.js 22.22.0 or later on macOS or Linux:

```sh
npm i @dean0x/curation
```

In version 0.1.0, use `runCurationCommand(argv, { cwd })` to run a curation subcommand in an active archive project. Use `runCurationWorker()` as the detached worker entry point. It reads the worker environment. Both functions check the project and get its reference internally.

The hook handlers and lifecycle slots are for the archive CLI. The CLI has its own copy of curation and the archive code. The library does not export a function to make the project reference that these interfaces need. Version 0.1.0 has no TypeScript declarations.

For the `archive` command, install `@dean0x/archive` instead. It already includes curation. See the [API page](https://github.com/dean0x/archive/blob/main/docs/api.md#curation-api) for the full API and limits.
