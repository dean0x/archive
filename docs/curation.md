# Lessons and curation

The curator reads your past sessions in the background. It keeps a short list of notes for the project: decisions, pitfalls and lessons. A new session starts with the active notes.

## What curation needs

- A Git project. Curation does not start in a folder without Git. `init` still succeeds there unless you give a curator or a curator model.
- Claude Code 2.1.286 or later. With an older version, `doctor` shows `CURATION_VERSION`.
- A Claude Code that is signed in. The curator passes no API key or token from your environment to Claude Code. With only an API key, the archive writes no lessons. Recall works without the curator.
- A trusted `claude` file on the search path. The search skips a folder that is relative, empty, missing or inside the project. Each linked worktree is part of the project.

In a Git project, `init` also installs curation. With no program set for the lessons, `init` still succeeds if it finds no `claude` file. It says that the lessons will use Claude Code when it is signed in, and the lessons wait until then. The curator takes `claude` from your search path at its next run. If `claude` is there and fails a check, such as its owner or its mode, `init` stops with a code.

If a program is set, but it is not on your search path and no longer at its recorded place, `init` keeps the setting and says that the lessons wait. Correct your `PATH`, then run `archive init` again.

`archive curation status` names the program that writes the lessons, or says what the lessons wait for. If the program is signed out, missing, too old or at its usage limit, `status` also says why the lessons wait. If `claude` is a symbolic link, the curator follows that link after an update. If the executable moves without such a link, run `init` again. With no curator set, `status` names `archive init`.

`status` also says what waits among the sessions of other agents: older sessions that `archive init` adds, sessions with too many events, which get no new rows, and rows that this version cannot read. It gives each count only when it is more than 0.

In a Git project, use `archive init --curator <name>` to set the program that writes the lessons. This version can use only `claude-code`. `init` then names the company that gets excerpts of the sessions. It refuses another program, and a program that is not on your search path, before it writes anything. A later `init` without the flag keeps the program. If `status` says that this version cannot use the set program, run `archive init --curator claude-code`. A managed project takes only `claude-code`.

In a Git project, use `archive init --curator-model <id>` to set the curator model. Use 1 to 128 ASCII letters, digits, periods, underscores or hyphens. Start with a letter or digit. A later `init` without the flag keeps the saved model. Without a saved model, the curator starts Claude Code with no model option.

## How a correction becomes a lesson

1. A hook starts the worker at the start or end of a session, after a compact, or during a session after five captures.
2. The worker calls the model when it has at least five of your messages that the curator did not read. It makes at most one call in 30 minutes and ten calls in 24 hours for each project.
3. The model proposes at most three changes. The curator checks each one alone.
4. A note becomes active when it has evidence from two different sessions, and the change that activates it cites a message that you typed. Until then, it waits as a candidate.
5. A later session starts with the active notes.

