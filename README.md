# One local memory for all your coding agents

[![npm](https://img.shields.io/npm/v/@dean0x/archive.svg)](https://www.npmjs.com/package/@dean0x/archive)
[![CI](https://github.com/dean0x/archive/actions/workflows/ci.yml/badge.svg)](https://github.com/dean0x/archive/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/dean0x/archive/blob/main/LICENSE)

**Stop explaining your project again and again.**

Why you rejected that approach. The command that finally worked. The mistake your agent made twice. You paid for all of it, and [by default Claude Code deletes it after 30 days](https://code.claude.com/docs/en/data-usage).

Archive keeps it on your own machine, and each of your agents can search it right from its chat. Correct your agent about the same thing in two sessions, and later sessions get the lesson. **A million events, searched in about 0.6 seconds.**

Run this in your project:

```bash
npm i -g @dean0x/archive && archive init
```

Then work as before. You do not set up each agent, write a rule or start a server. Archive has no account and asks for no API key. You don't start from zero: in the background, Archive loads the earlier sessions of your agents that are still on your disk.

Claude Code writes the lessons. Without a Claude Code that is signed in, for example if you use only Codex, you get history and search, but no new lessons yet.

## One search for all your agents

Archive works with Claude Code 2.1.286 or later, and with these agents, each tested with the version shown:

- Codex 0.180.0
- Pi 1.12.0
- Kimi Code 2.11.0
- Qwen Code 0.35.0
- Gemini CLI 0.74.1
- OpenCode 1.19.6 and 2.7.0
- Goose 1.64.0
- Crush 1.2.1
- Cline 3.0.77
- Aider 0.86.2

[OpenCode and Goose](https://github.com/dean0x/archive/blob/main/docs/opencode-goose.md) and [Cline, Crush and Aider](https://github.com/dean0x/archive/blob/main/docs/cline-crush-aider.md) have limits of their own. Cline and Aider have no search inside the agent: run `archive recall search` in the project folder.

A search in one agent finds the work of all of them. The last field of each header line names the agent. Here a search finds what you told Codex:

```console
$ archive recall search retry limit
...
[2026-12-29 | 7ddbe672#3 | - | main | prompt | codex]
<recalled-text>
Keep the retry limit at three. Five retries hid the timeout last week.
</recalled-text>
```

## "Didn't we already decide this?"

Your agent can check:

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

That's our test project: two Claude Code sessions, one search. Each hit has its date, its branch and a citation. Open the moment around it with `archive recall show 0b7c2f1e#3 --context 5`.

You rarely type this yourself. `init` gives each agent except Cline and Aider two search tools over MCP, and tells it that the archive is there. With its default settings, a print run of Gemini CLI (`gemini -p`) offers the model no search tool.

## Say it twice, and your agent remembers

Those two corrections came from two different sessions. Here's the lesson from our test, ready for the next session:

```text
pitfall: Run integration tests against the real store, not a mock.
```

You wrote no rule and edited no `CLAUDE.md`. A curator reads your sessions in the background. It sends redacted excerpts to Claude through the Claude Code you already have, and sorts what it learns: **what you decided, what went wrong and how you like to work**. It makes at most ten calls a day for a project, and `archive doctor` shows the tokens of each day.

- **It knows a rule from a one-off.** Say it in one session, and at most it waits as a candidate. Say it in two, and the model decides if it becomes a lesson. A message to another agent [counts for less](https://github.com/dean0x/archive/blob/main/docs/curation.md#sessions-of-other-agents) than one to Claude Code.
- **It reaches your agents.** Claude Code, Qwen Code and Gemini CLI get the lessons when a session starts. OpenCode, Goose and Crush get them then or with their first search. Codex, Pi and Kimi Code get them with their first search. Cline and Aider get none, and Gemini CLI gets none while an editor controls it.
- **It cleans up after itself.** Once a week it reviews its own notes.
- **You have the last word.** Pin a lesson, retire it, or turn it into a skill with one command.

| Command | What it does |
|---|---|
| `archive notes mock` | Finds a lesson, with its item id |
| `archive curation pin <item>` | Keeps it exactly as it is |
| `archive curation promote <item>` | Makes it a skill in `.claude/skills` and `.agents/skills` |

## Built to keep secrets out

Archive swaps every secret that its rules find for a placeholder, before it stores any text of a session. It has **222 detection rules** from [Gitleaks](https://github.com/gitleaks/gitleaks), and when an agent reads a file such as `.env`, Archive drops the result of that read.

One of our tests feeds it a session full of sample secrets, more than 200 of them, then searches every stored file. Secrets found: **zero**.

Want a session gone? `archive forget <session id>` removes it from the archive and the search, together with every lesson that cites it. The agent's own files keep the text until the agent deletes them. A skill that you made with `promote` is your own, so its files stay. `archive forget --match <regex>` lists the full ids of the sessions that hold a text.

## You won't notice it's running

| | |
|---|---|
| Search one million events | **about 0.6 seconds** |
| Time added when Claude finishes a turn | **70 ms** |
| Check a 2 KB message for secrets | **0.3 ms** |

[How we measure](https://github.com/dean0x/archive/blob/main/docs/performance.md)

## It lives in your repo's `.git` folder

No account, no cloud service, no API key to set up. All your worktrees share one archive, so a lesson from one branch is there on every other branch. Git never commits it. For the agents other than Claude Code, Archive also [writes a list and their settings entries](https://github.com/dean0x/archive/blob/main/docs/privacy.md#other-agents) in your home folder.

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

You need Node.js 22.22 or later and git, on macOS or Linux. The lessons need [Claude Code](https://claude.ai/download).

## Go deeper

[Recall](https://github.com/dean0x/archive/blob/main/docs/recall.md) · [Lessons and curation](https://github.com/dean0x/archive/blob/main/docs/curation.md) · [Commands](https://github.com/dean0x/archive/blob/main/docs/commands.md) · [Your data, model calls and uninstall](https://github.com/dean0x/archive/blob/main/docs/privacy.md) · [Library API](https://github.com/dean0x/archive/blob/main/docs/api.md) · [Contributing](https://github.com/dean0x/archive/blob/main/CONTRIBUTING.md) · [Changelog](https://github.com/dean0x/archive/blob/main/packages/cli/CHANGELOG.md)

Archive is the engine of the session archive in [Devflow](https://github.com/dean0x/devflow). `npx devflow-kit archive --enable` turns it on for each Git project that you open. In a project that Devflow manages, Archive takes only Claude Code sessions.

Built by [Dean Sharon](https://github.com/dean0x). MIT license.
