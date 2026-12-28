# Changelog

All notable changes to the published package are in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- `runNotesCommand` searches active lessons and old devflow notes without a database or a write.
- The curation report shows the last curator result and the call and token totals for each UTC day in the log.
- The worker checks the next call's estimated token use against a 150,000-token allowance for each UTC day. `status` and `doctor` show the allowance and any wait.
- The archive CLI can set the curator model for a Git project.
- `curation status` and `doctor` say why the curator refused an answer or a note. After a good call, they say how many notes it left out. `doctor` has the new fields `lastAnswer` and `answerForm`. The call log never holds answer text.

### Changed

- Curation uses the archive store that the project selected. Linked worktrees share the same store.
- Managed stores record `managed: true` in `project.json`. Version 0.1.x sees a managed archive as not active. Use 0.2.0 or later.
- The notes index keeps the full text and id of each item in the short context. Install and worker runs replace an earlier index format.
- The start context asks the model to pass relevant notes to agents. It shows the search command when it finds an old ledger and the command fits.
- Old devflow curation keeps its setting if the ledger is unreadable. On uninstall, the host gets the file and key for any setting it must restore by hand.
- From Claude Code 2.1.354, the curator asks for its answer in a fixed JSON form, with up to three turns. Most calls use two turns and about 2,000 more input tokens than before. A call with a correction uses about twice the input tokens. Older versions work as before.

### Fixed

- The worker follows the recorded Claude launcher after an update.
- If the active list is full, a note can wait as a candidate. If the candidate list is full, skip that addition or replacement and keep the rest of the reply.
- One bad note no longer loses the other notes of the same answer. A note that depends on the bad note stays out too.
- The curator now reads an answer with a code fence around its one JSON object, or with text on other lines.
- A run that saves no note because all notes are refused no longer looks like a good call.

### Removed

- A managed worker discards pending feedback once when it first sees a consent grant. It does this again only when the grant changes.

## [0.1.0] - 2026-12-18

### Added

- Standalone JavaScript library for curation.
- `runCurationCommand` and `runCurationWorker` for library hosts. The hook handlers and lifecycle slots are for the archive CLI.
- This release has no TypeScript declarations.
