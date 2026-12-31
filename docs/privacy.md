# Your data, model calls and uninstall

## What leaves your machine

The archive keeps its store on this machine. Capture and recall do not send sessions over a network. The curator can send selected redacted excerpts to the model through Claude Code.

In a Git project, `init` turns the curator on. One call sends at most 40,000 characters:

- Your messages, the answers of Claude and the summaries of the main session. The curator sends no tool calls, no tool results and no text of subagents. Each excerpt also has its time and the name of the agent program. A call can also hold messages and answers of other agents: Codex, Pi, Kimi Code, Qwen Code, Gemini CLI and those that are stored with `archive add`. To stop this for one agent, see [Leave out an agent](curation.md#leave-out-an-agent).
- The type, title and one-line text of notes that exist.

The call runs with no tools, no hooks and no MCP servers, and Claude Code stores no session for it. [Lessons and curation](curation.md) gives the number of calls and their cost.

## Secrets

- The archive replaces a secret with `[REDACTED:<rule>]` before it writes any file. It replaces the result of a read of a secret file, such as `.env`, with `[DROPPED:secret-file]`, also when a tool of a connected server or a background command reads the file. It also drops the output of a background command that it does not know.
- Redaction cannot find every secret. Do not use it as your only control.
- The rules come from [Gitleaks](https://github.com/gitleaks/gitleaks) v8.30.1. After an update of the rules, `archive redact --rerun` applies them to the stored text. See [Maintenance](commands.md#maintenance).

## What the archive keeps and does not keep

- The archive does not keep thinking blocks, images, system prompts or tool definitions.
- The text of each event has a limit. See [What the archive stores of each event](recall.md#what-the-archive-stores-of-each-event).
- The archive keeps every session until you remove it. To expire sessions older than a number of days, set `retention_days` in `archive/config.json` inside the store. The capture worker checks once a day. A value of 0 or no value keeps every session.
- Claude Code keeps the original transcript until Claude Code deletes it. Backups and file snapshots can also keep a copy.
- To remove one session, use `archive forget <session id>`. See [Maintenance](commands.md#maintenance).

Claude Code's own memory stays as you set it. To turn off Claude Code's auto memory, set `"autoMemoryEnabled": false` in your Claude Code settings.

## Where the store is

`init` puts a new store in `archive-store/` in the Git common folder. All linked worktrees share this store. Delete the clone and you delete its store. A second clone has its own store. A folder without Git uses `.archive/` in the project folder.

Git does not list, add or clean data in the common store. `git clean -fdx` can remove a legacy `.archive/` store. [Upgrade notes](commands.md#upgrade-notes) tells you when a Git project uses such a store.

## Which settings `init` writes

`init` writes its hooks to `.claude/settings.local.json` in the main checkout. Linked worktrees use those hooks. If Git does not ignore the file, `init` adds a rule to `info/exclude` in the Git common folder. If Git still does not ignore the file, `init` stops before it writes the store or settings.

`init` also registers the [MCP server](recall.md#mcp-server) in Claude Code. If the project uses devflow 3, `init` can turn off its curation: see [Devflow](curation.md#devflow).

## Other agents

In a stand-alone project, the archive also reads the sessions of this project that Codex, Pi, Kimi Code, Qwen Code and Gemini CLI keep on this machine. For each of these agents that is on the machine, `init` and the background worker also write outside the project:

- A list of projects and of our entries in `~/.archive-machine/`.
- An entry in the settings of the agent. For Codex, the archive runs `codex mcp add`. For the others it adds to `~/.pi/agent/mcp.json`, `~/.kimi-code/mcp.json`, `~/.qwen/settings.json` or `~/.gemini/settings.json`. Qwen Code and Gemini CLI also get a start hook. Before the archive changes a file that is there, it keeps a copy with the end `.archive-backup`.

An agent can have its folder at another place, which its own variable names. To keep an agent out, see [Leave out an agent](curation.md#leave-out-an-agent).

## Capture

The archive uses Claude Code hooks to capture sessions. In stand-alone mode, the first session start after `init` also starts capture of earlier sessions. One start loads up to 20 rounds of 25 files or 256 MB. Later starts load the rest.

The start of a session waits in the queue until Claude Code writes the folder of the session, for one day at most. If Git does not answer, a queued capture waits up to 30 days.

The hooks work only for Claude Code. If another program runs the hooks in the settings of Claude Code, they do nothing. If an event does not name its session file, the archive counts it and stores nothing. `archive doctor` gives the count.

These cases can lose text:

- A hook has 100 ms to queue its work. If the write of the queue entry takes longer, or the power fails directly after it, the entry can be lost. The next hook of that session then captures the text.
- A power cut before the background worker syncs the queue can lose the last queue item or session mark.

## Managed mode

Another tool, such as Devflow, can manage the archive and hold your consent. A managed store records `managed: true` in `project.json`.

- The archive stores a managed session only after a start with the current consent. An entry from before the yes stops capture. The archive keeps any earlier batches.
- If the archive missed the start or a crash left an incomplete start record, it does not store that session. Forks do not qualify for managed capture.
- If no later hook of a session comes after a lost queue entry and the archive holds no part of the session, managed mode does not store it.
- If Git gives no answer within three seconds at a managed start, the archive writes no mark or log and stores no session.
- A summary without a time is not stored.
- In a folder without Git, managed `init` reports `NO_ANCHOR` and changes no files.
- The curator can learn from sessions that the archive already holds.

To return to stand-alone capture, run `archive init --stand-alone` in a terminal without the managed environment. From then on the archive stores all sessions of this project, also earlier ones that Claude Code still keeps, and also those from a time when storage was off.

## Uninstall

- `archive uninstall` removes the archive hooks and keeps the store. It restores Claude Code memory settings only if an earlier install saved them.
- When no other project is on the list of this machine, `uninstall` also removes our entries from other agents, if they are still as we wrote them. It names each one that it leaves.
- `archive uninstall --purge` also removes the active store and the sessions it contains. It prints the full path of the store first, and it does not ask. It reports a valid older store that stays in `.archive/`.
- If you deleted the store, `uninstall` and `uninstall --purge` can still remove the exact current hook entries and this tool's MCP entry. They cannot restore settings saved in the deleted store.
