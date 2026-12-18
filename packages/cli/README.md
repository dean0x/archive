# Archive CLI

Archive keeps a local, redacted copy of Claude Code sessions. It provides recall through the `archive` command and an MCP server. It also includes automatic curation for Git projects.

Use Node.js 22.22.0 or later on macOS or Linux. Install the CLI globally:

```sh
npm install --global @dean0x/archive@0.1.0
```

Run `archive init` in each project folder. Use `archive recall search <term>` to find past events. Use `archive doctor` to check the setup.

You do not need to install the separate curation library. See the [project guide](https://github.com/dean0x/archive#readme) for commands and limits.
