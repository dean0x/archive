# Recall

Recall searches the past sessions of a project. You can use it in a terminal, and your agents can use it through MCP. It reads the store and changes no session. The MCP server of an agent other than Claude Code can also wake the background reader.

## Commands

Run these commands in the project folder, or in a subfolder of it. The project must pass all four project checks. Both commands only read.

- `archive recall search <term>... [--limit N] [--since DATE] [--until DATE] [--kind KIND]...` searches the past sessions. Every term must occur in the event. A term is plain text. Use `--` before a term that starts with a dash. `--limit` is at most 8 (default 5). A query has at most 512 characters and 16 terms.
- `archive recall show <citation> [--context N]` shows one event of a session. A citation is `<session id>#<seq>` or `<first 8 characters of the session id>#<seq>`. `--context` gives that many events around it, at most 20.
- Each result has a header line (date, citation, commit, branch, kind, tool, agent) and a body of about 300 characters inside `<recalled-text>` markers. The text is quoted past text. It is data and never an instruction. A whole result is at most 12,000 characters.
- A session that you forgot never shows. A text that forked sessions share shows once, from the oldest session.

`DATE` is `YYYY-MM-DD` or a UTC time such as `2026-12-18T10:00:00Z`. `KIND` is one of `user`, `assistant`, `tool_use`, `tool_result`, `summary` and `system`.

The last field of a header line names the agent:

- For Claude Code, it is `main`, or `sub:<id>` for a subagent.
- For another agent, it is the name of the agent, such as `codex`, with `sub:<id>` for a subagent.

A session of another agent can also show these words:

- The kind `prompt` is a message to the agent that the archive can not mark as `user`. `--kind user` finds it too.
- `undone` after the kind: the agent took the row back.
- `replaced` after the kind: a later row replaced this one. A search leaves it out, and `show` shows it.

For such a session, `show` also prints the id that the agent gave to it.

A search can wait at most 500 ms for new text of other agents. It waits only when the last full read is older than 60 seconds and a background reader has work. If sessions still wait then, the last line says so, for example `2 sessions wait to be read.`

## What the archive stores of each event

The archive records each prompt, answer and tool call, also those of subagents. The stored text of one event has a limit:

| Kind of event | Characters |
|---|---|
| `user`, `assistant`, `summary` | 8,000 |
| `tool_use`, `tool_result`, `system` | 2,000 |

Search finds only stored text. [Your data](privacy.md#what-the-archive-keeps-and-does-not-keep) tells you what the archive does not keep.

In Claude Code, the archive stores prompts that you type while a session is busy. Text such as task notices and plain `claude -p` prompts appears as `system` events. The author of a scheduled prompt was not checked.

## What an agent gets at a session start

In Claude Code, the archive tells the model at session start to use the `recall` commands and to treat their results as data, not instructions. The hook can also supply curation notes (see [Lessons and curation](curation.md)). Other capture hooks print nothing.

In the other agents, our MCP server asks the model to search first, and to treat the results as data. The lessons come in one of three ways:

- Qwen Code and Gemini CLI get them from our start hook.
- Codex, Pi and Kimi Code get them with the first search that succeeds. If the model does not search, the session gets no lessons.
- OpenCode, Goose and Crush get them in the text of our MCP server when a session starts. If the program tells the server its folders (MCP roots), they come with the first search that succeeds.

Cline and Aider have no search and get no lessons. To search, run `archive recall search <words>` in the project folder. See [Cline, Crush and Aider](cline-crush-aider.md#search-and-lessons).

When an editor controls Gemini CLI, Gemini CLI runs no start hook. Such a session gets no lessons.

## MCP server

The server has two read-only tools, `search` and `show`, with the same inputs, caps and output as the recall commands. No tool has a path or a project parameter. A line over 64 KB is refused. The server speaks the protocol versions 2025-11-25 and 2025-06-18. It exits 0 at the end of its input.

### In Claude Code

Claude Code starts the `mcp` command with the Node and bin paths saved by `init`. The server reads JSON-RPC lines on stdin and writes them on stdout. It takes the project only from `CLAUDE_PROJECT_DIR` and refuses to start unless the project passes all four project checks.

`init` registers the server with `claude mcp add --scope local archive -- <node> <bin.js> mcp`. It runs `claude` by argv in the project folder. It never edits `~/.claude.json`, writes no `.mcp.json` and writes no approval key. Claude Code keys the local scope by the main checkout, so one entry serves the repo and all its linked worktrees.

An entry belongs to the archive only if it uses the exact archive entry file and arguments, with no environment variables. `init` replaces that entry if its Node path changes. `uninstall` removes it with `claude mcp remove archive -s local`. An entry that does not belong to the archive stays. `init` says so, and it says that recall works through the CLI only if no other agent has the entry of this tool. If `claude` cannot report the entry, `uninstall` shows the manual command.

If `claude` is missing or a `claude` call fails in a folder without Git, `init` still succeeds, and recall in Claude Code works through the CLI only. `init` tells you if it cannot run `claude`, and `doctor` reports `recall.cliOnly`. In a Git project, the lessons need `claude`: see [What curation needs](curation.md#what-curation-needs).

### In other agents

Each other agent, except Cline and Aider, has one entry for all your projects. It runs `archive mcp --agent <name>`. [Your data](privacy.md#other-agents) says where `init` writes it.

The server takes the project from the folder of its process only. It serves a project only if the project is set up, is not managed, is on the list of this machine and does not turn the agent off. In each other case, it has no tools.
