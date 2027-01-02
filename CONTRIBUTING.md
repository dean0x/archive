# Contributing

The `@dean0x/archive` npm package provides the `archive` command. It includes curation. Other tools can use the separate `@dean0x/curation` library.

## Packages

The repo holds a session archive with recall, and curation. Plans are in `.devflow/docs/design/`.

- `packages/contract` defines shared types and parsers. It is private.
- `packages/archive` owns project checks, records and redaction. It is private.
- `packages/cli` builds the `@dean0x/archive` CLI from workspace source.
- `packages/curation` builds the standalone `@dean0x/curation` library.

[API](docs/api.md) describes the interfaces between the packages.

npm shows `packages/cli/README.md` on the page of `@dean0x/archive`. This file has the same text as `README.md`. Change both files together, and use only absolute links in them.

## Develop from this workspace

Run `npm ci` and `npm run build` in the workspace. Run `node <workspace>/packages/cli/dist/bin.js init` in a separate project folder. Replace `<workspace>` with the absolute path to the workspace.

## Local checks

Use Node.js 22.22.0 or later. Run these commands from the workspace root:

```sh
npm ci
npm run check
npm run build
npm run gen:rules:check
npm test
```

After the build, `npm run test:mixed` shares one store between this code and released versions. It downloads the released packages from the npm registry, and CI runs it in a job of its own.

After the build, `npm run test:windows` runs the tests listed in `vitest.windows.config.ts`.

The perf checks need the build. Run `npm run test:perf` to run all of them, or name one file. The hook latency check also runs in CI. The large session check needs 100 MB of free disk space. The query scale check builds a search index of one million events in a temporary folder. The strict run of the agent import check needs 20 GB of free disk space.

A normal perf run asserts only a wide hang bound for the hook latency, redaction and search checks, and prints the times. Set `ARCHIVE_PERF_STRICT=1` to assert the time targets of the hook latency, redaction, one million event search and MCP start checks, and the time and memory targets of the agent import check. Without it, the agent import check also uses small sizes.

## Release

Each package has its own version and changelog. You can release either package first.

Before a release, run `npm run probes:check` after `npm run build`. It reads the results of the probes of the real agent programs and prints two lists. The first list holds the agents whose reader code changed after their pass. If an active agent is in it, the command ends with exit code 1. Run the probes of that agent again before the release. The second list holds the agents whose pass names no reader code.

1. Set the version in the package manifest and update `package-lock.json` in a release PR.
2. Add a `## [X.Y.Z] - YYYY-MM-DD` section to that package's `CHANGELOG.md`. Keep `## [Unreleased]` empty.
3. After the PR merges, tag the merged commit on `main` with `archive-vX.Y.Z` or `curation-vX.Y.Z`.
4. Push the tag for the package to release. A full release uses `latest`. A pre-release uses a separate npm dist-tag.

Limit deployments to `npm-publish` to the two release tag patterns. Require one reviewer and prevent admin bypass. Restrict who can create release tags. After the first release, require two-factor authentication, disallow npm tokens and revoke any bootstrap token.
