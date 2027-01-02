# Lessons and curation

The curator reads your past sessions in the background. It keeps a short list of notes for the project. A new session starts with the active notes, in this order:

| Label | Kind | What it records |
|---|---|---|
| What you want | `wish` | A goal, requirement or preference that still applies after the task |
| Decision | `decision` | A choice that still applies, and why you made it |
| Trap | `pitfall` | A mistake to prevent, and what to do instead |
| Way to work | `lesson` | A method that works in this project |

`archive curation status`, `list`, `show`, and `archive doctor` read both store formats without a change.
If `archive doctor` reports `recovery-needed` after a hard stop, run the command that it names to recover the lessons store. The next lesson job also does it.
Session start and `archive notes` read notes from the index.
The first write to an old store upgrades it to format 2.
If DevFlow manages the project, run that write with `devflow archive …`, or end managed mode with `archive init --stand-alone`.

## What curation needs

Claude Code writes the lessons, for all agents together. Without a Claude Code that is signed in, for example if you use only Codex, you get history and search, but no new lessons yet.

- A Git project. Curation does not start in a folder without Git. `init` still succeeds there unless you give a curator or a curator model.
- Claude Code 2.1.286 or later. With an older version, `doctor` shows `CURATION_VERSION`.
- A Claude Code that is signed in. The curator passes no API key or token from your environment to Claude Code. With only an API key, the archive writes no lessons. Recall works without the curator.
- A trusted `claude` file on the search path. The search skips a folder that is relative, empty, missing or inside the project. Each linked worktree is part of the project.

In a Git project, `init` also installs curation. With no program set for the lessons, `init` still succeeds if it finds no `claude` file. It says that the lessons will use Claude Code when it is signed in, and the lessons wait until then. The curator takes `claude` from your search path at its next run. If `claude` is there and fails a check, such as its owner or its mode, `init` stops with a code.

The `archive` command does not yet run on Windows. The curation library can find a native Claude Code executable directly, through a WinGet link, or next to its npm launcher. On Windows, use the native install or npm under your home folder or Program Files. If the library finds only an install it cannot use, the lessons wait. `init` and `doctor` report what to install when the command is available.

If a program is set, but it is not on your search path and no longer at its recorded place, `init` keeps the setting and says that the lessons wait. Correct your `PATH`, then run `archive init` again.

`archive curation status` names the program that writes the lessons, or says what the lessons wait for. If the program is signed out, missing, too old or at its usage limit, `status` also says why the lessons wait. If `claude` is a symbolic link, the curator follows that link after an update. If the executable moves without such a link, run `init` again. With no curator set, `status` names `archive init`.

`status` also says what waits among the sessions of other agents: older sessions that `archive init` adds, sessions with too many events, which get no new rows, and rows that this version cannot read. It gives each count only when it is more than 0.

In a Git project, use `archive init --curator <name>` to set the program that writes the lessons. This version can use only `claude-code`. `init` then names the company that gets excerpts of the sessions. It refuses another program, and a program that is not on your search path, before it writes anything. A later `init` without the flag keeps the program. If `status` says that this version cannot use the set program, run `archive init --curator claude-code`. A managed project takes only `claude-code`.

In a Git project, use `archive init --curator-model <id>` to set the curator model. Use 1 to 128 ASCII letters, digits, periods, underscores or hyphens. Start with a letter or digit. A later `init` without the flag keeps the saved model. Without a saved model, the curator starts Claude Code with no model option.

## How a correction becomes a lesson

