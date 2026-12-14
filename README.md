# Archive

The package name is `@dean0x/archive`. The command name is `archive`. The CLI is private in this workspace.

- `packages/contract` defines shared types and parsers.
- `packages/archive` owns project checks, records and redaction.
- `packages/cli` provides the hook entry and the module registry.

Use Node.js 22.22.0 or later. Run these commands from the workspace root:

```sh
npm ci
npm run check
npm run build
npm run gen:rules:check
npm test
```
