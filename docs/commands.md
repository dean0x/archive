# Commands

## Install the CLI

Use Node.js 22.22.0 or later on macOS or Linux. The archive does not run on Windows yet. The archive needs Git, also for a folder without Git. Install the CLI globally. A local npm install is not supported for the CLI.

```sh
npm i -g @dean0x/archive
```

The package includes curation. You do not need to install the separate curation library.

The archive supports file locks on macOS and Linux. On other systems that can start the archive, an operation that needs a lock stops with `IO_ERROR`.

Open a terminal in the project folder that you want to archive. Run `archive init`. [Your data](privacy.md) tells you where the store is and which settings `init` writes. Submodules, separate Git folders and bare repositories are not supported.

## Help and version

Run `archive --help` to see the commands. Run `archive <command> --help` to see the help of one command, for example `archive recall --help` or `archive recall search --help`. Run `archive --version` to see the installed version. An unknown command prints `BAD_INPUT` and a hint, and exits 1. `archive` with no command prints the usage on stderr and exits 1.

## All commands

| Command | What it does |
|---|---|
| `archive init [--curator <name>] [--curator-model <id>] [--add-entry goose]` | Sets up the archive in this project. A second run changes nothing. See [Init](#init) |
| `archive init --stand-alone` | Returns a managed project to stand-alone capture. See [Managed mode](privacy.md#managed-mode) |
| `archive doctor` | Reports the state of the install and the capture |
| `archive uninstall [--purge]` | Removes the archive hooks. `--purge` also removes the store. See [Uninstall](privacy.md#uninstall) |
| `archive recall search <term>...` | Searches the past sessions. See [Recall](recall.md) |
| `archive recall show <citation>` | Shows one event of a session. See [Recall](recall.md) |
| `archive notes [words...]` | Searches active lessons and old devflow notes. See [Read the notes](curation.md#read-the-notes) |
| `archive curation <sub>` | Runs a curation command. See [Manage the notes](curation.md#manage-the-notes) |
| `archive curation list [--waiting \| --removed] [--json]` | Shows notes and their short codes. See [Manage the notes](curation.md#manage-the-notes) |
| `archive add` | Stores one session of another agent from stdin. See [Add a session](#add-a-session) |
| `archive add --held <session id>` | Lets one held session in. See [Add a session](#add-a-session) |
| `archive forget <session id>...` | Forgets 1 to 1,000 sessions. See [Maintenance](#maintenance) |
| `archive forget --match <regex>` | Lists the stored sessions and items that match. See [Maintenance](#maintenance) |
| `archive redact --rerun` | Applies the current redaction rules again. See [Maintenance](#maintenance) |
| `archive reindex` | Builds a new search index. See [Maintenance](#maintenance) |
| `archive mcp [--agent <name>]` | Starts the MCP server. Your agent runs this command. See [MCP server](recall.md#mcp-server) |

A command that succeeds exits 0. A command that fails prints an error code and a fixed message, and exits 1.

If a reader closes the pipe early, as in `archive recall search --help | head`, the command ends with no error text.

## Init

`--curator`, `--curator-model` and `--add-entry` can come in any order, each at most one time. `--add-entry goose` adds our entry to Goose also if Goose can then lose a part of its settings: see [Our entry in Goose](opencode-goose.md#our-entry-in-goose). `--stand-alone` comes alone. See [What curation needs](curation.md#what-curation-needs).

`init` also lets other agents join a stand-alone project: Codex, OpenCode, Goose, Pi, Kimi Code, Qwen Code, Gemini CLI, Crush, Cline and Aider. If one of them is on this machine, `init` covers all its sessions, puts the project on the list of this machine and adds the entry of this tool to its settings. Cline and Aider get no entry. Aider alone does not put the project on the list. It also adds again an entry that you took out, and it never changes an entry that is not ours. It names the agents that it found and the company that writes the lessons. A step that fails does not fail `init`: a line names it, and the next `init` does it. If none of them is on this machine, `init` writes nothing outside the project for them. See [Leave out an agent](privacy.md#leave-out-an-agent).

`init` does not read the sessions itself. A background worker reads them when a Claude Code hook or our hook or server in another agent starts it. Cline and Aider do not start the worker. To search their sessions, run `archive recall search` in the project folder.

If the old version is still in another folder, `init` leaves its Claude Code MCP entry and says: `An MCP entry with the name of this tool exists and is not ours.` Run `archive uninstall` with the old version first. Then run `archive init` with the new version.

## Add a session

A program that the archive does not read can send one of its sessions with `archive add`. stdin is UTF-8, with one JSON object for each line. Line 1 is the session: `archive` (the number 1), `agent`, `session` and `folder`, which is a folder of this project. Each later line has a `kind`, and can have an `id` and a `time` (UTC, ends in `Z`):

| `kind` | Fields |
|---|---|
| `prompt` | `text`, `typed` (true or false) |
| `answer` | `text` |
| `summary` | `text` |
| `tool_call` | `tool`, `call`, `input` |
| `tool_result` | `call`, `text` |

```sh
printf '%s\n' \
  '{"archive":1,"agent":"my-tool","session":"run-1","folder":"'"$PWD"'"}' \
  '{"kind":"prompt","text":"Keep the retry limit at three.","typed":true}' |
  archive add
```

Send the session from its first line, or give each line an `id`. The limits are 16 MiB and 5,000 lines for a send, 256 KiB for a line, 200 characters for a name, and 200 sessions and 64 MiB for a project in one UTC day.

The archive can hold a session back, for example one that starts like a forgotten session. `archive doctor` names it. To let it in, run `archive add --held <session id>`. If it came from `archive add`, send it again.

## Doctor

`archive doctor` reports `setup` as `ok` or the first setup error. While no program is set to write the lessons, a stand-alone project can have `setup` as `ok`, and `doctor` says which program the lessons will use.

In a stand-alone project, the field `otherAgents` says for each other agent if it is on this machine and if this version reads it. For an agent that is read, it also gives the state of each entry and the counts of the last scan. If a scan cannot list all sessions of an agent, for example because a folder cannot be read, that agent has no counts until the next good scan. The stored sessions stay, and the error log holds the code. For an agent that keeps its sessions in the project, `refused` is the number of places that the archive does not read. Lines after the report say where they are and why, at most 10 for each agent. With none of these agents on the machine, and no stored session or entry of one, it gives no entry states and no counts. For each of these agents that [`off`](privacy.md#leave-out-an-agent) names, a line says that it is off in this project. Lines after the report also name what waits for you: older sessions, held sessions, a file that cannot be read, and a project that is not on the list of this machine.

After an interrupted write of version 0.3.0 or older, two sessions can share a number in the store. `doctor` names these sessions. No text is lost, and the next stored prompt repairs it.

A capture holds the store for at most 2 seconds. If the write of a session was busy three times and the session still waits, `doctor` names it. The store or a file of its agent was busy, or the write needs more than 2 seconds. The next capture tries it again.

`doctor` reports the last curator call result in `curator`. `lastAnswer` explains why the curator refused the last answer or left out notes. It is `null` if there is nothing to report. `answerForm` is `text` for Claude Code, or `null` if its version is unknown.

`dailyUsage` reports calls and tokens for the current UTC day. If a fault makes this field `null`, `dailyUsageFault` names the file and tells you what to do. `damagedLogLines` counts the damaged lines of the curator call log. In a Git project, `doctor` also tells you if the store is still in `.archive/`.

The hook entries use absolute paths for Node and the archive CLI. If either path moves, capture stops. Run `archive doctor` in the project folder to see the problem. Run `archive init` again to replace the old hook entries.

## Maintenance

Run these commands in the project folder, or in a subfolder of it. The project must pass all four project checks.

- `archive forget <session id>...` forgets 1 to 1,000 sessions. It asks each module with a forget step to prepare, then it forgets the sessions in the archive, then it tells each module the result. If a module fails to prepare, nothing is forgotten. If a module fails after the archive forget, the command prints the code and exits 1. Run the same command again to finish. An id that has no record gets a tombstone too, so a later capture of it writes nothing. The command also removes each complete lesson that cites the session. A skill file that you made with `promote` stays. A name can also be the id that another agent gave to its session. If that id fits more than one session, the command names them and forgets nothing. The command records keyed digests of the first messages, so that a later copy is not stored. If the `.agent.json` file of such a session could not be read and no digest could be made, the command still forgets it, prints `a later copy is not recognized: <session id>. Its .agent.json file could not be read.` and exits 1.
  - The command also deletes each certain copy that holds imported turns only. It names each copy that stays (a copy with its own turns, a likely copy or a possible copy) with the command that forgets it, and exits 1.
  - A Codex subagent is a session of its own. When the command deletes a session, it also deletes the subagent sessions below it, at each depth. It never deletes the parent session or another subagent of the same parent. It prints `subagent session in this forget: <session id>` for each one, also if a later step fails.
  - The command goes at most 16 levels down, and subagent sessions do not bring one run above 1,000 sessions. It names each highest subagent session that stays: `subagent session, not deleted: <session id> (sessions below it: <count>). To forget it: archive forget <session id>`, and exits 1.
  - If you delete a subagent and its parent stays, the command prints `the parent session can still hold text of the subagent, for example its result: <session id>. To forget it: archive forget <session id>` and exits 1.
  - A session of another agent with no readable `.agent.json` file has no known parent. If you forget a session of another agent and such sessions stay, the command prints their count and at most 10 ids, and exits 1. It is not known if they are subagents of the deleted sessions.
  - A subagent session that the archive reads after you forgot its parent is not stored.
  - If the stored sessions of other agents change before the delete, the command makes its list of sessions again, at most 3 times. It prints the names of the last list. After the third list it prints `CONCURRENT_CHANGE` and the archive deletes nothing. Run the command again.
- `archive forget --match <regex>` lists the sessions and the module items whose stored text still matches. It prints session ids and item ids, never the matched text. A long prompt of another agent can be stored in pieces. The command tests each piece, and also the joined pieces, so a match over a border is found. `^` and `$` then hold at the ends of each piece too. The regex has at most 1,024 characters and runs in a thread with a time limit of 30 seconds for each scan. If a scan does not finish, the command prints `not clean` on stderr and exits 1. It prints `clean` only if nothing matches and every scan finished.
- Both `forget` commands remind you that the files of the agent keep the text until the agent deletes it. Snapshots and backups are out of scope.
- `archive redact --rerun` applies the current redaction rules again to every stored string. It uses source transcripts when available. In managed mode it reads a transcript only with current consent. If consent ends, it uses only stored text for the rest of the run. Stored text can miss a secret cut at the text limit. For a session of another agent, it uses only the stored text. If it cannot judge a tool call whose stored text is cut, it prints `session <id>: cut tool calls that could not be judged: <n>. Their results stay.` Such a result can hold a secret. To remove it, run `archive forget <session id>`. In managed mode the command reports which text it can use. If a session has a tool call to drop and its `.src.json` file cannot be read, the command keeps the events of that session, names it and finishes the other sessions. It then exits 1. Repair the file and run the command again. A second run with no such session changes nothing.
- `archive reindex` builds a new search index from the record. The cursor and every session stay.
- A maintenance command that finds another one at work stops with `LOCK_BUSY`. Run it again later.

## Upgrade notes

### From 0.4.x to 0.5.0

- This version also reads OpenCode, Goose, Cline, Crush and Aider. To leave one of them out, change `agents.json` before you update. See [Leave out an agent](privacy.md#leave-out-an-agent).
- The install of the package changes nothing. The five agents join at the next Claude Code hook in the project or when you run `archive init`. A command that starts the capture worker, such as `archive add --held`, can also add them. Our server or start hook in another agent does not add them.
- On the first update without `archive init`, the archive takes only sessions that start after these five agents join. Run `archive init` to add older sessions in the background too.
- With OpenCode or Crush on your machine, the change also writes to the settings of that agent. In a project that used the archive with other agents before, a start of our server in one of them can write these entries too. Goose gets its entry only from `archive init`.
- The notes and their store do not change.

### Go back to 0.4.0

1. Run `archive uninstall` with the installed 0.5.x version in each project that uses the archive.
2. Run `npm i -g @dean0x/archive@0.4.0`.
3. Run `archive init` in each project.

Your stored sessions and notes stay. Version 0.4.0 finds the stored sessions of OpenCode, Goose, Cline, Crush and Aider, but it stores no new session of them. Its curator can still send their stored text to Anthropic. To prevent this for an agent, keep its name in the field `off` of `agents.json`: version 0.4.0 reads that field.

If you skip step 1, our entries stay in OpenCode, Crush and Goose. Their server then starts and offers no search, and `archive uninstall` of 0.4.0 does not remove the entries.

Your 0.5.0 choices stay in `agents.json`. If you ran `archive init` with 0.5.0 before, a second update to 0.5.0 can also add sessions from the time on 0.4.0.

### From 0.3.x to 0.4.0

- Update DevFlow and the `archive` command together on each machine that uses both.
- `archive curation status`, `list`, `show`, and `archive doctor` read both store formats. They do not upgrade the store.
- Session start and `archive notes` read notes from the index and do not upgrade the store.
- The first run that can write the notes store changes it to format 2. On this store, version 0.3.1 says: `UNTRUSTED_FILE: A project file or folder did not pass its checks.` The store has the new format. This message does not mean a file is damaged. Use version 0.4.0 or later. There is no way back to 0.3 with that store.
- If a write needs an upgrade or a recovery in a DevFlow-managed project, a stand-alone command gives `UPGRADE_MANAGED`. Use `devflow archive …` for that write.
- To end managed mode, use `archive init --stand-alone`. This command can upgrade the store only after it saves the stand-alone mode.
- If a lock or a running curator blocks the update, the worker or a later curation command can try again. Read commands can still show the old notes while the update waits.

### From 0.2.x to 0.3.0

- A store of 0.2.x needs no change, and no session is stored a second time.
- The install of the package changes nothing. The change starts at the next hook of Claude Code in the project, or when you run `archive init`. The hook can be in a session that is open now, for example at the end of an answer.
- To leave an agent out, change `agents.json` before you update. See [Leave out an agent](privacy.md#leave-out-an-agent).
- With Codex, Pi, Kimi Code, Qwen Code or Gemini CLI on your machine, the change also writes outside the project. See [Other agents](privacy.md#other-agents).
- Without `archive init`, the archive takes only the sessions of these agents that start after that moment. A session that started before it waits for `archive init`, with its new text too. A fork or an import of an older session also waits. `archive doctor` and `archive curation status` count them.
- After `archive init`, the older sessions come in the background. Of each agent, only the ten newest give notes.
- Text that only the new rules drop stays stored until you run `archive redact --rerun` with 0.3.0.
- A session that an older version forgot stays forgotten. But the older version kept no digest of its messages, so a new session with the same first messages is stored.
- Use one version on a project. An older version applies its own rules to the shared store.
- A managed project does not change.

### Go back to 0.2.5

1. Run `archive uninstall` of 0.3.0 in each project that uses the archive.
2. Run `npm i -g @dean0x/archive@0.2.5`.
3. Run `archive init` in each project.

Your stored sessions stay, also those of the other agents. If you skip step 1, our entry stays in the other agents, and its server does not start with 0.2.5.

Version 0.2.5 does not read the field `off` in `agents.json`, and it does not know which agent a stored session is from. So its curator can send stored messages, answers and summaries of the other agents to Anthropic, also of an agent that was off. To prevent this, do these two things in each project before step 1:

- Find the sessions of the other agents. Each one has a file `<session id>.agent.json` below `archive/sessions/` in [the store](privacy.md#leave-out-an-agent). The file names the agent.
- Run `archive forget <session id>` for each session that must not go to Anthropic. This also removes each lesson that cites the session.

### From older versions

- Curation library 0.1.0 cannot find new Git stores under `.git/archive-store/`. See the [tested archive versions](api.md#curation-api) for curation 0.2.0.
- Versions 0.1.x put the store of a Git project in `.archive/` in the project folder. A Git project uses a store in `.archive/` only if the store matches its Git anchor and no common store exists. If the project uses the common store, `init` and `doctor` report a valid older store in `.archive/`. Its sessions stay on disk.
- `uninstall` restores Claude Code memory settings only if an earlier install saved them.
