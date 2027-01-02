# Changelog

All notable changes to the published package are in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

- The curation library can find, start and stop Claude Code on Windows. The `archive` command does not yet run on Windows.
- If curation cannot confirm that Claude Code ended after a stop, it keeps its claim on the store. A purge then waits, also on macOS and Linux.

## [0.5.1] - 2027-01-02

Curation can use the lessons store again after a hard stop during a write. All lessons from before the stop stay.

Curation can use the last saved start time after an interrupted save.

## [0.5.0] - 2027-01-02

This is the curation library of Archive 0.5.0. That version of the `archive` command also stores the sessions of OpenCode, Goose, Cline, Crush and Aider. The store of the notes does not change.

- If `archive` stored sessions of these agents in the project, the curator also sends excerpts of them to the model through Claude Code. To leave an agent out, add its name to the field `off` in the file `archive/agents.json` in the store.
- No message to these agents counts as typed by you. A message to OpenCode, Goose or Cline can support a note together with a second source. A message to Crush or Aider never does.
- Curation does not log a missing capture record before the first capture.

## [0.4.0] - 2027-01-01

**Before you update:** Update DevFlow and the `archive` command together. The first run that can write the curation store changes its format. Version 0.3 cannot read the upgraded store. There is no way back to 0.3 with that store.

`archive curation status`, `list`, `show`, and `archive doctor` read both store formats without an upgrade. Session start and `archive notes` read notes from the index. In a managed project, run a write that needs an upgrade with `devflow archive …`, or end managed mode with `archive init --stand-alone`.

- Curation adds the `wish` note kind. One clear message that you type in Claude Code can qualify a wish for a second look.
- New notes need a second look before automatic activation. A proposed replacement leaves the old note active until the replacement passes or you accept it.
- The `list` subcommand shows active, waiting or removed notes. It supports `--waiting`, `--removed` and `--json`. Use a four-character code to show or manage a note.
- Extracts use less session text. All curator calls share one call per 30 minutes for each project. There is no daily call or token limit.
- `status` shows the next review date or state. A review can span multiple calls.
- A purge removes note text from the active list, the waiting list, the removed list and note history.

## [0.3.0] - 2026-12-31

This is the curation library of Archive 0.3.0. That version of the `archive` command works with Codex, Pi, Kimi Code, Qwen Code and Gemini CLI, and it stores their sessions. Only Claude Code writes the lessons. A person who uses only Codex gets history and search from `archive`, but no new lessons yet.

**What an update does in a project that already uses the library**

- The library reads no session file of an agent, and it writes nothing into the settings of an agent. The `archive` command does that.
- If `archive` stored sessions of other agents in the project, the curator also sends excerpts of them to the model through Claude Code.

**Leave an agent out**

In the file `archive/agents.json` in the store, add the name of the agent to the field `off`, for example `{"v":1,"agents":{},"off":["gemini-cli"]}`. The curator then sends no text of the stored sessions of this agent. Notes that exist stay. The file counts for one project only.

**Go back to 0.2.0**

