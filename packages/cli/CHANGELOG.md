# Changelog

All notable changes to the published package are in this file.
The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the versions follow [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.5.1] - 2027-01-02

If a hard stop interrupts a lesson write, the next lesson job or `archive init` recovers the lessons store. The lessons from before the stop stay. `archive doctor` names the command to run.

Outside Git, `archive init` keeps unrecognized folders and lists them in its report.

If a purge cannot finish, `archive uninstall --purge` lists the folders that stay. Move your own folders to another place, then run it again.

Archive keeps temporary search data in memory.

Archive can resume session capture after a stop during a consent save.

A linked worktree opens the archive only if its project lists it. If you moved a worktree by hand, run `git worktree repair <new path>` in the main checkout.

On Windows, the CLI explains that the archive does not run there yet.

## [0.5.0] - 2027-01-02

Archive now also reads the sessions of OpenCode, Goose, Cline, Crush and Aider. So one search finds the work of eleven coding agents. OpenCode, Goose and Crush can search the history of the project, and they get its notes. Cline and Aider have no search of their own: run `archive recall search` in the project folder.

We tested with the real programs: OpenCode 1.19.6 and 2.7.0, Goose 1.64.0, Cline 3.0.77, Crush 1.2.1 and Aider 0.86.2. Each of them has limits: see [OpenCode and Goose](https://github.com/dean0x/archive/blob/main/docs/opencode-goose.md) and [Cline, Crush and Aider](https://github.com/dean0x/archive/blob/main/docs/cline-crush-aider.md).

**Before you update**

To leave one of these agents out of a project, add its name to `off` in `archive/agents.json` in the store **before** you update. The names are `opencode`, `goose`, `cline`, `crush` and `aider`. See [Leave out an agent](https://github.com/dean0x/archive/blob/main/docs/privacy.md#leave-out-an-agent). The curator sends excerpts of the sessions that are stored to Anthropic, through Claude Code.

### Added

- The capture worker reads the sessions of OpenCode, Goose, Cline, Crush and Aider, for the sessions of the project only. It reads the files of Crush and Aider only in a Git project, and only if Git does not track them.
- `archive init` adds our search to the settings of OpenCode and Crush, and makes a file of its own for Goose. It adds no entry to Goose if Goose would then lose comments or settings, and says why. `archive init --add-entry goose` adds it anyway.
- `archive doctor` names the files of Crush and Aider in the project that the archive does not read, and says why.

### Changed

- `archive init` reports when it upgrades the notes store to format 2.
- `archive init` and `archive doctor` report when a missing settings folder prevents an agent from getting an entry.
- In a session of any agent, the archive drops the result of a call that names a session file of Aider, Crush or Cline.

## [0.4.0] - 2027-01-01

**Before you update:** Update DevFlow and the `archive` command together. The first run that can write the curation store changes its format. Version 0.3 cannot read the upgraded store. There is no way back to 0.3 with that store.

`archive curation status`, `list`, `show`, and `archive doctor` read both store formats without an upgrade. Session start and `archive notes` read notes from the index. In a managed project, run a write that needs an upgrade with `devflow archive …`, or end managed mode with `archive init --stand-alone`.

**Unified long-term memory.** One memory for all your coding agents.

- A new note kind records what you want. One clear message that you type in Claude Code can qualify it for a second look.
- A second look checks the evidence and value of new notes before they go to sessions. A proposed replacement waits while the old note stays active.
- `archive curation list` shows active and waiting notes with four-character codes. Use `--waiting` or `--removed` to select a list. Add `--json` for JSON with full IDs.
- Extracts send less text. A project can make one curator call in 30 minutes, with no daily call or token limit.
- A review is due after seven days or sooner if enough notes become active. `archive curation status` shows when the next review is due.
- A purge removes note text from the active list, the waiting list, the removed list and note history.

## [0.3.1] - 2027-01-01

This version repairs a fault that could stop the archive of a project after an interrupted write. An update needs no other step: the stored files keep their form.

**How you see the fault**

- `archive add`, `archive forget`, `archive reindex` and `archive redact --rerun` print `IO_ERROR` at each try, new sessions are not stored, and no new lessons come. `archive recall` still finds the older sessions.
- After the update, `archive doctor` names the sessions. The next prompt that Archive stores repairs the store. No stored text is lost.
- Stop the sessions of your agents once after the update. A background process of an older version that still runs can cause the fault again until it ends. The next start of the new version then repairs it.

### Changed

- The first import of the sessions of other agents is more than two times as fast: 51 seconds in our test with 1,000 Codex sessions, against 145 before.
- A new prompt in a very large session of another agent is stored faster: 0.7 seconds in our test with a session of 1 GB, against 1.3 before.
- `archive doctor` says in one line when two sessions share a number in the store.
- `archive doctor` names a session that still waits after three busy writes.
- `archive doctor` no longer has a line on skipped starts of the lesson worker.

### Fixed

- After an interrupted write, two sessions could get the same number in the store. The archive could then no longer store, forget or list the sessions of the project. Each session now gets a number of its own, and a store with this fault is repaired.
- `archive doctor` and `archive uninstall` no longer print a warning of Node about SQLite.
- In a rare case, `archive init` or `archive uninstall` refused a file of Archive that another process replaced at that moment. They now look again.
- In a rare case, `archive add` stopped with "The project changed during the operation" while another process wrote to the store. It now reads the new file.
- On a slow computer, the lessons could start late or not at all. Now each hook that asks for them starts them.

## [0.3.0] - 2026-12-31

Archive now works with more coding agents than Claude Code: Codex, Pi, Kimi Code, Qwen Code and Gemini CLI. It reads the sessions of your project that these agents keep on your computer, so one search finds the work of all of them. Each of these agents can search the history of the project, and it gets the lessons of the project: Qwen Code and Gemini CLI at the start of a session, Codex, Pi and Kimi Code with their first search. Gemini CLI gets none while an editor controls it. Only Claude Code writes the lessons. To write them, it now also gets excerpts of the sessions of the other agents. If you use only Codex, you get history and search, but no new lessons yet.

**What an update does in a project that already uses Archive**

- Installing the package changes nothing. The change starts in the background at the next hook of Claude Code in the project, or when you run `archive init`. The hook can be in a session that is open now, for example at the end of an answer.
- To leave an agent out, change the file `agents.json` before you update. See the next part.
- After an update without `init`, Archive stores only the sessions of these agents that start after that moment.
- `archive init` also covers all their older sessions of the project. A background worker reads them at the next hook of Claude Code, or when one of these agents starts. For the lessons, Archive takes the ten newest of the older sessions of each agent. Search finds all of them.
- With one of these agents on your computer, the change also puts the project on a list in `~/.archive-machine/` and adds Archive to the settings of each agent that has its folder. For Codex it runs `codex mcp add`, and it keeps no copy of `config.toml`. For the others it adds to a JSON settings file. If that file is there, Archive first keeps a copy with the end `.archive-backup`. Qwen Code and Gemini CLI also get a start hook. An agent that you install later is added later. [Other agents](https://github.com/dean0x/archive/blob/main/docs/privacy.md#other-agents) names each file.
- The first background worker reads the start of each session file of the five agents that you do not leave out, also of other projects. It keeps a keyed digest of each.
- With none of these agents on your computer, Archive writes nothing outside the project for them.

**Leave an agent out**

The field `off` in the file `agents.json` counts for one project, so do this in each project that uses Archive. Another project can still add the entry to the settings of an agent. The file is `.git/archive-store/archive/agents.json` in a Git project. It is `.archive/archive/agents.json` in a folder without Git, and in a Git project that still uses an older store there.

- In a project that uses Archive, add the name of the agent to `off` and keep the rest. If the file is not there, make it with this content and file mode 600. Do this before you update.
- In a new project, close the sessions of your agents and run `archive init`. Then add the name to `off` and start your agents again. Do not make a store folder by hand.

```json
{"v":1,"agents":{},"off":["gemini-cli"]}
```

The names are `codex`, `pi`, `kimi-code`, `qwen-code` and `gemini-cli`. `archive doctor` then says that the agent is off. Archive stores no new session of this agent, adds nothing to its settings and gives it nothing, also no search. What Archive added to the settings before stays there until `uninstall`. Stored sessions and notes stay, and no text of this agent goes to the lessons. [Leave out an agent](https://github.com/dean0x/archive/blob/main/docs/privacy.md#leave-out-an-agent) has the details.

**Go back to 0.2.5**

First run `archive uninstall` of 0.3.0 in each project that uses Archive. Then run `npm i -g @dean0x/archive@0.2.5`, and `archive init` in each project. Your stored sessions stay, also those of the other agents. If you skip the first step, the entry in the other agents stays, and it does not start with 0.2.5.

Version 0.2.5 does not read the field `off`, and it does not know which agent a stored session is from. So its curator can send stored messages and answers of the other agents to Anthropic, also of an agent that was off. To prevent this, run `archive forget` for those sessions before the first step. [Go back to 0.2.5](https://github.com/dean0x/archive/blob/main/docs/commands.md#go-back-to-025) says how to find them.

### Added

- `archive add` stores one session of another agent from stdin: one JSON object for each line, with a limit of 16 MiB and 5,000 lines for a send, and of 200 sessions and 64 MiB for a project in one day. A second send adds only the new lines.
- `archive add --held <session id>` lets one held session in. If the session came from `archive add`, send it again.
- `archive forget` also takes the name that another agent gave to its session. It holds back a later session of another agent with two messages in a row of the forgotten one.
- A stand-alone project gets the file `agents.json` in its archive store. The file names the agents whose sessions the project takes. If its `off` list names an agent, `archive add` refuses the sessions of that agent.
- The capture worker finds and reads the session files of Codex, Pi, Kimi Code, Qwen Code and Gemini CLI, for the sessions of the project only. It does not read a compressed Codex session with more than 256 MB of text.
- `archive doctor` gives the number of sessions of other agents that are not stored because their folder is gone and its project is not known.
- `archive doctor` names each agent that the `off` list of `agents.json` turns off. The archive stores no sessions of such an agent, makes no entry in it, and gives it nothing, also no search.
- `archive doctor` says in one line when the store can not be written.
- `archive init --curator <name>` sets the program that writes the lessons of a Git project. This version can use only `claude-code`.
- `archive init` lets other agents join a stand-alone project: it covers their sessions, puts the project on the list of this machine and adds our entries in their settings.
- `archive doctor` of a stand-alone project has the field `otherAgents`, and adds a line for older or held sessions of other agents, for a file of theirs that it cannot read, and for a project that is not on the list of this machine.
- `archive doctor` says when a hook skipped three or more starts of the lesson worker because it had no time left.
- A lesson worker that a hook starts gets `CODEX_HOME`, as it gets the folder of Claude Code.
- `archive mcp --agent <name>` is the MCP server for another agent. It offers the search tools in a project that is on the list of this machine.
- `archive hook SessionStart --agent <name>` is the start hook of Qwen Code and Gemini CLI. It gives them the lessons of the project.
- `archive recall` and the MCP tools show the agent of a session from `archive add` in the last field of a header line. A row that the agent took back has the mark `undone`, and a row with a later version has the mark `replaced`. `archive recall show` also prints the id that the agent gave to the session.

### Changed

- While no program is set to write the lessons, `archive doctor` of a stand-alone project can give `setup` as `ok`.
- The archive also drops the result of a tool call that names a file such as `.env` in the field `include_pattern`. `archive redact --rerun` now judges every session of an earlier version again.
- In a Git project with no program set for the lessons, `archive init` no longer stops when it finds no `claude`. It writes the hooks and says that the lessons will use Claude Code when it is signed in.
- If the program that is set for the lessons is gone, `archive init` keeps the setting and says that the lessons wait.
- The first run of the lessons takes the ten sessions with the newest start, not the ten newest captures. It passes the messages that the other sessions have at that time.
- The weekly review changes only a note whose messages it read.
- Each excerpt that goes to the model now has its time and the name of its agent program.
- If the curator cannot read a session of another agent, such as one from `archive add`, it passes that session and goes on. `archive curation status` lists it with the parked batches.
- `archive curation status` names the program that writes the lessons, and says why the lessons wait. With no curator set, it names `archive init`, except in a managed project.
- `archive curation status` says what waits among the sessions of other agents: older sessions that `archive init` adds, sessions with too many events, and rows that this version cannot read.
- `archive curation promote` also writes the skill to `.agents/skills/<name>/SKILL.md`, the folder that other agents read. It never changes a file that is there, and it says what happened to the second file. `archive curation status` also names that file for a purged skill.
- The hooks of the archive work only for Claude Code. If another program runs the hooks in the settings of Claude Code, they do nothing. The proof is the path of the session file that Claude Code sends. If an event has no such path, the archive counts it and stores nothing, and `archive doctor` gives the count.
- If the stored sessions of other agents change before `archive forget` deletes, it makes its list of sessions again, at most three times. After the third list it prints `CONCURRENT_CHANGE` and the archive deletes nothing.
- An older message no longer changes a note that a newer message of yours supports. A contradiction does not count as support. The curator leaves such a change out and saves the rest of the answer.
- A call while signed out no longer uses a part of the daily allowance.

### Fixed

- At the start of a session, the hook now waits up to three seconds for Git, not one. If the first start of Git after the start of the computer is slow, the session still gets its start text and its capture. A normal start takes no longer than before.
- `archive redact --rerun` now finishes the other sessions when the `.src.json` file of one session cannot be read. It names that session, keeps its events for a later run and exits with code 1.
- The rules that `archive redact --rerun` applies now also cover a tool result that Archive reads after the run.
- On Linux, in rare cases a command said that the project is not active when it was active.

## [0.2.5] - 2026-12-29

### Fixed

- Archive now also drops the later output of a background command that reads a file such as `.env`. It drops the output of a background command that it does not know too.
- Archive now finds `.docker/config.json` in more forms of its path.
- `archive redact --rerun` applies these rules to the sessions that are already saved.
- `archive notes` now gives the code `INTERNAL` when a read of the notes fails.
- `curation status` now names the 24-hour limit when it ends later than the UTC day.

## [0.2.4] - 2026-12-29

### Fixed

- Archive now drops the content of files such as `.env` also when a tool of a connected server reads them.
- Archive no longer stores lines a second time when it reads a changed session file again in more than one part.

## [0.2.3] - 2026-12-28

### Added

- The curator checks the next call's estimated tokens against a daily allowance of 150,000 tokens per project. If the pack does not fit, it waits for the next UTC day without loss of events. `curation status` and `doctor` report the limits and any wait. A damaged line in the call log does not stop the curator. `doctor` counts such lines.

### Changed

- A matching project with an unsupported form of `project.json` now gives the code `UNSUPPORTED_PROJECT_RECORD`, not `NOT_ACTIVE`. The commands that check the project print this code, for example `archive doctor`, `archive recall`, `archive mcp`, `archive notes` and `archive curation`. `archive notes` and `archive curation` also tell you to update the package.

## [0.2.2] - 2026-12-26

### Added

- `curation status` and `doctor` say why the curator refused an answer or a note. After a good call, they say how many notes it left out. `doctor` has the new fields `lastAnswer` and `answerForm`. The call log never holds answer text.

### Changed

- From Claude Code 2.1.354, the curator asks for its answer in a fixed JSON form, with up to three turns. Most calls use two turns and about 2,000 more input tokens than before. A call with a correction uses about twice the input tokens. Older versions work as before.

### Fixed

- A new session no longer logs an error before its transcript exists.
- One bad note no longer loses the other notes of the same answer. A note that depends on the bad note stays out too.
- The curator now reads an answer with a code fence around its one JSON object, or with text on other lines.
- A run that saves no note because all notes are refused no longer looks like a good call.

## [0.2.1] - 2026-12-25

### Fixed

- The archive no longer records a `NOT_A_PROJECT` error for a session that has just started. The start waits in the queue until Claude Code writes the folder of the session, for one day at most. A session that ends without a folder, or that belongs to another folder, is still an error.
- A command ends with no error text if the reader closes the pipe early, as in `archive recall search --help | head`.
- If `init` finds no `claude` command in a Git project, it says so and tells you what to do. In a folder without Git, `init` still succeeds. It now tells you if it could not register the MCP server because `claude` did not run.

## [0.2.0] - 2026-12-24

### Added

- `archive notes` searches active lessons and old devflow notes. Use `--full` to read an entry. A managed store without current consent shows no entries and prints the reason to stderr.
- `init --curator-model <id>` sets the model for a Git project.
- `doctor` reports `setup`, the last curator result, and daily call and token totals.
- The archive checks for project consent in managed mode. It stores only sessions with a recorded start and no entry from before the current consent.

### Changed

- A new Git store uses `archive-store/` in the Git common folder. All linked worktrees share it. A Git project uses an existing `.archive/` store only if it matches the Git anchor and no common store exists. `init` and `doctor` report a valid older store that stays in `.archive/` but is not in use. `uninstall --purge` also reports that it keeps that store. It prints the full path of the active store before it removes it.
- `init` leaves Claude Code's own memory as it is. `uninstall` restores the values that an earlier install saved.
- `init --stand-alone` ends managed mode. It works only in a terminal. From then on the archive stores all sessions of the project, also earlier ones that Claude Code still keeps, and also those from a time when storage was off.
- Managed stores record `managed: true` in `project.json`. Version 0.1.x sees a managed archive as not active. Use 0.2.0 or later.
- A curation worker from 0.1.1 that runs at the switch to managed mode can finish its last run (at most 300 seconds) with lessons from sessions it read before.
- In managed mode, `redact --rerun` reads source transcripts only with current consent. The command reports when it uses only stored text.
- At session start, the archive asks the model to pass relevant notes to agents. It also shows the search command when it fits.
- Old devflow curation keeps its setting if `notes` cannot read the old ledger. `uninstall` names any setting it cannot restore. `notes` omits tracked ledgers in any letter case and old entries with private text.

### Fixed

- `uninstall` can remove the current hooks and the archive MCP entry if you deleted the store first.
- `init` checks that Git ignores local settings before it writes the store or hooks. A repeat run replaces the owned hooks and updates the recall entry after a Node path change.
- The archive stores prompts that you type while a session is busy.
- Text no person typed, such as a task notice or a plain `claude -p` prompt, is a system event.
- The curator follows the recorded Claude launcher after an update.
- If the active list is full, a note can wait as a candidate. If the candidate list is full, the curator skips an addition or replacement that needs a place. It keeps the rest of the reply.
- The background worker syncs queue items and session marks. The hook does not wait for a disk sync before it prints.
- If the queue fills in managed mode, the worker finds marked sessions that it did not store.
- If Git is not installed, does not run or does not answer in time, commands give the new error `GIT_FAILED`. Before, they said that the folder is not a project. The time limit is now 10 seconds for commands and background work. A queued capture waits up to 30 days for Git.
- The archive needs Git on the computer, also for a folder without Git. This was already so, and the error now names Git.

### Removed

- On the first run with a new consent, the curator drops notes still queued for feedback from the earlier consent. This also happens once on the first managed run of a 0.1.0 store.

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