1. A hook of Claude Code starts the worker at the start or end of a session, after a compact, or during a session after five captures. In another agent, our MCP server starts it when the server starts and when it ends.
2. An extract is due at 24,000 characters of new text or when the oldest new user message reaches 12 hours. For a user message with no exact date, the wait starts at the first scan. If an extract sends some user messages, the rest with no exact date get a new wait. The worker checks each [class](#sessions-of-other-agents) on its own. An extract must include a user message.
3. The model proposes changes. The curator checks each one alone and keeps at most six.
4. When a candidate has enough support, it waits for the [second look](#the-second-look). The note becomes active if it passes that check and there is room.
5. A later session gets the active notes. See [what an agent gets](recall.md#what-an-agent-gets-at-a-session-start).

An older message does not change or contradict a note that a newer message of yours supports. A session that contradicts a note does not count as its support.

The model decides if a message holds a rule. It leaves out a wish for one task, a guess and the status of a task. So not each correction becomes a note. To make a candidate active yourself, run `archive curation accept <item>`.

The first run reads only the ten newest sessions in the archive, by their start time. Of the older sessions of another agent, only the ten newest of each agent give notes.

| Limit | Value |
|---|---|
| Active notes | 40 in all, with at most 10 of each kind |
| Candidates | 50 |
| Notes at a session start | 40 note lines and 5,000 characters of note text |
| Inactive candidate | The curator retires it after 60 days |
| Active note with no use | The curator retires it after 90 days |

A new note starts as a candidate. If the list is full, the curator can move a candidate to the removed list. It selects by the class of the best source, weakest first. If the class is the same, it selects the oldest note. A pack from class 2 or 3 cannot displace a candidate with a class 1 source. A pinned note stays as it is.

Claude Code gets the notes at a new session start, after `/clear` and after a compact. A resumed session does not load them again. See [recall](recall.md#what-an-agent-gets-at-a-session-start) for the other agents.

## The second look

A wish can qualify for the second look after one clear message that you typed in Claude Code. Other note kinds need support from two sessions. A message from an agent, a question, a guess or an order for one task does not establish a wish.

The second look is a separate call. It asks if the evidence supports the note, if the rule still applies and if it changes what an agent does. Before the call, the curator checks that each candidate still has enough support. If it does not, the note waits. The model can keep, repair, drop or defer a note. If it drops the note, the curator retires it with a reason. If it defers the note or gives no usable answer, the note waits. New evidence can qualify it for another check.

A replacement or proposed edit waits without changing the active note. A keep or repair result can activate the new note and remove the old one from the active list in one step. `accept` can also approve the change. `restore` can bring back the old note and remove its replacement from the active list.

## Review of active notes

The review clock starts with the first active note. A review is due after seven days, after five new notes become active, or when a count reaches 25 total or eight of one kind. The clock uses the end of the last round when that date is later. If there are no active notes that are not pinned, no review is due.

Each round takes the active notes that are not pinned at its start. If they do not fit in one call, the curator checks them in parts. A review can correct, merge or retire a note only with evidence from its sources. The `status` command shows the next review date or why there is no date. It also shows if a round is in progress and what the last completed round changed.

## Sessions of other agents

The curator also sends messages and answers of other agents to the model. [Your data](privacy.md#what-leaves-your-machine) says which company gets them. Each session has one of three classes:

| Class | Sessions | What shows that you typed a message |
|---|---|---|
| 1 | Claude Code | The record of the session |
| 2 | Codex, OpenCode, Goose, Pi, Kimi Code, Qwen Code, Gemini CLI, Cline | Nothing |
| 3 | Crush, Aider, `archive add` | Nothing. The file is in the project, or the sender proves nothing |

Only Claude Code can prove that a message is `typed`. A `typed` message is strong. A message marked `later` in class 2 is also strong.

In Codex, OpenCode and Goose, the first prompt of a session is not strong. No message from `codex exec` or a headless run of Cline is strong. Pi, Kimi Code, Qwen Code and Gemini CLI keep no mark for a run with no person. Thus a script can send a strong message to these agents and to [OpenCode and Goose](opencode-goose.md#messages-that-a-script-sent). No message to Crush or Aider, or from `archive add`, is strong.

A supported candidate is ready for approval. A wish needs one `typed` message or strong messages from two sources. The other kinds have two ways to get support:

- One change cites strong messages from two sources.
- One change cites a `typed` message, and the note has two sources. Each source is a session of Claude Code or has a strong message.

A source is one session. Copies of a session count as one. A change to an active note needs a `typed` message or strong messages from two sources. A patch or replacement leaves the old note active until the new note passes approval. Use `accept` to approve a candidate. Use `restore` to bring back a note and take its replacement out of the active list.

One extract holds sessions of one class. If more than one class is due, the strongest goes first. Classes 2 and 3 add no source to a note that has 10 sources. Of the sessions from `archive add`, only the newest 20 can wait for an extract.

If the curator cannot read a stored session of another agent, it passes that session and reads the next one. `archive curation status` lists it with the parked batches. To keep the curator away from one agent, see [Leave out an agent](privacy.md#leave-out-an-agent).

## Why the curator refuses a note

Each note of an answer passes the checks alone. A bad note stays out, and the good notes stay. A note that depends on a bad note, such as one part of a merge, stays out too.

The curator refuses a note for one of these reasons:

- The form is wrong: a field is missing, wrong or extra, or the answer exceeds the limit for that call.
- The evidence is wrong: a citation or an item was not in the input, or the evidence is too weak for the change.
- The text is too long, is empty, or holds a character that is not permitted.
- The text holds code marks, a web address, a file name with a dot or a possible secret.
- A line starts like a shell command. This also stops a normal sentence that starts with "Find" or "Make".
- The text looks like an instruction to a model.
- The item is pinned, its state does not permit the change, or the list is full.
- The change comes from a message that is older than the note, or a review did not send the messages of the note.

The last reason is not a fault of the answer. Such a change stays out, and the rest of the answer is saved. The curator does not try it again, also when no other note stays.

The curator asks Claude Code for a text answer in one turn. The answer must contain one JSON object. It can be in a code fence or have text on other lines.

A failed paid try waits one hour, then six hours. After the third paid fault, the curator sets the work aside. A weak extract that gets a bad answer is set aside after the first paid fault. A sign-out or account usage limit uses no try if both token counts are absent or both are zero.

To see the reason, run one of these commands:

- `archive curation status` says why the curator refused the last answer, or how many notes it left out and why.
- `archive doctor` gives the same text in `lastAnswer`. `answerForm` is `text` for Claude Code, or `null` if its version is unknown.

The call log holds the time, the token counts, a result code and the names of the failed checks. It never holds text of the answer.

## What the calls cost

The calls use your Claude Code account. There is no daily call or token limit per project. Each project can make one call in 30 minutes, for an extract, a second look or a review. The worker gives the second look first priority, then review, then extract. After two calls that are not extracts, a due extract goes first.

`archive curation status` and `archive doctor` show the calls and tokens for the current UTC day. `archive doctor` also shows the totals of earlier UTC days.

| Input limit | Characters |
|---|---:|
| Session and note data for one call | 40,000 |
| One user message | 4,000 |
| One agent answer | 1,500 |
| One summary | 4,000 |

An extract keeps eligible user messages, summaries and only the last available answer of each turn. The second look and review read the cited evidence without this selection rule. Each check or review call takes evidence from one trust class. The curator leaves out notes whose text does not pass its current checks.

If usage is unknown or a used slot has no log entry, the report counts the estimate for a full pack. A sign-out with no token count or zero tokens uses no call and no tokens of the day.

A damaged line in the call log does not stop the curator. It counts as a full pack for today only if it can be from today. It can not be from today if a later line has an earlier day, or if the file was last changed on another day. A damaged line and a used slot with no log entry can be the same call, so the worker counts the larger of the two numbers. If a log file cannot be read, `status` and `doctor` name the file.

The estimate counts one token per two characters of input and adds 6,000 output tokens. It is not a limit.

## Model test

We tested the new prompts once on 16 made-up cases and 10 made-up notes for each model. Sonnet and the GPT model `sol` passed. Haiku passed 14 of 16 cases, below the required 15. It missed one note and made one title that repeats its line. The second look gave the expected result for all 10 notes on each model.

The strict check for the Japanese case expected one note. Each model gave a second note for a rule that the user stated once. The repository test accepts a second note if it only waits. The GPT calls used the `claude` program, not Codex. The test did not use `gpt-6-luna`, the default GPT model of the Codex runner.

We changed three lines of the prompt and tested Haiku again. It passed 16 of 16 cases and 10 of 10 notes in the second look. We did not test Sonnet or GPT with the changed prompt. Each case ran once for each prompt.

## Read the notes

- `archive notes [words...]` searches active lessons and old devflow notes. Omit words to list the notes.
- `archive notes --full <id> [<id>...]` shows up to eight full entries. Use the ids from the list.

Run `archive notes` from the project folder or one of its subfolders. It opens no database, takes no lock and writes no files. Search by word or id. The list uses at most 8,000 characters. Full output uses at most 24,000 characters and names entries that did not fit. If no notes match, the command prints `(none)` and exits 0. If it cannot read the notes, it tells you to run `archive doctor`.

For a managed store, `archive notes` needs current project consent. It uses the file from `ARCHIVE_CONSENT_FILE`, or the file that `init` recorded if the variable is absent. Without current consent, it prints `(none)` and writes one line to stderr. It exits 0.

When a session starts with active notes or an old ledger, the archive asks the model to pass applicable notes to agents. It also shows the search command when it fits.

## Manage the notes

Run `archive curation <sub>` in the project folder. `<sub>` is one of these subcommands:

- `status` shows the store state, item counts, how many notes are ready for the second look, and the review state. It prints `curation: not installed` when the project has no store. If the last recorded curator call failed, `status` shows its code. If the curator refused the answer, `status` also says why. If a good call left out notes, `status` says how many and why.
- `list [--waiting | --removed] [--json]` shows active notes by kind, followed by candidates that wait. `--waiting` shows only candidates. `--removed` shows only removed notes. Add `--json` to any of these views for JSON with full item IDs.
- `show <item> [--json]` starts with Do, When, Why and From. It then shows the note ID and details. Use `--json` for the report fields.
- `pin <item>` protects the note text and state and keeps the note out of checks. New evidence can still qualify a pinned candidate for a check after `unpin <item>`.
- `retire <item>` retires an item.
- `accept <item>` makes a candidate active if the active list has room.
- `restore <item>` brings back a removed item if the active list has room. For a live note, it restores the last copy of the text.
- `promote <item>` makes an active item a skill in `.claude/skills`. It writes the same file to `.agents/skills`, the folder that other agents read. If something else is there, it stays as it is, and `promote` says so. The item is promoted also then. `promote` does not touch `AGENTS.md`, `CLAUDE.md`, your home folder or Git.
- `purge <item>` deletes the note text and its copies from the curation store. This includes text in waiting notes, removed notes and note history. The skill files that you made with `promote` stay, and `status` names them.
- `doctor` reports the state of the curation install in fixed fields.

Use the full item ID or its last four characters with `show`, `pin`, `unpin`, `retire`, `accept`, `restore` or `promote`. Use the full ID with `purge`. Each command checks a short code against live and buried notes. If more than one note matches, the command lists the matches and stops. Use the full ID to select one.

Each command prints its result and sets the exit code. A failed command prints an error code and a message. It does not repeat the text of an argument.

## Devflow

Devflow offers this archive as an option: `npx devflow-kit archive --enable`. See the [Devflow page on the session archive](https://github.com/dean0x/devflow/blob/main/docs/cli-reference.md#session-archive).

`archive init` can turn off the own curation of devflow 3 in the project. It then sets `features.curation` to `false` in `.devflow/config.json`. It changes nothing if the project has no `.devflow` folder, if the file already has that key, or if Git tracks the file.

The archive can switch off old devflow 3 curation only if the old ledger is readable, absent or tracked by Git. If the ledger is unreadable, `init` succeeds and leaves the old setting unchanged. If the other setup checks pass, `doctor` shows `CURATION_LEDGER_UNREADABLE`. If `uninstall` cannot restore a config file, it names the file and the key to restore.

An old ledger that Git tracks stays readable in Git. `notes` skips it even if the letter case differs. Old entries with private text or more than 64 KiB do not appear.
