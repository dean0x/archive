# Cline, Crush and Aider

The archive reads the sessions of Cline, Crush and Aider. Only Crush gets our search. This page tells you where that has limits.

What [Your data](privacy.md#other-agents) says about the other agents also holds for these three. This page has only the differences.

## What we tested

We tested with the real programs on macOS: the Cline CLI 3.0.77, Crush 1.2.1 and Aider 0.86.2. The sessions were invented, a model server on the same computer gave the answers, and no run was signed in.

We did not test:

- The VS Code extension and the desktop app of Cline.
- The architect mode and the browser mode of Aider, and two Aider programs at a time.
- Crush with a second server that has the name `archive`, and an undo of a compaction in Crush.

## Where the sessions are

| Agent | Sessions | Variables that move them |
|---|---|---|
| Cline | `~/.cline/data/sessions` | `CLINE_SESSION_DATA_DIR`, `CLINE_DATA_DIR`, `CLINE_DIR` |
| Crush | One database `crush.db` for each project. The list `~/.local/share/crush/projects.json` names its folder. | `CRUSH_GLOBAL_DATA`, `XDG_DATA_HOME` |
| Aider | `.aider.chat.history.md` in the top folder of the project or of a worktree | none |

The archive opens all of these for reading only.

### Crush and Aider: files in your project

The files of Crush and Aider are usually in your project. The archive reads such a file only if all of this is true:

- The project uses Git, and Git says that the file is not tracked. In a project without Git, the archive reads no session of Crush or Aider.
- The file is no link.
- The file belongs to this project only. If a setting puts the sessions of all projects into one Crush database, the archive reads none of them, because Crush does not name the project of a session.
- For Crush, the archive can use the list `projects.json`, and the list names the database for this project. If the list does not name it, for example after you move the project or after a last use before Crush 0.25.0, start Crush one time in the project.
- For Crush, the archive saw no other project use the database before. If it did, and a later scan sees that only this project uses the database, the archive keeps the time of that scan. From then on, it reads only the sessions that start after that time. The older sessions stay out, also those of this project. `archive doctor` gives the time. If another project uses the database again, the archive reads nothing from it until a scan again sees only this project. A database in another folder of the project is read. Older archive versions leave the marks for shared databases in place. If the file with these marks is damaged, the archive reads no Crush database of the project. If another project uses a database only between two scans, no scan sees it. The same is true if the other project is only in another list, for example because it ran with another `CRUSH_GLOBAL_DATA`.

`archive doctor` names the files that it does not read for one of these reasons, at most 10 lines for each agent. In a project without Git, it gives one line for each of the two programs that it finds.

The reads have these effects:

- If Crush ends during a read, its files `crush.db-wal` and `crush.db-shm` can stay next to the database. The last changes can then be only in `crush.db-wal`. So copy that file together with `crush.db`.
- When Crush makes its `-wal` file empty, for example after it deletes a session, it waits for a read of the archive to end. That was about 0.1 seconds in a test with 100,000 messages.
- Each scan reads the whole Aider history, also if nothing changed. That was about 1 second for 52 MiB.
- If you copy a project folder, you also copy its Crush and Aider files. The archive can then store the old sessions in the copy too.

## Search and lessons

| Agent | Search inside the agent | Its sessions count as |
|---|---|---|
| Cline | no | [class 2](curation.md#sessions-of-other-agents) |
| Crush | yes | class 3: candidates only |
| Aider | no | class 3: candidates only |

- **Cline gets no entry.** It starts one MCP server for all your projects, so a session could get the text of another project. To search, run `archive recall search <words>` in the project folder.
- **Aider has no MCP server and no hook.** To search, run the same command.
- **Text of Cline and Aider comes later.** Neither program wakes the archive. Their new text comes in when a hook of Claude Code, or our hook or MCP server in another agent, starts the background worker. `archive recall search` does not start it.
- The other agents find the sessions of all three.

## Our entry in Crush

The archive adds `mcp.archive` to `crush.json` in `~/.config/crush`. `CRUSH_GLOBAL_CONFIG` or `XDG_CONFIG_HOME` moves the folder.

- The archive never writes `crushrc`, because it is a script. If `crushrc` already adds a server with the name `archive`, or if the archive can not read it, the archive adds no entry.
- If the path of Node or of the archive has a `\`, a `$` or a backtick, Crush changes it. So there is no entry then, also not on Windows.
- Crush asks you before each search, but not in `crush run` or with `-y` or `-yy`. To stop the question, you can add `mcp__archive__search` and `mcp__archive__show` to `permissions.allowed_tools` yourself. The archive never does this.
- The archive looks for a server with the name `archive` only in `crush.json` and `crushrc` of this folder. Crush also reads other files, such as a `crush.json` in the project. If one of them has a server with that name, Crush can mix its values with our entry. Give your server another name.
- Before the archive changes a file that is there, it keeps a copy with the end `.archive-backup`.
- After `uninstall`, an empty `mcp` object can stay.
- A change puts a new file in the place of the old one. Its mode stays. Its group and its extended attributes, for example Finder tags, can be lost.

## What the archive does not read

**Cline**
- Tasks from the old `tasks` folder, and the part of a continued session that is only there.
- A session document of more than 64 MiB.
- Sessions in a place that you gave with `--config`, `--data-dir` or `CLINE_SANDBOX`.
- The system prompt, the reasoning and the content of files that you attach in the CLI. What the VS Code extension puts into a prompt after your words (a file or a web page) is a note, not your prompt. The text of a listed file is cut.

**Crush**
- If Crush starts a capture worker, that worker makes one more full scan about a minute after its first full scan. If a worker already runs, the Crush start does not add an extra scan.
- All agents and sessions share one extra scan per worker and its successors. This scan also retries busy databases and sessions. If they are still busy, the archive can read them at a later worker start.
- A hook in Claude Code can start the worker. In other agents, the archive hook or server can start it. Cline and Aider do not start the worker.
- The last answer, if it never ended, and what comes after it. It is stored when it ends, or when a later answer or a message with text comes. A `!` command alone is not enough.
- A message of more than 8 MiB.
- Sessions, while `projects.json` has more than 100 start folders with a database in this project, or while the checks take too long. `archive doctor` then says that Git or the disk gave no answer.

**Aider**
- A history file in another place or with another name, such as one from `--chat-history-file`, `.env` or `.aider.conf.yml`. The archive does not read these settings.
- A history file of more than 64 MiB.
- The command line of Aider and its notices, except the name of an edited file and a commit with the first line of its message.
- The output of commands such as `/run`, `/git`, `/map` and `/settings`.
- The reasoning of a model. An answer also loses its text up to a line that holds only an end tag such as `</think>`.
- An answer after `/paste`, after `/editor`, or after output of more than one line.
- The last answer, until Aider writes the next line.

## What can be wrong

- **Source of a prompt:** text from a program can look like a prompt from you. Examples:
  - Cline: text from an editor or a pipe, and the template of a workflow. In an interactive run, such a prompt can be strong. No message from a headless run is strong.
  - Crush: a custom command, and text from a pipe in `crush run`.
  - Aider: `AIDER_MESSAGE`, and in the browser mode also web pages and the errors of a linter or a test.
- **Cline, original gone:** if Cline deletes an original before the archive stored text of its copy, the archive stores the whole copy. Then text can be there two times, and forgotten text can come back.
- **Cline, copy first:** if the archive stores a copy before its original, the shared text is there two times.
- **Crush:** if two databases hold the same session and one of them goes away, messages can get the mark "undone". Their text stays.
- **Aider, reasoning:** if an end tag stands inside a line and a later answer has one too, the text between them can be lost.
- **Aider, output of a command:** after an output line that ends with two spaces, a later line that starts with `####` can count as your prompt.
- **Aider, after a crash:** if Aider stops in the middle of a line, the next session counts as a part of the old one.
- **Aider, two at a time:** two Aider programs in one folder write into one file. Their text can then mix.
- **Aider, times:** the history has only the start time of a session, with no time zone. Each message gets that time.
- **Aider, after an update:** west of UTC, a session from the first hours after the update can wait until you run `archive init`.
- **Aider, lost state file:** if the file `state.json` of the archive is lost, a forgotten Aider session can come back with a new id. `archive forget` with the new id removes it again.

## Secrets

The rules of [Secrets](privacy.md#secrets) hold. Two limits are special to Aider:

- If an answer quotes a file such as `.env`, the archive drops the quote only if it is in a code fence or an edit block with the file name near it. It stores a quote with no name near it. It also stores a quote in inline code, in a block with an indent of four spaces, or in a JSON answer, also with the name.
- A commit message is stored as it is, except for the values that the rules know.

In a session of any agent, the archive also drops the result of a call that names a session file of these three programs. A search of a whole folder that does not name the file keeps its result. [Secrets](privacy.md#secrets) gives the names and the other limits.
