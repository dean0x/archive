# Changelog

All notable changes to the published package are in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.1.1] - 2026-12-18

### Added

- `archive --help` prints the usage and the commands. `archive --version` prints the version.
- `archive <command> --help` and `archive <command> <subcommand> --help` print the help of that command.

### Fixed

- An unknown command prints a short error and a usage hint. Before, it exited 1 with no output.
- `archive` with no command prints the usage on stderr and exits 1.

## [0.1.0] - 2026-12-18

### Added

- Capture Claude Code sessions and keep a redacted archive on this machine.
- Search and read past sessions with the recall CLI and the MCP server.
- Remove sessions from the archive with `archive forget`.
- Set up, remove and check a project with `init`, `uninstall` and `doctor`.
- Run curation automatically in active Git projects.
