# OpenCode and Goose

The archive reads the sessions of OpenCode and Goose and adds its search to both. This page tells you where that has limits.

What [Your data](privacy.md#other-agents) says about the other agents also holds for these two. This page has only the differences.

## What we tested

We tested with the real programs on macOS: OpenCode 1.19.6, OpenCode 2.7.0 and Goose 1.64.0. The sessions were invented, a model server on the same computer gave the answers, and no run was signed in.

We did not test:

- The desktop app of Goose.
- An undo for good on the screen of OpenCode or Goose.
- A database that an older version of the program made, other than OpenCode 1.19.6.

## Where the sessions are

Both programs keep all sessions in one SQLite database. The archive opens it for reading only.

| Agent | Database | Variables that move it |
|---|---|---|
| OpenCode 1.x and 2.x | `~/.local/share/opencode/opencode.db` | `OPENCODE_DB`, `XDG_DATA_HOME` |
| Goose | `~/.local/share/goose/sessions/sessions.db` | `GOOSE_PATH_ROOT`, `XDG_DATA_HOME` |

- If a database or session is busy during a full scan, the worker can try again about a minute later. All agents and sessions share one extra scan per worker and its successors. If the extra scan cannot read the text, the archive can read it at a later worker start.
- A hook in Claude Code can start the worker. In other agents, the archive hook or server can start it.
- The archive reads only a database with a write-ahead log, the journal mode `wal`. For a database in another journal mode, `archive doctor` shows `UNTRUSTED_FILE`.
- If the program closes during a read, its files with the ends `-wal` and `-shm` can stay next to the database. The last changes can then be only in the `-wal` file. So copy that file together with the database. The archive changes no other file there.
- The archive does not read a database `opencode-<channel>.db`.
- If the archive can not list the sessions of a database, `archive doctor` shows only the error code, such as `LOCK_BUSY` or `BAD_INPUT`, and no counts of that agent until the next good scan. The stored sessions stay.
- A Goose or OpenCode 1.x session that began in another folder is not stored, also after it moves to this project. `archive doctor` then counts it. The archive can not see a move that such a session made before the first scan of it, so it stores that session whole.
- A stored Goose or OpenCode 1.x session that moves to another project stays in the first project. The archive goes on to store it there, also the text from the other project. `archive forget <session id>` removes it.
- OpenCode 2.x names each move of a session, so each project stores only the messages that ran in its folders. It has these limits:
  - A project does not store a session that no scan found in its folders, also when the session ran there between two scans.
  - After you undo a move for good, earlier messages can count for the wrong folder.
  - The archive does not store the messages of a folder that is gone and that the project does not know.

## How the lessons come

Both agents get the lessons in the text of our MCP server when a session starts. If the program tells the server its folders (MCP roots), the lessons come with the first search that succeeds.

## Our entry in OpenCode

The archive adds `mcp.archive` to `opencode.json` in `~/.config/opencode`. If only `opencode.jsonc` is there, the entry goes into that file. `OPENCODE_CONFIG_DIR` or `XDG_CONFIG_HOME` moves the folder.

- Your comments, the order and the form of the file stay. If the archive can not keep them, it changes nothing, and `archive doctor` prints the lines that you can add.
- The archive does not look at the file that `OPENCODE_CONFIG` names.
- If you rename `opencode.json` to `opencode.jsonc` later, `archive doctor` says that the entry was taken out, and `archive uninstall` leaves it in the new file. Remove it by hand.
- Before the archive changes a file that is there, it keeps a copy with the end `.archive-backup`.
- After `uninstall`, an empty `mcp` object can stay.
- If one of the settings files of OpenCode has `mcp.servers`, the archive adds no new entry, but it keeps one that it made before. `archive doctor` then prints the lines that you can add. `archive uninstall` does not remove lines that you added.
- A change puts a new file in the place of the old one. Its mode stays. Its group and its extended attributes, for example Finder tags, can be lost.

## Our entry in Goose

The archive does not write the settings of Goose. It makes one file of its own, `~/.agents/plugins/archive/.mcp.json`. `GOOSE_PATH_ROOT` moves the folder `.agents`.

When Goose finds a new plugin folder, **Goose itself** adds a line to its `config.yaml` and writes the whole file new. Comments in the file are then lost. If Goose can not read the file, all settings in it are lost. So the archive looks at `config.yaml` first. It makes no entry in these cases:

- The file has a `#` anywhere. It can be the start of a comment.
- The archive can not read the file, or the file is a link.
- The file is not in the simple form that Goose writes, or a key is there two times.
- The archive finds no `config.yaml`. Goose can have it in another place.

Only `archive init` makes the entry. If you install Goose later, run `archive init` again.

`archive init` and `archive doctor` say why there is no entry. To add the entry anyway, make a copy of your `config.yaml`, if you have one, and run:

```sh
archive init --add-entry goose
```

Without the entry, the archive still reads the sessions of Goose, and the other agents find them. Goose itself then has no search and gets no lessons.

- The line that Goose added to its `config.yaml` stays after `archive uninstall`.
- `uninstall` removes our file and our folder. The folders `.agents` and `.agents/plugins` stay.
- The archive looks at `config.yaml` only before it makes the file. It does not see a comment that you add later, before the next start of Goose.
- If you start Goose with another `XDG_CONFIG_HOME` than `archive init` has, and a second `config.yaml` is in `~/.config/goose`, the archive looks at the wrong file.
- If our folder holds another file, also one that a crash left there, the archive adds no entry. Remove that file and run `archive init`.
- The desktop app of Goose possibly does not load the folder. Then it has no search tool.

## What the archive does not read

- Goose: hidden sessions, sessions of the terminal helper, and system prompts.
- Goose with an inner agent: the result of a call that shows no arguments.
- Goose: a message of more than 8 MiB.
- Goose: a tool call with no result in the last message of a session. It is stored when a later message comes, so a last call that never ends is not stored.
- OpenCode: a tool call that did not end in the last message of a session. It is stored when it ends or a later message comes. In 2.x, a command that you typed and that never ends is not stored.
- OpenCode: system instructions, and the notes that the program adds, except a goal, the text after a compaction and the note for a tool that you ran.
- OpenCode: the session of the memory job of 2.x, because its prompt holds text of other sessions.
- OpenCode: a session with a relative folder, which some old versions wrote for editors.
- OpenCode: a message or a part of more than 8 MiB, and the parts of one message above 16 MiB.

## Forks, copies and deleted sessions

- **Without `archive init`,** the archive does not store a fork of OpenCode 1.x, because the fork does not name its source. With `init`, it is stored, and the text from before the fork can be there two times.
- **Imported sessions:** OpenCode 2.x copies the sessions of 1.x one time. A 1.x session that is not in 2.x after that copy counts as deleted, and the archive does not read it. This is also so for a session with an old date that you import into 1.x after the copy.
- If 1.x deletes a session that 2.x has, its text can be there two times.
- If you go back in 2.x to a message from 1.x, the archive does not mark the later messages as undone.
- After you forget a session, the archive holds a copy or a fork of it back. If you let it in with `archive add --held <session id>`, its whole text is stored, also the text that you forgot.
- If Goose runs Claude Code or Codex inside, the archive can store the same talk two times: from Goose and from the other agent.

## Messages that a script sent

`opencode run` of 2.x, `opencode run --fork` of 1.x and `goose run` leave no mark. The archive counts their messages as messages that you typed to an agent of [class 2](curation.md#sessions-of-other-agents). In OpenCode, the output of a command template is a part of your message, with no mark.

## Secrets

The rules of [Secrets](privacy.md#secrets) hold. The archive also drops the answer of a subagent and the output of a background command that come later than their call. It does not keep the output of a command that prints sessions of the program. After a script whose result it drops, it also drops the results of later scripts of that session. If you moved the database with `OPENCODE_DB`, the archive can store the output of a command that reads that file by its path.
