# Commands

## Install the CLI

Use Node.js 22.22.0 or later on macOS or Linux. The archive needs Git, also for a folder without Git. Install the CLI globally. A local npm install is not supported for the CLI.

```sh
npm i -g @dean0x/archive
```

The package includes curation. You do not need to install the separate curation library.

The archive supports file locks on macOS and Linux. On other systems, an operation that needs a lock stops with `IO_ERROR`.

Open a terminal in the project folder that you want to archive. Run `archive init`. [Your data](privacy.md) tells you where the store is and which settings `init` writes. Submodules, separate Git folders and bare repositories are not supported.

## Help and version

Run `archive --help` to see the commands. Run `archive <command> --help` to see the help of one command, for example `archive recall --help` or `archive recall search --help`. Run `archive --version` to see the installed version. An unknown command prints `BAD_INPUT` and a hint, and exits 1. `archive` with no command prints the usage on stderr and exits 1.

## All commands

| Command | What it does |
|---|---|
| `archive init [--curator <name>] [--curator-model <id>]` | Sets up the archive in this project. A second run changes nothing. See [Init](#init) |
| `archive init --stand-alone` | Returns a managed project to stand-alone capture. See [Managed mode](privacy.md#managed-mode) |
| `archive doctor` | Reports the state of the install and the capture |
| `archive uninstall [--purge]` | Removes the archive hooks. `--purge` also removes the store. See [Uninstall](privacy.md#uninstall) |
| `archive recall search <term>...` | Searches the past sessions. See [Recall](recall.md) |
| `archive recall show <citation>` | Shows one event of a session. See [Recall](recall.md) |
| `archive notes [words...]` | Searches active lessons and old devflow notes. See [Read the notes](curation.md#read-the-notes) |
| `archive curation <sub>` | Runs a curation command. See [Manage the notes](curation.md#manage-the-notes) |
| `archive add` | Stores one session of another agent from stdin. `archive add --help` names the fields and the limits |
| `archive add --held <session id>` | Lets one held session in |
| `archive forget <session id>...` | Forgets 1 to 1,000 sessions. See [Maintenance](#maintenance) |
| `archive forget --match <regex>` | Lists the stored sessions and items that match. See [Maintenance](#maintenance) |
| `archive redact --rerun` | Applies the current redaction rules again. See [Maintenance](#maintenance) |
| `archive reindex` | Builds a new search index. See [Maintenance](#maintenance) |
| `archive mcp` | Starts the MCP server. Claude Code runs this command. See [MCP server](recall.md#mcp-server) |

A command that succeeds exits 0. A command that fails prints an error code and a fixed message, and exits 1.

If a reader closes the pipe early, as in `archive recall search --help | head`, the command ends with no error text.

## Init

`--curator` and `--curator-model` can come in either order, each at most one time. `--stand-alone` comes alone. See [What curation needs](curation.md#what-curation-needs).

`init` also lets other agents join a stand-alone project: Codex, Pi, Kimi Code, Qwen Code and Gemini CLI. If one of them is on this machine, `init` covers all its sessions, puts the project on the list of this machine and adds the entry of this tool to its settings. It also adds again an entry that you took out, and it never changes an entry that is not ours. It names the agents that it found and the company that writes the lessons. A step that fails does not fail `init`: a line names it, and the next `init` does it. If none of them is on this machine, `init` writes nothing outside the project for them. See [Leave out an agent](curation.md#leave-out-an-agent).

## Doctor

`archive doctor` reports `setup` as `ok` or the first setup error. While no program is set to write the lessons, a stand-alone project can have `setup` as `ok`, and `doctor` says which program the lessons will use.

In a stand-alone project, the field `otherAgents` says for each other agent if it is on this machine and if this version reads it. For an agent that is read, it also gives the state of each entry and the counts of the last scan. Lines after the report name what waits for you: older sessions, held sessions, a file that cannot be read, and a project that is not on the list of this machine.

If a hook has no time left to start the lesson worker, it counts the skipped start. From three skipped starts on, `doctor` names them. The next worker that runs ends the count.

`doctor` also reports `curator` as the last curator call result. `lastAnswer` says why the curator refused the last answer, or how many notes it left out. It is `null` if there is nothing to say. `answerForm` is `structured` for Claude Code 2.1.354 or later and `text` for an older version. It is `null` if the version is not known. `doctor` also shows daily call counts and token totals. Its `dailyUsage` field shows the current UTC day, the limits and any wait. If that field is `null` for a fault, `dailyUsageFault` names the file and says what to do. `damagedLogLines` counts the damaged lines of the curator call log. In a Git project, it tells you if the store is still in `.archive/`.

The hook entries use absolute paths for Node and the archive CLI. If either path moves, capture stops. Run `archive doctor` in the project folder to see the problem. Run `archive init` again to replace the old hook entries.

## Maintenance

Run these commands in the project folder, or in a subfolder of it. The project must pass all four project checks.

- `archive forget <session id>...` forgets 1 to 1,000 sessions. It asks each module with a forget step to prepare, then it forgets the sessions in the archive, then it tells each module the result. If a module fails to prepare, nothing is forgotten. If a module fails after the archive forget, the command prints the code and exits 1. Run the same command again to finish. An id that has no record gets a tombstone too, so a later capture of it writes nothing. The command also removes each complete lesson that cites the session. A skill file that you made with `promote` stays. For a session of another agent, the command records digests of its first messages, so that a later copy is not stored. If the `.agent.json` file of such a session could not be read and no digest could be made, the command still forgets it, prints `a later copy is not recognized: <session id>. Its .agent.json file could not be read.` and exits 1.
  - A Codex subagent is a session of its own. When the command deletes a session, it also deletes the subagent sessions below it, at each depth. It never deletes the parent session or another subagent of the same parent. It prints `subagent session in this forget: <session id>` for each one, also if a later step fails.
  - The command goes at most 16 levels down, and subagent sessions do not bring one run above 1,000 sessions. It names each highest subagent session that stays: `subagent session, not deleted: <session id> (sessions below it: <count>). To forget it: archive forget <session id>`, and exits 1.
  - If you delete a subagent and its parent stays, the command prints `the parent session can still hold text of the subagent, for example its result: <session id>. To forget it: archive forget <session id>` and exits 1.
  - A session of another agent with no readable `.agent.json` file has no known parent. If you forget a session of another agent and such sessions stay, the command prints their count and at most 10 ids, and exits 1. It is not known if they are subagents of the deleted sessions.
  - A subagent session that the archive reads after you forgot its parent is not stored.
  - If the stored sessions of other agents change before the delete, the command makes its list of sessions again, at most 3 times. It prints the names of the last list. After the third list it prints `CONCURRENT_CHANGE` and the archive deletes nothing. Run the command again.
- `archive forget --match <regex>` lists the sessions and the module items whose stored text still matches. It prints session ids and item ids, never the matched text. A long prompt of another agent can be stored in pieces. The command tests each piece, and also the joined pieces, so a match over a border is found. `^` and `$` then hold at the ends of each piece too. The regex has at most 1,024 characters and runs in a thread with a time limit of 30 seconds for each scan. If a scan does not finish, the command prints `not clean` on stderr and exits 1. It prints `clean` only if nothing matches and every scan finished.
- Both `forget` commands tell you that the source transcript of Claude Code keeps the text until Claude Code deletes it. Snapshots and backups are out of scope.
- `archive redact --rerun` applies the current redaction rules again to every stored string. It uses source transcripts when available. In managed mode it reads a transcript only with current consent. If consent ends, it uses only stored text for the rest of the run. Stored text can miss a secret cut at the text limit. In managed mode the command reports which text it can use. If a session has a tool call to drop and its `.src.json` file cannot be read, the command keeps the events of that session, names it and finishes the other sessions. It then exits 1. Repair the file and run the command again. A second run with no such session changes nothing.
- `archive reindex` builds a new search index from the record. The cursor and every session stay.
- A maintenance command that finds another one at work stops with `LOCK_BUSY`. Run it again later.

## Upgrade notes

- Curation library 0.1.0 cannot find new Git stores under `.git/archive-store/`. See the [tested archive versions](api.md#curation-api) for curation 0.2.0.
- Versions 0.1.x put the store of a Git project in `.archive/` in the project folder. A Git project uses a store in `.archive/` only if the store matches its Git anchor and no common store exists. If the project uses the common store, `init` and `doctor` report a valid older store in `.archive/`. Its sessions stay on disk.
- `uninstall` restores Claude Code memory settings only if an earlier install saved them.
