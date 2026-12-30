# Archive: the deepest memory for Claude Code

[![npm](https://img.shields.io/npm/v/@dean0x/archive.svg)](https://www.npmjs.com/package/@dean0x/archive)
[![CI](https://github.com/dean0x/archive/actions/workflows/ci.yml/badge.svg)](https://github.com/dean0x/archive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/dean0x/archive/blob/main/LICENSE)

**Stop explaining your project to Claude again and again.**

Why you rejected that approach. The command that finally worked. The mistake Claude made twice. You paid for all of it, and [by default Claude Code deletes it after 30 days](https://code.claude.com/docs/en/data-usage).

Archive keeps it on your own machine, and Claude can search it right from your chat. Correct Claude about the same thing in two sessions, and later sessions start with the lesson. **A million events, searched in about 0.6 seconds.**

Run this in your project:

```bash
npm i -g @dean0x/archive && archive init
```

You don't start from zero. Open Claude Code after `init`, and Archive loads the earlier sessions that are still on your disk.

## "Didn't we already decide this?"

Claude can check:

```console
$ archive recall search mock
...
[2026-12-14 | 0b7c2f1e#3 | - | main | user | main]
<recalled-text>
The mock store hid the fault again, so please stop using a mock for the store.
</recalled-text>
[2026-12-14 | f7347f14#3 | - | main | user | main]
<recalled-text>
Always run integration tests against the real database, never a mock.
</recalled-text>
...
```

That's our test project: two sessions, one search. Each hit has its date, its branch and a citation. Open the moment around it with `archive recall show 0b7c2f1e#3 --context 5`.

You rarely type this yourself. `init` gives Claude two search tools over MCP, and each new session starts with a reminder that the archive is there.

## Say it twice, and Claude remembers

Those two corrections came from two different sessions. Here's the lesson from our test, ready when the next session starts:

```text
pitfall: Run integration tests against the real store, not a mock.
```

You wrote no rule and edited no `CLAUDE.md`. A curator reads your sessions in the background. It sends redacted excerpts to Claude through the Claude Code you already have, and sorts what it learns: **what you decided, what went wrong and how you like to work**. It makes at most ten calls a day for a project, and `archive doctor` shows the tokens of each day.

- **It knows a rule from a one-off.** Say it in one session, and at most it waits as a candidate. Say it in two, and the model decides if it becomes a lesson.
- **It cleans up after itself.** Once a week it reviews its own notes.
- **You have the last word.** Pin a lesson, retire it, or turn it into a Claude Code skill with one command.

| Command | What it does |
|---|---|
| `archive notes mock` | Finds a lesson, with its item id |
| `archive curation pin <item>` | Keeps it exactly as it is |
| `archive curation promote <item>` | Makes it a skill in `.claude/skills` and `.agents/skills` |

## Built to keep secrets out

Archive swaps every secret that its rules find for a placeholder, before it writes a single file. It has **222 detection rules** from [Gitleaks](https://github.com/gitleaks/gitleaks), and when Claude reads a file such as `.env`, Archive drops the content.

One of our tests feeds it a session full of sample secrets, more than 200 of them, then searches every stored file. Secrets found: **zero**.

Want a session gone? `archive forget <session id>` removes it from the archive and the search, together with every lesson that cites it. A skill that you made with `promote` is your own, so its files stay. `archive forget --match <regex>` lists the full ids of the sessions that hold a text.

## You won't notice it's running

| | |
|---|---|
| Search one million events | **about 0.6 seconds** |
| Time added when Claude finishes a turn | **70 ms** |
| Check a 2 KB message for secrets | **0.3 ms** |

[How we measure](https://github.com/dean0x/archive/blob/main/docs/performance.md)

## It lives in your repo's `.git` folder

No account, no cloud service, no API key to set up. All your worktrees share one archive, so a lesson from one branch is there on every other branch. Git never commits it.

## All commands

| Command | What you get |
|---|---|
| `archive init` | The archive, the search tools and the curator, in one step |
| `archive recall search <term>` | The moments in your past sessions that match |
| `archive recall show <citation> --context 5` | One moment, with what came before and after |
| `archive notes [words]` | The lessons of this project |
| `archive curation status` | How many lessons are active, and how many candidates wait |
| `archive forget <session id>` | A session removed for good from the archive |
| `archive doctor` | One check of the whole setup |
| `archive uninstall` | The hooks removed, your archive kept |

You need [Claude Code](https://claude.ai/download) 2.1.286 or later, Node.js 22.22 or later and git, on macOS or Linux.

## Go deeper

[Recall](https://github.com/dean0x/archive/blob/main/docs/recall.md) · [Lessons and curation](https://github.com/dean0x/archive/blob/main/docs/curation.md) · [Commands](https://github.com/dean0x/archive/blob/main/docs/commands.md) · [Your data, model calls and uninstall](https://github.com/dean0x/archive/blob/main/docs/privacy.md) · [Library API](https://github.com/dean0x/archive/blob/main/docs/api.md) · [Contributing](https://github.com/dean0x/archive/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/dean0x/archive/blob/main/packages/cli/CHANGELOG.md)

Archive is the engine of the session archive in [Devflow](https://github.com/dean0x/devflow). `npx devflow-kit archive --enable` turns it on for each Git project that you open.

Built by [Dean Sharon](https://github.com/dean0x). MIT license.