A call can also hold messages and answers of other agents: Codex, Pi, Kimi Code, Qwen Code, Gemini CLI and those that are stored with `archive add`. To stop this for one agent, see [Leave out an agent](#leave-out-an-agent). If the curator cannot read a stored session of another agent, it passes that session and reads the next one. `archive curation status` lists it with the parked batches.

An older message does not change or contradict a note that a newer message of yours supports. A session that contradicts a note does not count as its support.

The model decides if a message holds a rule. It leaves out a wish for one task, a guess and the status of a task. So not each correction becomes a note. To make a candidate active yourself, run `archive curation accept <item>`.

The first run reads only the ten newest sessions in the archive, by their start time.

| Limit | Value |
|---|---|
| Active notes | 30, and 10 of each type |
| Candidates | 50 |
| Notes at a session start | 30 lines and 4,000 characters |
| Candidate that never becomes active | Retired after 60 days |
| Active note with no use | Retired after 90 days |

If the active list is full, a note can wait as a candidate. If the candidate list is full, the curator leaves out a note that needs a place. A note that two of its sessions contradict is retired. The curator never retires a pinned active note.

The notes load when a session starts, after `/clear` and after a compact. A resumed session does not load them again.

A review of the active notes runs at most once in seven days, and also when the list is almost full. A review can only correct, merge or retire notes. It leaves a note as it is when it did not read any of the messages that the note rests on.

## Why the curator refuses a note

Each note of an answer passes the checks alone. A bad note stays out, and the good notes stay. A note that depends on a bad note, such as one part of a merge, stays out too.

The curator refuses a note for one of these reasons:

- The form is wrong: a field is missing, wrong or extra, or the answer has more than three notes.
- The evidence is wrong: a citation or an item was not in the input, or the evidence is too weak for the change.
- The text is too long, is empty, or holds a character that is not permitted.
- The text holds code marks, a web address, a file name with a dot or a possible secret.
- A line starts like a shell command. This also stops a normal sentence that starts with "Find" or "Make".
- The text looks like an instruction to a model.
- The item is pinned, its state does not permit the change, or the list is full.
- The change comes from a message that is older than the note, or a review did not send the messages of the note.

The last reason is not a fault of the answer. Such a change stays out, and the rest of the answer is saved. The curator does not try it again, also when no other note stays.

From Claude Code 2.1.354, the curator asks for its answer in a fixed JSON form, with up to three turns. With an older version, it reads the answer as text. It then accepts one JSON object, also in a code fence or with text on other lines.

If all notes of an answer are refused, and one of them for another reason, the call counts as failed. The curator tries that part of the session again after one hour, and then after six hours. After the third refused answer in a row, it skips that part.

To see the reason, run one of these commands:

- `archive curation status` says why the curator refused the last answer, or how many notes it left out and why.
- `archive doctor` gives the same text in `lastAnswer`. `answerForm` is `structured` or `text`.

The call log holds the time, the token counts, a result code and the names of the failed checks. It never holds text of the answer.

## What the calls cost

The calls use your Claude Code account. `archive doctor` shows the calls and the tokens of each UTC day.
`archive curation status` and `archive doctor` show the current UTC day and say when the curator must wait.

| Limit or measurement | Value |
|---|---|
| Calls | One in 30 minutes, ten in 24 hours for each project |
| Daily allowance | 150,000 input and output tokens per project per UTC day |
| Input from your sessions and notes | 40,000 characters for each call |
| Measured input for each call in the JSON form | 15,994 to 18,565 tokens |
| Measured input for one call with a corrected form | 34,413 tokens |

Before extract or review, the worker adds the estimate for the prepared pack to the day's token total. If the sum exceeds the allowance, the pack waits for the next UTC day. The wait does not count as a failure and leaves the events available. If usage is unknown or a used slot has no log entry, the worker counts the estimate for a full pack. The one exception is a call that ends because the model command is signed out: if it reports no token count, or a count of zero for the input and for the output, it uses no call and no tokens of the day. If the worker cannot read the usage, it makes no call. A weekly review that waits stays due.

A damaged line in the call log does not stop the curator. It counts as a full pack for today only if it can be from today. It can not be from today if a later line has an earlier day, or if the file was last changed on another day. A damaged line and a used slot with no log entry can be the same call, so the worker counts the larger of the two numbers. If a log file cannot be read or is not trusted, the worker makes no call, and `status` and `doctor` name the file.

A call that fails to start after the worker marks its slot still counts as a full pack, because this is the careful side. `status` and `doctor` also say when only the limit of ten calls in 24 hours blocks.

The estimate counts one token per two characters of input, the system prompt and the reply schema, when applicable. It adds 6,000 output tokens per request. It counts two requests for a fixed JSON form and one for text. This is an estimate, not a cap on the model's actual output or turns.

The measurements come from [pull request 25](https://github.com/dean0x/archive/pull/25), with `claude-haiku-5-5` and made-up sessions. The JSON form uses about 2,000 more input tokens than the text form, because most calls use two turns.

## Read the notes

- `archive notes [words...]` searches active lessons and old devflow notes. Omit words to list the notes.
- `archive notes --full <id> [<id>...]` shows up to eight full entries. Use the ids from the list.

Run `archive notes` from the project folder or one of its subfolders. It opens no database, takes no lock and writes no files. Search by word or id. The list uses at most 8,000 characters. Full output uses at most 24,000 characters and names entries that did not fit. If no notes match, the command prints `(none)` and exits 0. If it cannot read the notes, it tells you to run `archive doctor`.

For a managed store, `archive notes` needs current project consent. It uses the file from `ARCHIVE_CONSENT_FILE`, or the file that `init` recorded if the variable is absent. Without current consent, it prints `(none)` and writes one line to stderr. It exits 0.

When a session starts with active notes or an old ledger, the archive asks the model to pass applicable notes to agents. It also shows the search command when it fits.

## Manage the notes

Run `archive curation <sub>` in the project folder. `<sub>` is one of these subcommands:

- `status` shows the state of the store, the item counts and the review. It prints `curation: not installed` when the project has no store. If the last recorded curator call failed, `status` shows its code. If the curator refused the answer, `status` also says why. If a good call left out notes, `status` says how many and why.
- `show <item>` shows one item and its sources.
- `pin <item>` keeps the item as it is, so the curator cannot change it. `unpin <item>` removes that protection.
- `retire <item>` retires an item.
- `accept <item>` makes a candidate active.
- `restore <item>` brings back a retired item.
- `promote <item>` makes an active item a skill in `.claude/skills`. It writes the same file to `.agents/skills`, the folder that other agents read. If something else is there, it stays as it is, and `promote` says so. The item is promoted also then. `promote` does not touch `AGENTS.md`, `CLAUDE.md`, your home folder or Git.
- `purge <item>` removes an item and every copy of it in the archive. The skill files that you made with `promote` stay, and `status` names them.
- `doctor` reports the state of the curation install in fixed fields.

Each command prints its result and sets the exit code. A failed command prints one error code and one fixed message. It never prints the text of an argument.

## Leave out an agent

The file `archive/agents.json` in the store can name agents to leave out. In a Git project the store is `.git/archive-store/`. `init` or the background worker can make this file. If it is there, add the name to `off` and keep the rest. If not, make it with this content and file mode 600:

```json
{"v":1,"agents":{},"off":["gemini-cli"]}
```

The names of the agents that the archive reads are `codex`, `pi`, `kimi-code`, `qwen-code` and `gemini-cli`. For an agent that sends with `archive add`, use the name that you gave there. The archive then stores no new session of this agent, makes no entry in its settings and gives it nothing, also no search. An entry that is there stays, and it gives the agent nothing. The curator sends no text of the stored sessions of this agent. Stored sessions and notes that exist stay. If the file is damaged, no session of another agent gives notes. While an agent is on the list, the curator can pass its sessions for good.

## Devflow

Devflow offers this archive as an option: `npx devflow-kit archive --enable`. See the [Devflow page on the session archive](https://github.com/dean0x/devflow/blob/main/docs/cli-reference.md#session-archive).

`archive init` can turn off the own curation of devflow 3 in the project. It then sets `features.curation` to `false` in `.devflow/config.json`. It changes nothing if the project has no `.devflow` folder, if the file already has that key, or if Git tracks the file.

The archive can switch off old devflow 3 curation only if the old ledger is readable, absent or tracked by Git. If the ledger is unreadable, `init` succeeds and leaves the old setting unchanged. If the other setup checks pass, `doctor` shows `CURATION_LEDGER_UNREADABLE`. If `uninstall` cannot restore a config file, it names the file and the key to restore.

An old ledger that Git tracks stays readable in Git. `notes` skips it even if the letter case differs. Old entries with private text or more than 64 KiB do not appear.
