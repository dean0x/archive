# Your data, model calls and uninstall

## What leaves your machine

The archive keeps its store on this machine. Capture and recall do not send sessions over a network. The curator can send selected redacted excerpts to the model through Claude Code.

Each agent can search the whole history of the project, also the sessions of other agents. What a search returns, and the lessons that an agent gets, go to the model that this agent uses. So the company of that model gets them.

In a Git project, `init` turns the curator on. One call sends at most 40,000 characters:

- Your messages, the answers of the agent and the summaries of the main session. The curator sends no tool calls, no tool results and no events of subagents. Each excerpt also has its time and the name of the agent.
- The type, title and one-line text of notes that exist.

Claude Code makes each call, so Anthropic gets the excerpts, also those of the other agents. The curator sends excerpts to no other company. To stop this for one agent, see [Leave out an agent](#leave-out-an-agent).

The call runs with no tools, no hooks and no MCP servers, and Claude Code stores no session for it. [Lessons and curation](curation.md) gives the number of calls and their cost.

## Secrets

- The archive replaces a secret with `[REDACTED:<rule>]` before it writes the text of a session to a file. It replaces the result of a read of a secret file, such as `.env`, with `[DROPPED:secret-file]`, also when a tool of a connected server or a background command reads the file. It also drops the output of a background command that it does not know.
- Redaction cannot find every secret. Do not use it as your only control.
- The rules come from [Gitleaks](https://github.com/gitleaks/gitleaks) v8.30.1. After an update of the rules, `archive redact --rerun` applies them to the stored text. See [Maintenance](commands.md#maintenance).

## What the archive keeps and does not keep

- The archive does not keep thinking or reasoning, images, system prompts or tool definitions.
- Of the other agents, it also replaces a long block of encoded data with a marker.
- Of the other agents, it drops a tool result with no known call. It also drops the output that a tool brings back from an earlier command, if it can not tie the output to that command.
- The text of each event has a limit. See [What the archive stores of each event](recall.md#what-the-archive-stores-of-each-event).
- The archive keeps every session until you remove it. To expire sessions older than a number of days, set `retention_days` in `archive/config.json` inside the store. The capture worker checks once a day. A value of 0 or no value keeps every session.
- Each agent keeps its own session files until the agent deletes them. Backups and file snapshots can also keep a copy.

To remove one session, use `archive forget <session id>`. See [Maintenance](commands.md#maintenance). After a forget, the store keeps the id of the session and keyed digests of its first messages, so that the session and a later copy are not stored. The files of the agent stay, and so do the skills that you made with `promote`.

Claude Code's own memory stays as you set it. To turn off Claude Code's auto memory, set `"autoMemoryEnabled": false` in your Claude Code settings.

## Where the store is

`init` puts a new store in `archive-store/` in the Git common folder. All linked worktrees share this store. Delete the clone and you delete its store. A second clone has its own store. A folder without Git uses `.archive/` in the project folder.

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

To find the sessions of this project, it reads the start of each session file. Of a session of another project, it keeps only a keyed digest. A program that sends its sessions with [`archive add`](commands.md#add-a-session) needs no place here.

For each of these agents that is on the machine, `init` and the background worker also write outside the project:

- A list of projects and of our entries in `~/.archive-machine/`.
- An entry for our MCP server in the user settings of the agent. For Codex, the archive runs `codex mcp add`. For the others, it adds to `~/.pi/agent/mcp.json`, `~/.kimi-code/mcp.json`, `~/.qwen/settings.json` or `~/.gemini/settings.json`. Qwen Code and Gemini CLI also get a start hook.
- Before it changes a settings file that is there, the archive keeps a copy of the whole file with the end `.archive-backup`. The copy holds all that the file holds.

An agent that you install later is added later. With none of these agents on the machine, the archive writes nothing outside the project for them.

## Leave out an agent

The file `archive/agents.json` in the store can name agents to leave out. In a Git project the store is `.git/archive-store/`, and in a folder without Git it is `.archive/`. `init` or the background worker can make this file. If it is there, add the name to `off` and keep the rest. If not, make it with this content and file mode 600:

```json
{"v":1,"agents":{},"off":["gemini-cli"]}
```

The names are `codex`, `pi`, `kimi-code`, `qwen-code` and `gemini-cli`. For a program that sends with `archive add`, use the name that you gave there.

Off means off. The archive stores no new session of this agent, makes no entry in its settings and gives it nothing, also no search. An entry that is there stays until `uninstall`, and it gives the agent nothing. The curator sends no text of the stored sessions of this agent. While an agent is on the list, the curator can pass its sessions for good. Stored sessions and notes that exist stay.

If the file is damaged, no session of another agent gives notes. If you delete the file, the next one has an empty `off` list, and only new sessions join until you run `archive init`.

## Capture

The archive uses Claude Code hooks to capture Claude Code sessions. In stand-alone mode, the first session start after `init` also starts capture of earlier sessions. One start loads up to 20 rounds of 25 files or 256 MB. Later starts load the rest.

For the other agents, a background worker reads their session files. The hooks of Claude Code start it, and so do our MCP server and our start hook in those agents.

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
- When no other project is on the list of this machine, `uninstall` also removes our entries from other agents, if they are still as we wrote them, and the `.archive-backup` copies. It names each entry that it leaves.
- An empty `mcpServers` or `hooks.SessionStart` can stay in the settings of an agent. The folder `~/.archive-machine/` stays.
- `archive uninstall --purge` also removes the active store and the sessions it contains. It prints the full path of the store first, and it does not ask. It reports a valid older store that stays in `.archive/`.
- If you deleted the store, `uninstall` and `uninstall --purge` can still remove the exact current hook entries and this tool's MCP entry. They cannot restore settings saved in the deleted store.

To install an older version, see [Upgrade notes](commands.md#upgrade-notes) first.
