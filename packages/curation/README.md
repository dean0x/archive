# Curation

Curation is an ESM library for local project knowledge. It includes the code it needs from the archive. It does not install a command.

Use Node.js 22.22.0 or later on macOS or Linux:

```sh
npm install @dean0x/curation@0.1.0
```

Use `runCurationCommand(argv, { cwd })` to run a curation subcommand. A host worker can call `runCurationWorker()`. If the host uses `createHandlers({ entry })`, pass the absolute path of its entry and route the `curation-worker` command to `runCurationWorker()`.

The lifecycle slots need a project reference from this bundle. The package does not export a function to make that reference. Do not pass a reference from a second archive copy. This release has no TypeScript declarations.

For the `archive` command, install `@dean0x/archive` instead. It already includes curation. See the [project guide](https://github.com/dean0x/archive#curation-api) for the full API and limits.
