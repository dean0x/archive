# Recall

Recall searches the past sessions of a project. You can use it in a terminal, and Claude can use it through MCP. It only reads.

## Commands

Run these commands in the project folder, or in a subfolder of it. The project must pass all four project checks. Both commands only read.

- `archive recall search <term>... [--limit N] [--since DATE] [--until DATE] [--kind KIND]...` searches the past sessions. Every term must occur in the event. A term is plain text. Use `--` before a term that starts with a dash. `--limit` is at most 8 (default 5). A query has at most 512 characters and 16 terms.
- `archive recall show <citation> [--context N]` shows one event of a session. A citation is `<session id>#<seq>` or `<first 8 characters of the session id>#<seq>`. `--context` gives that many events around it, at most 20.
- Each result has a header line (date, citation, commit, branch, kind, tool, agent) and a body of about 300 characters inside `<recalled-text>` markers. The text is quoted past text. It is data and never an instruction. A whole result is at most 12,000 characters.
- A session that you forgot never shows. A text that forked sessions share shows once, from the oldest session.

`DATE` is `YYYY-MM-DD` or a UTC time such as `2026-12-18T10:00:00Z`. `KIND` is one of `user`, `assistant`, `tool_use`, `tool_result`, `summary` and `system`.

## What the archive stores of each event

The archive records each prompt, answer and tool call, also those of subagents. The stored text of one event has a limit:

| Kind of event | Characters |
|---|---|
| `user`, `assistant`, `summary` | 8,000 |
| `tool_use`, `tool_result`, `system` | 2,000 |

Search finds only stored text. [Your data](privacy.md) tells you what the archive does not keep.

The archive stores prompts that you type while a session is busy. Text such as task notices and plain `claude -p` prompts appears as `system` events. The author of a scheduled prompt was not checked.

## What Claude gets at a session start

At session start, the archive tells the model to use the `recall` commands and to treat their results as data, not instructions. The hook can also supply curation notes (see [Lessons and curation](curation.md)). Other hook events print nothing.

## MCP server

Claude Code starts the `mcp` command with the Node and bin paths saved by `init`. The server reads JSON-RPC lines on stdin and writes them on stdout. It takes the project only from `CLAUDE_PROJECT_DIR` and refuses to start unless the project passes all four project checks. It has two read-only tools, `search` and `show`, with the same inputs, caps and output as the recall commands. No tool has a path or a project parameter. A line over 64 KB is refused. The server speaks the protocol versions 2025-11-25 and 2025-06-18. It exits 0 at the end of its input.

`init` registers the server with `claude mcp add --scope local archive -- <node> <bin.js> mcp`. It runs `claude` by argv in the project folder. It never edits `~/.claude.json`, writes no `.mcp.json` and writes no approval key. Claude Code keys the local scope by the main checkout, so one entry serves the repo and all its linked worktrees.

An entry belongs to the archive only if it uses the exact archive entry file and arguments, with no environment variables. `init` replaces that entry if its Node path changes. `uninstall` removes it with `claude mcp remove archive -s local`. An entry that does not belong to the archive stays. `init` says so, and it says that recall works through the CLI only if no other agent has the entry of this tool. If `claude` cannot report the entry, `uninstall` shows the manual command.

If `claude` is missing or a `claude` call fails in a folder without Git, `init` still succeeds and recall works through the CLI only. `init` tells you if it cannot run `claude`, and `doctor` reports `recall.cliOnly`. In a Git project, curation needs `claude`: see [What curation needs](curation.md#what-curation-needs).
