# Your data, model calls and uninstall

## What leaves your machine

The archive keeps its store on this machine. Capture and recall do not send sessions over a network. The curator can send selected redacted excerpts to the model through Claude Code.

An agent with our search tool can search the whole history of the project, also the sessions of other agents. Cline and Aider do not get this tool or start the archive. Their sessions come in when Claude Code or another agent starts the archive in the project. To search their sessions yourself, run `archive recall search` in the project folder. What a search returns to an agent and the lessons it gets go to its model and the company of that model.

In a Git project, `init` turns the curator on. One call sends at most 40,000 characters:

- For a new extract: your messages, summaries and the last available answer of each turn in the main session. The second look and review can read the cited evidence. The curator sends no tool calls, tool results or events of subagents.
- Information about notes that exist, such as their kind, title and one-line text.

Claude Code makes each call, so Anthropic gets the excerpts, also those of the other agents. The curator sends excerpts to no other company. To stop this for one agent in a project, see [Leave out an agent](#leave-out-an-agent).

The call runs with no tools, no hooks and no MCP servers, and Claude Code stores no session for it. [Lessons and curation](curation.md) gives the number of calls and their cost.

## Secrets

- The archive replaces a secret with `[REDACTED:<rule>]` before it writes the text of a session to a file. It replaces the result of a read of a secret file, such as `.env`, with `[DROPPED:secret-file]`, also when a tool of a connected server or a background command reads the file. It also drops the output of a background command that it does not know.
- This rule does not find a file that the call does not name. For example, `git diff` with no file name can show lines of such a file, and Gemini CLI can read a whole folder in one call. Keep such files out of Git and out of folders that an agent reads whole. To remove a session that holds such text, use `archive forget <session id>`.
- The session files of Aider, Crush and Cline hold text that the archive leaves out. So, in a session of any agent, the archive drops the result of a call that names one of them, and keeps the call. Such a name is an Aider history file (`.aider.chat.history.md`, `.aider.input.history`, `.aider.llm.history`), a glob that starts with `.aider`, a `.crush` folder, `crush.db`, `share/crush`, the folder `.cline` or `.cline/data` with the sessions in it, or a variable that names such a file or folder.
- Limits of that rule: it reads only names. A command that names such a file to leave it out of a search also loses its result. The result stays for a search of a whole folder that does not name the file, and for a command that prints sessions, such as `crush sessions` or `cline history`, in another agent. The rule does not cover the session files of other agents. A result that is already stored stays until the next update of the rules, when `archive redact --rerun` drops it. A stored command of Claude Code that was cut is judged only by the part that is left.
- Redaction cannot find every secret. Do not use it as your only control.
- The rules come from [Gitleaks](https://github.com/gitleaks/gitleaks) v8.30.1. After an update of the rules, `archive redact --rerun` applies them to the stored text. See [Maintenance](commands.md#maintenance).

## What the archive keeps and does not keep

- The archive does not keep thinking or reasoning, images, system prompts or tool definitions.
- Of the other agents, it also replaces a long block of encoded data with a marker.
- Of the other agents, it drops a tool result with no known call. It also drops the output that a tool brings back from an earlier command, if it can not tie the output to that command.
- Of Codex, it does not store the output of a script that can bring back earlier output. Of Kimi Code, it does not store the output of a `!` command that moved to the background.
- If a stored session of Goose or OpenCode 1.x moves to another project, the archive goes on to store it in the first project, also the text from the other project. `archive forget <session id>` removes it.
- A Codex message can hold the text that you selected in an editor. If that text is of a secret file, or of a file that the message does not name, the archive drops it, with the list of open tabs. Your own words stay.
- The text of each event has a limit. See [What the archive stores of each event](recall.md#what-the-archive-stores-of-each-event).
- The archive keeps every session until you remove it. To expire sessions older than a number of days, set `retention_days` in `archive/config.json` inside the store. The capture worker checks once a day. A value of 0 or no value keeps every session.
- Each agent keeps its own session files until the agent deletes them. Backups and file snapshots can also keep a copy.

To remove one session, use `archive forget <session id>`. See [Maintenance](commands.md#maintenance). After a forget, the store keeps the id of the session and keyed digests of its first messages, so that the session and a later copy are not stored. The files of the agent stay, and so do the skills that you made with `promote`.

Claude Code's own memory stays as you set it. To turn off Claude Code's auto memory, set `"autoMemoryEnabled": false` in your Claude Code settings.

## Where the store is

`init` puts a new store in `archive-store/` in the Git common folder. Linked worktrees that the project lists share this store. If you moved a worktree by hand, run `git worktree repair <new path>` in the main checkout. If you give the path of a copy of a worktree, only the copy opens the archive after that. Delete the clone and you delete its store. A second clone has its own store. A folder without Git uses `.archive/` in the project folder.

Git does not list, add or clean data in the common store. `git clean -fdx` can remove a legacy `.archive/` store. [Upgrade notes](commands.md#upgrade-notes) tells you when a Git project uses such a store.

## Which settings `init` writes

`init` writes its hooks to `.claude/settings.local.json` in the main checkout. Linked worktrees use those hooks. If Git does not ignore the file, `init` adds a rule to `info/exclude` in the Git common folder. If Git still does not ignore the file, `init` stops before it writes the store or settings.

`init` also registers the [MCP server](recall.md#mcp-server) in Claude Code. If the project uses devflow 3, `init` can turn off its curation: see [Devflow](curation.md#devflow).

## Other agents

In a project that is not [managed](#managed-mode), the archive reads the sessions of this project from these places:

| Agent | Session files | Variable that moves them |
|---|---|---|
| Codex | `~/.codex/sessions`, `~/.codex/archived_sessions` | `CODEX_HOME` |
| Pi | `~/.pi/agent/sessions` | `PI_CODING_AGENT_SESSION_DIR`, `PI_CODING_AGENT_DIR` |
| Kimi Code | `~/.kimi-code/sessions` | `KIMI_CODE_HOME` |
| Qwen Code | `~/.qwen/projects/*/chats` | `QWEN_RUNTIME_DIR`, `QWEN_HOME` |
| Gemini CLI | `~/.gemini/tmp/*/chats` | `GEMINI_CLI_HOME` |
| OpenCode | The database `~/.local/share/opencode/opencode.db` | `OPENCODE_DB`, `XDG_DATA_HOME` |
| Goose | The database `~/.local/share/goose/sessions/sessions.db` | `GOOSE_PATH_ROOT`, `XDG_DATA_HOME` |
| Cline | `~/.cline/data/sessions` | `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR`, `CLINE_DIR` |
| Crush | The database `crush.db` of the project, which `~/.local/share/crush/projects.json` names | `CRUSH_GLOBAL_DATA`, `XDG_DATA_HOME` |
| Aider | `.aider.chat.history.md` in the project | none |

Each of the last five has limits of its own: see [OpenCode and Goose](opencode-goose.md) and [Cline, Crush and Aider](cline-crush-aider.md).

To find the sessions of this project, it reads the start of each session file, or the list of sessions in a database. Of a session of another project, it keeps only a keyed digest. A program that sends its sessions with [`archive add`](commands.md#add-a-session) needs no place here.

Cline and Aider get no entry of ours. For each other one of these agents that is on the machine, `init` and the background worker also write outside the project:

- A list of projects and of our entries in `~/.archive-machine/`.
- An entry for our MCP server in the user settings of the agent. For Codex, the archive runs `codex mcp add`. For Goose, it makes a file of its own, `~/.agents/plugins/archive/.mcp.json`. For the others, it adds to `~/.pi/agent/mcp.json`, `~/.kimi-code/mcp.json`, `~/.qwen/settings.json`, `~/.gemini/settings.json`, `~/.config/opencode/opencode.json` (or `opencode.jsonc`) or `~/.config/crush/crush.json`. Qwen Code and Gemini CLI also get a start hook.
- When Goose finds our file for the first time, Goose itself writes its `config.yaml` new. The archive makes the file only if that loses nothing. See [Our entry in Goose](opencode-goose.md#our-entry-in-goose).
- Before the archive adds to one of these JSON files, it keeps a copy of the whole file with the end `.archive-backup`. The copy holds all that the file holds. For Codex, the `codex` program changes `config.toml`, and the archive keeps no copy of that file.

`CODEX_HOME`, `PI_CODING_AGENT_DIR`, `KIMI_CODE_HOME`, `QWEN_HOME` and `GEMINI_CLI_HOME` also move the settings file that gets the entry, and its copy. The pages of OpenCode, Goose and Crush name the variables of those three. A JSON settings file with comments, or with other text that is not JSON, gets no entry and stays as it is. Only the settings file of OpenCode can have comments. `archive doctor` prints the lines that you can add.

An agent that you install later is added later, except Goose: run `archive init` again for it. With none of these agents on the machine, the archive writes nothing outside the project for them.

## Leave out an agent

The field `off` in the file `archive/agents.json` in the store names the agents to leave out. The file counts for one project only, so do this in each project that uses the archive. The entry in the settings of an agent is for the whole computer, and another project can still add it.

The store is in one of these folders:

- `.git/archive-store/` in a Git project.
- `.archive/` in a folder without Git.
- `.archive/` in a Git project that still uses an older store there. `archive doctor` says `This store is in the project folder`.

In a project that has a store, add the name to `off` and keep the rest of the file. If the file is not there, make it with this content and file mode 600:

```json
{"v":1,"agents":{},"off":["gemini-cli"]}
```

After an update, the change starts at the next hook of Claude Code, also in a session that is open now. So make this change before you update.

In a new project, the file counts only when the store is there:

1. Close the sessions of your agents in the project.
2. Run `archive init`. It reads no session itself.
3. Add the name to `off`.
4. Start your agents again.

The entry that `init` added to the settings of the agent stays until `uninstall`, and it gives the agent nothing. Do not make a store folder by hand: `init` then stops, and an older store in `.archive/` can go out of use.

The names are `codex`, `opencode`, `goose`, `pi`, `kimi-code`, `qwen-code`, `gemini-cli`, `crush`, `cline` and `aider`. For a program that sends with `archive add`, use the name that you gave there. `archive doctor` prints a line for each of these ten agents that is off, such as `Gemini CLI is off in this project`.

Off means off. The archive stores no new session of this agent, makes no entry in its settings and gives it nothing, also no search. An entry that is there stays until `uninstall`, and it gives the agent nothing. The curator sends no text of the stored sessions of this agent. While an agent is on the list, the curator can pass its sessions for good. Stored sessions and notes that exist stay.

If you remove a name from `off`, the archive can also store the sessions from the time when the agent was off.

If the file is damaged, or its mode is not 600, the archive stores no session of another agent and gives these agents nothing, also no search. Their stored sessions give no notes, and `archive add` stores nothing. `archive doctor` says that it can not read the file. If you delete the file, the next one has an empty `off` list, and only new sessions join until you run `archive init`.

## Capture

The archive uses Claude Code hooks to capture Claude Code sessions. In stand-alone mode, the first session start after `init` also starts capture of earlier sessions. One start loads up to 20 rounds of 25 files or 256 MB. Later starts load the rest.

For the other agents, a background worker reads their session files. The hooks of Claude Code start it, and so do our MCP server and our start hook in those agents. Cline and Aider have neither, so their new text waits for the next start from another agent.

The start of a session waits in the queue until Claude Code writes the folder of the session, for one day at most. If Git does not answer, a queued capture waits up to 30 days.

The capture hooks work only for Claude Code. If another program runs the hooks in the settings of Claude Code, they do nothing. If an event does not name its session file, the archive counts it and stores nothing. `archive doctor` gives the count.

These cases can lose text:

- A hook has 100 ms to queue its work. If the write of the queue entry takes longer, or the power fails directly after it, the entry can be lost. The next hook of that session then captures the text.
- A power cut before the background worker syncs the queue can lose the last queue item or session mark.
- An agent deletes a session file before the archive reads it.
- A row has a form that this version does not know. `archive curation status` counts these rows. A later version can add them.
- A session of another agent has more than 1,000,000 events. It gets no new rows.
- A compressed Codex session file has more than 256 MB of text. The archive does not read it.
- You move the files of an agent with its variable, and only some of your programs have the variable. A worker then looks in the default place. Set the variable for all programs.
- The folder of a session is gone, and its project is not known. If the folder comes back, the archive sees it after at most one day.

A short run of `pi -p` can end before the archive reads it. A later run in the project stores it.

## Managed mode

Another tool, such as Devflow, can manage the archive and hold your consent. A managed store records `managed: true` in `project.json`.

- A managed project takes no session of another agent, and it gives its history to none.
- The archive stores a managed session only after a start with the current consent. An entry from before the yes stops capture. The archive keeps any earlier batches.
- If the archive missed the start or a crash left an incomplete start record, it does not store that session. Forks do not qualify for managed capture.
- If no later hook of a session comes after a lost queue entry and the archive holds no part of the session, managed mode does not store it.
- If Git gives no answer within three seconds at a managed start, the archive writes no mark or log and stores no session.
- A summary without a time is not stored.
- In a folder without Git, managed `init` reports `NO_ANCHOR` and changes no files.
- The curator can learn from sessions that the archive already holds.

To return to stand-alone capture, run `archive init --stand-alone` in a terminal without the managed environment. From then on the archive stores all sessions of this project, also earlier ones that your agents still keep, and also those from a time when storage was off.

## Uninstall

- `archive uninstall` removes the archive hooks and keeps the store. It restores Claude Code memory settings only if an earlier install saved them.
- After `uninstall` returns, the archive stores no more sessions of the other agents in the project. If a write does not end in 2 seconds, it gives `LOCK_BUSY`. Then run it again. `archive add` still stores what you send.
- When no other project is on the list of this machine, `uninstall` also removes our entries from other agents, if they are still as we wrote them, and the `.archive-backup` copies. It names each entry that it leaves.
- An empty `mcpServers` or `hooks.SessionStart` can stay in the settings of an agent. The folder `~/.archive-machine/` stays.
- `archive uninstall --purge` also removes the active store and the sessions it contains. It prints the full path of the store first, and it does not ask. It reports a valid older store that stays in `.archive/`.
- If you deleted the store, `uninstall` and `uninstall --purge` can still remove the exact current hook entries and this tool's MCP entry. They cannot restore settings saved in the deleted store.

To install an older version, see [Upgrade notes](commands.md#upgrade-notes) first.