Install `@dean0x/curation@0.2.0`. Its `status` and its note worker passed on a store that Archive 0.3.0 wrote. It does not read the field `off`, and it does not know which agent a stored session is from. So it can send stored messages and answers of the other agents to the model, also of an agent that was off. To prevent this, first remove those sessions with `archive forget`, as [Go back to 0.2.5](https://github.com/dean0x/archive/blob/main/docs/commands.md#go-back-to-025) says.

This version passed `status`, the note worker and notes checks with stand-alone projects of Archive 0.2.3 and 0.2.5.

### Added

- `openRunnerNote` gives the line that `init` prints while no program is set to write the lessons.
- `missingRunnerNote` gives the line that `init` prints while the set program is gone: not on the search path, and not at its recorded place.
- `curatorNames` gives the names that `init --curator` takes. `findCurator` checks that the program of a name is there, and `chooseCurator` sets it.
- `sessionLessons` gives the lessons of a project to the server of another agent, and `triggerNoteJob` starts the worker for it.
- `init --curator` can set the program that writes the lessons. This version can use only `claude-code`.
- `writerNote` gives the line that names the program and the company that get excerpts of the sessions.
- The report of `doctor` has the field `runner`, the state of the program that writes the lessons.
- A hook that has no time left to start the worker counts the skipped start. A fault of that write changes nothing for the hook.
- A worker that a hook starts gets `CODEX_HOME`.
- `promote` also writes the skill to `.agents/skills/<name>/SKILL.md`, the folder that other agents read. It never changes a file that is there, and its report says what happened to the second file.
- `status` says what waits among the sessions of other agents: older sessions that `archive init` adds, sessions with too many events, and rows that this version cannot read.
- `status` names the second file of each promoted skill that a purge left.

### Changed

- `doctor` gives `setup` as `ok` while no program is set in a stand-alone project, when the store and the old ledger are good.
- `status` names `archive init --curator claude-code` for a set program that this version cannot use.
- With no program set, the install of a Git project now succeeds with no `claude` file on the search path. The lessons wait until Claude Code is there and signed in.
- The first run takes the ten sessions with the newest start, not the ten newest captures. It passes the messages that the other sessions have at that time.
- The weekly review changes only a note whose messages it read.
- Each excerpt that goes to the model now has its time and the name of its agent program.
- The worker passes a session of another agent that it cannot read, and goes on. `status` lists it with the parked batches.
- `status` names the program that writes the lessons, and says why the lessons wait.
- With no curator set, `status` names `archive init`, except in a managed project.
- The message of `CURATION_VERSION` is now "The model command or its version is not supported."
- An older message no longer changes a note that a newer message of yours supports. A contradiction does not count as support. The worker leaves such a change out and saves the rest of the answer.
- A call while signed out no longer uses a part of the daily allowance.

### Fixed

- `runNotesCommand` now gives the code `INTERNAL` when a read of the notes fails.
- `status` and `doctor` now name the 24-hour limit when it ends later than the UTC day.
- On Linux, in rare cases a command said that the project is not active when it was active.

## [0.2.0] - 2026-12-28

### Added

- `runNotesCommand` searches active lessons and old devflow notes without a database or a write.
- The curation report shows the last curator result and the call and token totals for each UTC day in the log.
- The worker checks the next call's estimated token use against a 150,000-token allowance for each UTC day. `status` and `doctor` show the allowance and any wait. A damaged line in the call log does not stop the curator. `doctor` counts such lines.
- `curation status` and `doctor` say why the curator refused an answer or a note. After a good call, they say how many notes it left out. `doctor` has the new fields `lastAnswer` and `answerForm`. The call log never holds answer text.

### Changed

- Curation uses the archive store that the project selected. Linked worktrees share the same store.
- The library supports stand-alone and managed Git stores in the Git common folder. Version 0.1.0 looks only in `.archive/`.
- `status` identifies unsupported project record forms. It no longer reports these forms as inactive when the project matches its Git anchor.
- The notes index keeps the full text and id of each item in the short context. Install and worker runs replace an earlier index format.
- The start context asks the model to pass relevant notes to agents. It shows the search command when it finds an old ledger and the command fits.
- Old devflow curation keeps its setting if the ledger is unreadable. On uninstall, the host gets the file and key for any setting it must restore by hand.
- From Claude Code 2.1.354, the curator asks for its answer in a fixed JSON form, with up to three turns. Older Claude Code versions use the earlier answer form.
- A managed worker discards pending feedback once per consent grant.

### Fixed

- The worker follows the recorded Claude launcher after an update.
- If the active list is full, a note can wait as a candidate. If the candidate list is full, skip that addition or replacement and keep the rest of the reply.
- One bad note no longer loses the other notes of the same answer. A note that depends on the bad note stays out too.
- The curator now reads an answer with a code fence around its one JSON object, or with text on other lines.
- A run that saves no note because all notes are refused no longer looks like a good call.

## [0.1.0] - 2026-12-18

### Added

- Standalone JavaScript library for curation.
- `runCurationCommand` and `runCurationWorker` for library hosts. The hook handlers and lifecycle slots are for the archive CLI.
- This release has no TypeScript declarations.
