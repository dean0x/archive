import { rmSync } from 'node:fs';
import { err } from '@internal/contract';
import type { ProjectRef } from '@internal/contract';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { initializedRoot, unwrap } from '../../../tests/helpers/archive-project.js';
import { SESSION } from '../../../tests/helpers/capture-batch.js';
import { captureSession, eventsFileText, storedEvents, storedFile, storedOffsets } from '../../../tests/helpers/session-capture.js';
import {
  appendSourceFile, assistantEntry, jsonl, resultEntry, sourceFolder, toolUse, userEntry, writeSourceFile,
} from '../../../tests/helpers/transcript.js';
import { checkActiveProject } from '../src/project.js';
import {
  LISTED_FILE_DROP, MAX_INPUT_DEPTH, MAX_OPEN_SECRET_PAIRS, MAX_PATH_VALUES, isSecretFilePath, judgeStoredToolUse,
  judgeToolUse, namesSecretFile, restoreOpenPairs, snapshotOpenPairs,
} from '../src/redact/secret-files.js';
import { MAX_GLOB_GROUPS, MAX_GLOB_WORD_LENGTH } from '../src/redact/secret-glob.js';
import { repairAtStart } from '../src/store/repair.js';

describe('the list of secret files', () => {
  it.each([
    '.env', '.env.local', 'config/.env', '.env.production', 'server.pem', 'a/b/private.key', 'cert.p12', 'cert.pfx',
    'store.jks', 'app.keystore', '~/.ssh/id_rsa', 'id_rsa.pub', 'id_ed25519', 'keys/id_ecdsa', 'credentials',
    'credentials.json', '.npmrc', '.netrc', '.pgpass', '.git-credentials', '.pypirc', '.htpasswd',
    '.docker/config.json', '/home/me/.docker/config.json', 'kubeconfig', 'main.tfvars', 'terraform.tfstate',
    'C:\\keys\\SERVER.PEM', ' .env ', '.docker/./config.json', '~/.docker//config.json', '.docker/x/../config.json',
    '/work/.env/', '/work/./.env/.', 'certs//server.key',
  ])('names %j', path => {
    expect(isSecretFilePath(path)).toBe(true);
  });

  it.each([
    '.environment', 'env', 'envrc', 'README.md', 'src/keyboard.ts', 'docker/config.json', 'config.json', 'my.env.sh', 'pem',
    'monkey', 'src/index.ts', '.docker/config.jsonx', '', '.', '..', '/',
    '.docker/config.json/../a.json', '.docker/a/config.json',
  ])('does not name %j', path => {
    expect(isSecretFilePath(path)).toBe(false);
  });
});

describe('a shell command that names a secret file', () => {
  it.each([
    'cat .env', 'cat "./config/.env"', "source '.env.local'", 'grep KEY ~/.aws/credentials', 'X=$(cat .env)',
    'cat .env; rm x', 'cat < .env', 'docker --config ~/.docker/config.json ps', 'openssl x509 -in server.pem',
    'cp id_rsa /tmp', 'tar cf a.tar *.pem', 'cat a.txt && cat .npmrc', 'node run --env-file=.env',
    'ssh -i ~/.ssh/id_ed25519 host', 'cat ~/.docker/./config.json', 'cat .docker//config.json',
    'cd .docker && cat config.json', 'cd ~/.docker/; cat ./config.json', 'cd .docker/contexts && cat ../config.json',
    'D=~/.docker; cat $D/config.json', 'cd .docker && cat *.json', 'cd .docker && cat *', 'cd ~/.dock* && cat config.json', 'cat .docker/./conf*',
  ])('names a file in %j', command => {
    expect(namesSecretFile(command)).toBe(true);
  });

  it.each(['ls -la', 'echo hello', 'cat README.md', 'git status', 'npm test', 'grep -r TODO src', '',
    'cat config.json', 'cat .dockerignore config.json', 'cat docker/config.json', 'ls .docker', 'cd .docker && cat README.md',
    'ls src/* && cat config.json', 'ls *.* && cat config.json', 'cat src/config.json | jq ".d*"',
    'docker build -f .docker/Dockerfile . && rm -rf build/*', 'ls .docker && git diff --stat -- "src/**"'])(
    'names no file in %j', command => {
      expect(namesSecretFile(command)).toBe(false);
    },
  );
});

describe('a shell command or a path with a glob that can name a secret file', () => {
  it.each([
    'cat .env*', 'cat *.{pem,key}', 'cat .en?', 'cat .[e]nv', 'cat .e*', 'cat .[ee]nv', 'cat .env.l*', 'cat .env.*',
    'cat ~/.ssh/id_*', 'cat ~/.ssh/id_rs?', 'cat id_rsa*', 'cat *id_rsa*', 'cat *npmrc', 'cat *npmrc*', 'cat .npm??',
    'cat .net*', 'cat cred*', 'cat *credentials*', 'cat *.pem', 'cat server.p?m', 'cat *.p12 *.pfx', 'cat {a,.env}',
    'cat {a,b}/.env', 'cat dir/{.npmrc,.netrc}', 'cat a/*.tfstate', 'cat *.tfvars', 'cat *.jks', 'cat *.keystore',
    'cat ~/.docker/*', 'cat .docker/config.*', 'cat */config.json', 'cat .doc*/config.json', 'cat kube*', 'cat *config',
    'cat .git-cred*', 'cat .*', 'ls .e[n]v', 'cat "*.pem"', "cat '.env*'", 'rsync --include=.env* a b',
    'cat {a,b}{c,d}{e,f}{g,h}{i,j}{k,l}{m,n}', 'cat .env.{1,2,3}', 'cat .pgp?ss', 'cat *.{PEM,KEY}',
  ])('names a file in %j', command => {
    expect(namesSecretFile(command)).toBe(true);
  });

  it.each([
    'ls *', 'ls src/*', 'rm -rf dist/*', 'cat src/*.ts', 'ls *.json', 'ls *.*', 'find . -name "*.js"', 'git add src/**/*.ts',
    'grep -r foo --include=*.ts .', 'echo ${HOME}', "jq '.[0]' a.json", 'echo {a,b}', 'ls ????', 'ls [a-z]*', 'ls *.md *.yml',
    'cat [ab]', 'cat a?b', 'echo $((1+2))', 'cat ./*', 'ls *keyboard*', 'ls *monkey*', 'cat src/*config*.ts', 'ls *.tsx',
    'curl https://example.test/api?x=1', 'ls .gitignore', 'ls *.py *.rs *.go *.lock', 'ls a*b*c', '[ -f x ]',
    'ls .[ab]', 'git log --oneline -n 10 -- "src/*.ts"', 'npm run build 2>&1 | tail -n 15', "awk '{print $1}' a.txt",
    'grep -rn "foo" src/ --include="*.ts"', 'find . -name "*.test.ts" -not -path "./node_modules/*"', "sed -n '1,40p' a.ts",
    'ls -la packages/*/src', "jq -r '.[] | .name' a.json", 'echo "a [b] c"', 'for f in *.ts; do wc -l "$f"; done',
    "sed 's/a.*//' a.txt", 'ls -d src/*/', 'cat [a-z]* && ls config.json',
    'cp -r src/ dist/ && rm -rf dist/*.map', 'tar czf out.tgz --exclude="*.log" .', "python3 -m pytest tests/ -k 'a or b' -x",
  ])('names no file in %j', command => {
    expect(namesSecretFile(command)).toBe(false);
  });

  it.each(['cat .[a-z]nv', 'cat .[!x]nv', 'cat .[abcdef]nv', 'cat .{[e],x}nv'])('reads a class or a group in %j', command => {
    expect(namesSecretFile(command)).toBe(true);
  });

  it.each(['cat [', 'cat .e[', 'cat a]', 'cat }{', 'cat {a', 'cat {a,b'])('reads an unclosed bracket in %j as text', command => {
    expect(namesSecretFile(command)).toBe(false);
  });

  it('counts a word that is too long to read, and a word with too many names, as a hit', () => {
    expect(namesSecretFile(`cat ${'a'.repeat(MAX_GLOB_WORD_LENGTH + 1)}*`)).toBe(true);
    expect(namesSecretFile(`cat ${'a'.repeat(MAX_GLOB_WORD_LENGTH - 1)}*`)).toBe(false);
    const group = '{x,y}';
    expect(namesSecretFile(`cat ${group.repeat(6)}`)).toBe(false);
    expect(namesSecretFile(`cat ${group.repeat(7)}`)).toBe(true);
    expect(namesSecretFile(`cat ${'[a]'.repeat(300)}`)).toBe(true);
    expect(namesSecretFile(`cat ${'[a]'.repeat(100)}`)).toBe(false);
    expect(namesSecretFile(`cat ${'{'.repeat(MAX_GLOB_GROUPS)}`)).toBe(false);
    expect(namesSecretFile(`cat ${'{'.repeat(MAX_GLOB_GROUPS + 1)}`)).toBe(true);
  });
});

describe('the judgement of a tool use', () => {
  it('hits a read tool on a listed path and keeps its input', () => {
    const input = { file_path: '/work/.env' };
    expect(judgeToolUse('Read', input)).toEqual({ hit: true, input });
    expect(judgeToolUse('NotebookRead', { notebook_path: '/work/id_rsa' }).hit).toBe(true);
    expect(judgeToolUse('Read', { file_path: '/work/README.md' }).hit).toBe(false);
  });

  it('hits a grep on a listed path or glob, and not on a grep with no path', () => {
    expect(judgeToolUse('Grep', { pattern: 'x', path: '/work/certs/server.pem' }).hit).toBe(true);
    expect(judgeToolUse('Grep', { pattern: 'x', glob: '*.tfstate' }).hit).toBe(true);
    expect(judgeToolUse('Grep', { pattern: 'x' }).hit).toBe(false);
    expect(judgeToolUse('Grep', { pattern: '.env', path: 'src' }).hit).toBe(false);
  });

  // The value holds a space, so only a path field reads it as a glob.
  it.each(['Grep', 'mcp__desk__search'])('hits a %s call whose include_pattern can name a listed file', tool => {
    expect(judgeToolUse(tool, { pattern: 'KEY', include_pattern: 'my config/.en?' }).hit).toBe(true);
  });

  it('hits a call whose folder and file stand in two fields, or whose folder is the current one', () => {
    expect(judgeToolUse('Grep', { pattern: 'x', path: '~/.docker', glob: 'config.json' }).hit).toBe(true);
    expect(judgeToolUse('mcp__shell__run', { cwd: '/home/me/.docker', command: 'cat config.json' }).hit).toBe(true);
    expect(judgeToolUse('Bash', { command: 'cat config.json' }, '/home/me/.docker').hit).toBe(true);
    expect(judgeToolUse('Bash', { command: 'cat config.json' }, '/home/me/app').hit).toBe(false);
    expect(judgeToolUse('Bash', { command: 'cat \\\nconfig.json' }, '/home/me/.docker').hit).toBe(true);
    expect(judgeToolUse('mcp__files__open', { dir: '/h/%2Edocker', name: 'config.json' }).hit).toBe(true);
    expect(judgeToolUse('mcp__notes__add', { text: '**Docker**: edit config.json first' }).hit).toBe(false);
  });

  it('judges a long text of brackets in a short time', () => {
    const start = performance.now();
    expect(judgeToolUse('mcp__notes__add', { text: `see config.json x${'['.repeat(200_000)}` }).hit).toBe(false);
    expect(performance.now() - start).toBeLessThan(5_000);
    expect(judgeToolUse('Write', { file_path: 'a.md', content: 'cd .docker; cat config.json' }).hit).toBe(false);
  });

  it.each(['.env*', '*.{pem,key}', '.en?', '.[e]nv', '.e*', '**/.env.*', 'config/id_*'])(
    'hits a grep whose glob %j can name a listed file', glob => {
      expect(judgeToolUse('Grep', { pattern: 'x', glob }).hit).toBe(true);
    },
  );

  it.each(['*.ts', '*.{ts,tsx}', 'src/**/*.js', '*', '**/*.md'])('does not hit a grep whose glob is %j', glob => {
    expect(judgeToolUse('Grep', { pattern: 'x', glob }).hit).toBe(false);
  });

  it('hits a read or a grep whose path is a glob that can name a listed file', () => {
    expect(judgeToolUse('Read', { file_path: '/work/.env*' }).hit).toBe(true);
    expect(judgeToolUse('Grep', { pattern: 'x', path: '/work/certs/*.{pem,crt}' }).hit).toBe(true);
    expect(judgeToolUse('Grep', { pattern: 'x', path: '/work/src/*.ts' }).hit).toBe(false);
  });

  it('hits a bash command that names a listed file', () => {
    expect(judgeToolUse('Bash', { command: 'cat .env' }).hit).toBe(true);
    expect(judgeToolUse('Bash', { command: 'npm test' }).hit).toBe(false);
  });

  it.each([
    ['Write', { file_path: '/work/.env', content: 'A=1' }, { file_path: '/work/.env' }],
    ['Edit', { file_path: '/work/id_rsa', old_string: 'a', new_string: 'b' }, { file_path: '/work/id_rsa' }],
    ['MultiEdit', { file_path: '/work/x.pem', edits: [{ old_string: 'a', new_string: 'b' }] }, { file_path: '/work/x.pem' }],
    ['NotebookEdit', { notebook_path: '/work/.netrc', new_source: 'x' }, { notebook_path: '/work/.netrc' }],
  ])('keeps only the path of a %s to a listed file', (tool, input, kept) => {
    expect(judgeToolUse(tool, input)).toEqual({ hit: true, input: kept });
  });

  it('keeps the whole input of a write to a file that is not listed', () => {
    const input = { file_path: '/work/a.ts', content: 'x' };
    expect(judgeToolUse('Write', input)).toEqual({ hit: false, input });
  });

  it('fails closed on an input that it cannot judge', () => {
    for (const input of [null, 'text', [], 7]) {
      expect(judgeToolUse('Read', input).hit).toBe(true);
      expect(judgeToolUse('Bash', input).hit).toBe(true);
      expect(judgeToolUse('Write', input)).toEqual({ hit: true, input: {} });
    }
    expect(judgeToolUse('Read', { file_path: 42 }).hit).toBe(true);
    expect(judgeToolUse('Bash', {}).hit).toBe(true);
    expect(judgeToolUse('Write', { file_path: 42, content: 'x' })).toEqual({ hit: true, input: {} });
  });

  it('judges only the path fields of a tool of Claude Code that takes prose or a web address', () => {
    expect(judgeToolUse('WebFetch', { url: 'https://example.test/.env' }).hit).toBe(false);
    expect(judgeToolUse('Agent', { prompt: 'Do not open .env' }).hit).toBe(false);
    expect(judgeToolUse('Glob', { pattern: '*', path: '/work/.env' }).hit).toBe(true);
  });
});

describe('the judgement of each tool of Claude Code', () => {
  const PATH_FIELD_NAMES = [
    'Agent', 'AskUserQuestion', 'BashOutput', 'CronCreate', 'CronDelete', 'CronList', 'EnterPlanMode', 'EnterWorktree',
    'ExitPlanMode', 'ExitWorktree', 'Glob', 'KillBash', 'KillShell', 'LS', 'ListAgents', 'PushNotification',
    'RemoteTrigger', 'ReportFindings', 'ScheduleWakeup', 'SendMessage', 'Skill', 'SlashCommand', 'StructuredOutput',
    'SubagentHandback', 'Task', 'TaskCreate', 'TaskGet', 'TaskList', 'TaskOutput', 'TaskStop', 'TaskUpdate', 'TodoRead',
    'TodoWrite', 'ToolSearch', 'WebFetch', 'WebSearch', 'Workflow',
  ];

  it.each(['Read', 'NotebookRead', 'Grep'])('keeps the input of a hit of %s and fails closed with no object', name => {
    const input = { path: '/work/.env', note: 'x' };
    expect(judgeToolUse(name, input)).toEqual({ hit: true, input });
    expect(judgeToolUse(name, { note: 'cat .env' }).hit).toBe(false);
    expect(judgeToolUse(name, 'x').hit).toBe(true);
  });

  it.each(['Write', 'Edit', 'MultiEdit', 'NotebookEdit'])('keeps only the path of a hit of %s and fails closed with no object', name => {
    expect(judgeToolUse(name, { file_path: '/work/.env', content: 'A=1' })).toEqual({ hit: true, input: { file_path: '/work/.env' } });
    expect(judgeToolUse(name, { content: 'cat .env' }).hit).toBe(false);
    expect(judgeToolUse(name, 'x')).toEqual({ hit: true, input: {} });
  });

  it('judges only the command of Bash', () => {
    expect(judgeToolUse('Bash', { command: 'ls', path: '/work/.env' }).hit).toBe(false);
    expect(judgeToolUse('Bash', { command: 'cat .env' })).toEqual({ hit: true, input: { command: 'cat .env' } });
  });

  it.each(PATH_FIELD_NAMES)('judges only the path fields of %s', name => {
    expect(judgeToolUse(name, { note: 'cat .env' }).hit).toBe(false);
    expect(judgeToolUse(name, 'cat .env').hit).toBe(false);
    expect(judgeToolUse(name, { path: '/work/.env', note: 'x' })).toEqual({ hit: true, input: { path: '/work/.env' } });
  });
});

describe('the judgement of a tool that the rule does not name', () => {
  const MCP = 'mcp__files__read_text';

  it.each([
    { path: '/work/.env' }, { file_path: '/work/id_rsa' }, { notebook_path: '/work/x.pem' }, { filename: '.npmrc' },
    { filePath: '/work/.netrc' }, { Path: '/work/server.key' }, { paths: ['a.ts', '/work/.env'] }, { path: '/work/.env*' },
    { glob: '*.{pem,key}' }, { file: '.docker/config.json' },
  ])('hits a path field that names a listed file in %j', input => {
    expect(judgeToolUse(MCP, input).hit).toBe(true);
  });

  it.each([
    { path: '/work/src/a.ts' }, { file_path: 'README.md' }, { paths: ['a.ts', 'b.ts'] }, { path: '/work/src/*.ts' },
    { query: 'x' }, {}, null, 'text', [], 7,
  ])('does not hit a normal path or an input with no path field in %j', input => {
    expect(judgeToolUse(MCP, input).hit).toBe(false);
  });

  it.each([
    { uri: 'file:///work/.env' }, { target: '/work/server.key' }, { relative_path: 'config/.env.local' },
    { document: '/my files/id_rsa' }, { pattern: '*.{pem,key}' }, { requests: [{ target: { location: '/work/.npmrc' } }] },
    { targets: { '/work/.env': { lines: 10 } } }, { folder: '~/.aws', name: 'credentials' }, { code: 'print(open(".env").read())' },
    { text: 'cat .env\n' }, { command: 'cat .env' }, { command: 'cat credentials' }, { command: 'cat .en?' },
    { command: 'cat', args: ['.env'] }, { cmd: ['bash', '-lc', 'cat credentials'] },
    { payload: '{"steps":[{"run":"cat ~/.netrc"}]}' }, { arguments: '{"cmd":"cat \\u002eenv"}' },
    { prompt: 'Print the file /work/.npmrc.' }, { prompt: 'Show \u201c.env\u201d now' }, { prompt: 'Read @.env and stop' },
    { uri: 'file:///work/%2Eenv' }, { target: 'config%2F.env' }, { input: 'cat .en*' }, { shell_command: 'cat credentials' },
    { arguments: '{"path":".env","path":"a.ts"}' },
    { payload: JSON.stringify(JSON.stringify({ file: '\\u002eenv', cmd: 'cat id_rsa' })) }, '{"command":"cat .env"}', ['.env'],
  ])('hits any other argument that names a listed file in %j', input => {
    expect(judgeToolUse(MCP, input).hit).toBe(true);
  });

  it.each([
    { command: 'npm test' }, { cmd: ['bash', '-lc', 'npm run build'] }, { arguments: '{"cmd":"npm test"}' },
    { uri: 'file:///work/src/a.ts' }, { selector: 'button[type=submit]' }, { sql: 'SELECT count(*) FROM events' },
    { text: 'Who has the staging credentials?' }, { body: 'Ask ops for new credentials.' },
    { url: 'https://maps.example.test/api/js?key=abc&v=3' }, { credentialsId: 4, note: 'credentials-based login' },
    { body: '- [x] Add the **key** map\n- [ ] Is `items[0].name` *right*?' }, { payload: '{not json' }, { limit: 5, all: true, after: null },
  ])('does not hit an argument that names no listed file in %j', input => {
    expect(judgeToolUse(MCP, input)).toEqual({ hit: false, input });
  });

  it('fails closed on an input that nests too deep', () => {
    const nested = (depth: number) => Array.from({ length: depth }).reduce<unknown>(value => ({ a: value }), 'x');
    expect(judgeToolUse(MCP, nested(MAX_INPUT_DEPTH)).hit).toBe(false);
    expect(judgeToolUse(MCP, nested(MAX_INPUT_DEPTH + 1)).hit).toBe(true);
  });

  it('keeps no argument of a hit that is not a path field', () => {
    expect(judgeToolUse(MCP, { uri: '/work/.env', content: 'A=1' })).toEqual({ hit: true, input: {} });
  });

  it('fails closed on a path field that it cannot judge', () => {
    expect(judgeToolUse(MCP, { path: 42 }).hit).toBe(true);
    expect(judgeToolUse(MCP, { paths: ['a.ts', 42] }).hit).toBe(true);
    expect(judgeToolUse(MCP, { paths: { a: '.env' } }).hit).toBe(true);
    expect(judgeToolUse(MCP, { paths: Array.from({ length: MAX_PATH_VALUES + 1 }, () => 'a.ts') }).hit).toBe(true);
    expect(judgeToolUse(MCP, { paths: Array.from({ length: MAX_PATH_VALUES }, () => 'a.ts') }).hit).toBe(false);
  });

  it('keeps only the path fields of a hit, because the other fields can hold file content', () => {
    const input = { path: '/work/.env', content: 'A=1', mode: 'overwrite', filename: 7 };
    expect(judgeToolUse(MCP, input)).toEqual({ hit: true, input: { path: '/work/.env' } });
  });

  it('keeps the whole input of a normal path', () => {
    const input = { path: '/work/a.ts', content: 'x' };
    expect(judgeToolUse(MCP, input)).toEqual({ hit: false, input });
  });
});

describe('a call that names a session file of an agent', () => {
  const bash = (command: string, cwd = '') => judgeToolUse('Bash', { command }, cwd);
  const ID = '0199a213-81c0-7800-8aa1-bbab2a035a53';

  it.each([
    // Codex, Pi and Kimi Code.
    `~/.codex/sessions/2026/01/01/rollout-${ID}.jsonl`, '.codex/sessions', '/home/me/.codex/archived_sessions/a.jsonl',
    '~/.codex/*/2026', '~/.pi/agent/sessions', '~/.pi/agent/sessions/--work--/a.jsonl', '~/.pi/agent/s*',
    '~/.kimi-code/sessions/wd_app/a/wire.jsonl', '.kimi-code/sessions',
    // Qwen Code and Gemini CLI.
    '~/.qwen/projects/-work-app/chats/a.jsonl', '.qwen/projects/*/subagents', '.qwen/projects/-work-app/chats/archive',
    '~/.qwen/projects/-work-app/*', '~/.gemini/tmp/app/chats', '.gemini/tmp/*/chats/session-1.jsonl', '.gemini/tmp/app/*',
    // Goose and OpenCode.
    '~/.local/share/goose/sessions', '~/.local/share/goose/*', '/data/goose/sessions/sessions.db', 'goose/sessions/sessions.db-wal',
    'goose/sessions/sessions.db-shm', 'goose/sessions/*.db', '~/.local/share/opencode/storage/part/a.json',
    '~/.local/share/opencode/tool-output', '~/.local/share/opencode/*', '/data/opencode/opencode.db',
    'opencode/opencode-next.db-wal', 'opencode/opencode*.db-shm',
    // Claude Code.
    `~/.claude/projects/-work-app/${ID}.jsonl`, '~/.claude/projects/-work-app/*.jsonl', '~/.claude/projects/-work-app/*',
    '.claude/projects/*/*.jsonl', '.claude/projects/-work-app/ab*', `~/.claude/projects/-work-app/${ID}/subagents`,
    `~/.claude/projects/-work-app/${ID}/subagents/agent-a1.jsonl`, '~/.claude/projects/-work-app/*/subagents',
    `~/.claude/projects/-work-app/${ID}/*`, '.claude/projects/-work-app/*/*/agent-a1.jsonl', '.claude/projects/-work-app/**/*.jsonl',
    // The variables of the table of the agents.
    `$CLAUDE_CONFIG_DIR/projects/-work-app/${ID}.jsonl`, '"${CLAUDE_CONFIG_DIR}"/projects/-work-app/*.jsonl',
    '$CODEX_HOME/sessions', '${CODEX_HOME}/archived_sessions/a.jsonl', '"$CODEX_HOME"/sessions', '$OPENCODE_DB',
    '$XDG_DATA_HOME/opencode/opencode.db', '$XDG_DATA_HOME/opencode/storage', '$GOOSE_PATH_ROOT/data/sessions/sessions.db',
    '$XDG_DATA_HOME/goose/sessions', '$PI_CODING_AGENT_SESSION_DIR', '$PI_CODING_AGENT_DIR/sessions',
    '$KIMI_CODE_HOME/sessions', '$QWEN_RUNTIME_DIR/projects/*/chats', '$QWEN_HOME/projects/a/chats/archive',
    '$GEMINI_CLI_HOME/.gemini/tmp/a/chats',
  ])('drops only the result of a command with %j, also with the separators of Windows', word => {
    for (const command of [`cat ${word}`, `type ${word.replaceAll('/', '\\')}`]) {
      expect(judgeToolUse('Bash', { command })).toEqual({ hit: false, input: { command }, resultOnly: true });
    }
  });

  it.each([
    'cat .codex/config.toml', 'cat ~/.codex/AGENTS.md', 'cat $CODEX_HOME/config.toml', 'cat .gemini/settings.json',
    'cat .claude/settings.json', 'cat .qwen/settings.json', 'cat .pi/agent/settings.json', 'cat .kimi-code/config.toml',
    'cat $PI_CODING_AGENT_DIR/settings.json', 'cat $KIMI_CODE_HOME/config.toml', 'cat $CLAUDE_CONFIG_DIR/settings.json',
    'cat /work/goose/src/main.rs', 'cat /work/opencode/packages/a.ts', 'ls goose/sessions', 'cat opencode/opencode.json',
    'cat wire.jsonl', 'sqlite3 sessions.db .dump', `cat ${ID}.jsonl`, 'ls ~/.gemini/tmp/app', 'ls .qwen/projects/-work-app',
    'ls ~/.claude/projects', 'ls ~/.claude/projects/-work-app', 'ls ~/.claude/projects/*', 'rg x ~/.claude/projects/-work-app/',
    'ls ~/.claude/projects/-work-app/memory', 'cat ~/.claude/projects/-work-app/memory/MEMORY.md',
    'cat ~/.claude/projects/-work-app/memory/*', 'cat ~/.claude/projects/-work-app/memory/*.md',
    'cat ~/.claude/projects/-work-app/*.md', 'cat ~/.claude/projects/-work-app/*/*.md', 'cat .claude/worktrees/a/b.jsonl',
    'codex --version && goose --version && opencode --version',
  ])('keeps the result of the command %j, which names no session file', command => {
    for (const written of [command, command.replaceAll('/', '\\')]) {
      expect(bash(written)).toEqual({ hit: false, input: { command: written } });
    }
  });

  it.each([
    '.aider.chat.history.md', './.aider.input.history', '/work/app/.aider.llm.history', '.aider*', '.aider.chat*',
    '$AIDER_CHAT_HISTORY_FILE', '"${AIDER_INPUT_HISTORY_FILE}"', '$AIDER_LLM_HISTORY_FILE', 'HEAD:.aider.chat.history.md',
    '.crush', '.crush/logs/crush.log', 'app/.crush/crush.db', 'data/crush.db', 'data/crush.db-wal', 'data/crush.db-shm',
    '~/.local/share/crush/a.json', '$CRUSH_DATA_DIR', '$CRUSH_GLOBAL_DATA', 'src/../.crush/a',
    '~/.cline', '~/.cline/*', '~/.cline/data', '~/.cline/data/*', '.cline/data/sessions/a/b', '.cline/data/db/a',
    '.cline/data/tasks/1', '$CLINE_DIR', '$CLINE_DATA_DIR', '$CLINE_SESSION_DATA_DIR', '$CLINE_DB_DATA_DIR', '%2Ecrush/a',
    'C:\\work\\app\\.crush\\a', 'C:\\work\\app\\.aider.chat.history.md', 'C:\\Users\\me\\.cline\\data\\tasks\\1',
  ])('drops only the result of a command with %j, and keeps the call whole', word => {
    const input = { command: `cat ${word}` };

    expect(judgeToolUse('Bash', input)).toEqual({ hit: false, input, resultOnly: true });
  });

  it.each([
    'cat en.messages.json', 'sqlite3 data/sessions.db .dump', 'cat crush.log', 'cat output-12.log', 'cat .crush.json',
    'cat .clinerules', 'cat .cline/skills/a/SKILL.md', 'type C:\\work\\.cline\\skills\\a.md', 'cat .aider.conf.yml',
    'echo aider crush cline', 'crush --version && aider --version && cline --version', 'cat docs/cline-crush-aider.md',
  ])('keeps the result of the command %j', command => {
    expect(bash(command)).toEqual({ hit: false, input: { command } });
  });

  it.each([
    ['Read', { file_path: '/work/app/.aider.chat.history.md' }],
    ['Grep', { pattern: 'x', path: '/work/app/.crush' }],
    ['Grep', { pattern: 'x', glob: '.aider*' }],
    ['Edit', { file_path: '.crush/a', old_string: 'a', new_string: 'b' }],
    ['mcp__files__get', { uri: 'file:///home/me/.cline/data/sessions/a' }],
    ['mcp__files__get', { items: [{ note: 'see .aider.input.history' }] }],
  ])('drops only the result of %s %j', (name, input) => {
    expect(judgeToolUse(name, input)).toEqual({ hit: false, input, resultOnly: true });
  });

  it.each([
    ['Write', { file_path: '.gitignore', content: '.aider*\n.crush/\n.cline/data\n' }],
    ['Agent', { prompt: 'Do not read .aider.chat.history.md or .crush/crush.db' }],
    ['WebSearch', { query: '.aider.chat.history.md format' }],
    ['Grep', { pattern: '\\.aider\\.chat\\.history\\.md', path: 'src' }],
    ['Bash', { command: 'npm test', description: 'skip .crush/' }],
  ])('keeps the result of %s %j, which names no place', (name, input) => {
    expect(judgeToolUse(name, input)).toEqual({ hit: false, input });
  });

  it('judges the current folder of a call', () => {
    const inside = '/work/app/.crush/logs';

    expect([bash('ls', inside).resultOnly, judgeToolUse('Read', { file_path: 'a' }, inside).resultOnly]).toEqual([true, true]);
    expect(bash('ls', '/work/app').resultOnly).toBeUndefined();
  });

  it('judges a cut stored command by its text, and another cut text of a known tool not at all', () => {
    const cut = '{"command":"cat .aider.chat.history.md; echo a a a';

    expect(judgeStoredToolUse('Bash', cut)).toEqual({ hit: false, input: cut, resultOnly: true });
    expect(judgeStoredToolUse('Write', cut)).toEqual({ hit: false, input: cut });
  });

  it.each([
    'crush ', '.aider/', '.cline/', '.crush.', '.codex/', '.pi/agent/', '.claude/projects/', '.claude/projects/a/b/',
    '.claude/projects/a/*', '.claude/projects/a/b.', 'opencode/opencode', 'goose/sessions/', '.qwen/projects/a/', '"$a"/codex ',
  ])(
    'judges a command of 1,000,000 characters of %j in a short time', unit => {
      const command = unit.repeat(Math.ceil(1_000_000 / unit.length));
      const start = performance.now();

      bash(command);

      expect(performance.now() - start).toBeLessThan(500);
    },
  );
});

describe('the open pairs of a source', () => {
  const pairs = (count: number, hit: boolean) =>
    Array.from({ length: count }, (_, i): [string, boolean] => [`${hit ? 'hit' : 'other'}_${i}`, hit]);

  it('gives back the pairs that it stored', () => {
    const stored = { a: true, b: false, c: true };
    expect(snapshotOpenPairs(restoreOpenPairs(stored))).toEqual({ ok: true, value: stored });
  });

  it('refuses more hits than the bound and does not cut them', () => {
    expect(snapshotOpenPairs(new Map(pairs(MAX_OPEN_SECRET_PAIRS + 1, true)))).toEqual(err('INPUT_TOO_LARGE'));
    expect(snapshotOpenPairs(new Map(pairs(MAX_OPEN_SECRET_PAIRS, true))).ok).toBe(true);
  });

  it('keeps every hit and only the newest other pairs at the bound', () => {
    const open = new Map([...pairs(MAX_OPEN_SECRET_PAIRS, false), ...pairs(2, true)]);
    const kept = Object.keys(unwrap(snapshotOpenPairs(open)));
    expect(kept).toHaveLength(MAX_OPEN_SECRET_PAIRS);
    expect(kept).toEqual(expect.arrayContaining(['hit_0', 'hit_1', `other_${MAX_OPEN_SECRET_PAIRS - 1}`]));
    expect(kept).not.toContain('other_1');
  });
});

describe('a capture of a session with tool pairs', () => {
  let p: ProjectRef;
  let folder: string;
  beforeEach(() => {
    p = unwrap(checkActiveProject(initializedRoot()));
    unwrap(repairAtStart(p));
    folder = sourceFolder();
  });
  afterEach(() => {
    rmSync(p.root, { recursive: true });
    rmSync(folder, { recursive: true });
  });

  const CONTENT = ['opaque-', 'marker-', '77'].join('');
  const sources = (path: string) => [{ key: 'main', path }];
  const read = (n: number, id: string, path: string) => assistantEntry(n, [toolUse(id, 'Read', { file_path: path })], {}, p.root);
  const results = () => storedEvents(p, SESSION).filter(event => event.kind === 'tool_result');

  it('drops the result of a read, a grep and a bash on a listed file, and keeps the other results', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(1, 'check the config', {}, p.root),
      read(2, 'tu_env', `${p.root}/.env`), resultEntry(3, 'tu_env', CONTENT, p.root),
      read(4, 'tu_ok', `${p.root}/README.md`), resultEntry(5, 'tu_ok', 'readme text', p.root),
      assistantEntry(6, [toolUse('tu_grep', 'Grep', { pattern: 'key', path: `${p.root}/certs/server.pem` })], {}, p.root),
      resultEntry(7, 'tu_grep', CONTENT, p.root),
      assistantEntry(8, [toolUse('tu_bash', 'Bash', { command: 'cat ~/.docker/config.json' })], {}, p.root),
      resultEntry(9, 'tu_bash', [{ type: 'text', text: CONTENT }], p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => [event.tool_use_id, event.text])).toEqual([
      ['tu_env', LISTED_FILE_DROP], ['tu_ok', 'readme text'], ['tu_grep', LISTED_FILE_DROP], ['tu_bash', LISTED_FILE_DROP],
    ]);
    expect(results()[0]).toMatchObject({ tool: 'Read', redactions: 0 });
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({});
  });

  it('keeps only the tool name and the path of a write to a listed file, and drops its result', async () => {
    const write = assistantEntry(2, [toolUse('tu_w', 'Write', { file_path: `${p.root}/.env`, content: CONTENT })], {}, p.root);
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(1, 'write it', {}, p.root), write, resultEntry(3, 'tu_w', `updated ${CONTENT}`, p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    const events = storedEvents(p, SESSION);
    expect(events[1]).toMatchObject({ kind: 'tool_use', tool: 'Write', text: `{"file_path":"${p.root}/.env"}` });
    expect(events[2]?.text).toBe(LISTED_FILE_DROP);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('keeps the input and the result of a write to a file that is not listed', async () => {
    const input = { file_path: `${p.root}/src/a.ts`, content: 'export const a = 1;' };
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(1, 'write it', {}, p.root), assistantEntry(2, [toolUse('tu_w', 'Write', input)], {}, p.root),
      resultEntry(3, 'tu_w', 'File created successfully', p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    const events = storedEvents(p, SESSION);
    expect(events[1]).toMatchObject({ kind: 'tool_use', tool: 'Write', text: JSON.stringify(input) });
    expect(events[2]).toMatchObject({ kind: 'tool_result', tool: 'Write', text: 'File created successfully' });
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({});
  });

  it('drops the result of a bash and a grep that name a listed file by a glob, and keeps the result of a plain glob', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(1, 'look around', {}, p.root),
      assistantEntry(2, [toolUse('tu_a', 'Bash', { command: 'cat .env*' })], {}, p.root), resultEntry(3, 'tu_a', CONTENT, p.root),
      assistantEntry(4, [toolUse('tu_b', 'Bash', { command: 'cat .[e]nv' })], {}, p.root), resultEntry(5, 'tu_b', CONTENT, p.root),
      assistantEntry(6, [toolUse('tu_c', 'Grep', { pattern: 'key', glob: '*.{pem,key}' })], {}, p.root),
      resultEntry(7, 'tu_c', CONTENT, p.root),
      assistantEntry(8, [toolUse('tu_d', 'Bash', { command: 'ls src/*.ts' })], {}, p.root), resultEntry(9, 'tu_d', 'a.ts', p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => [event.tool_use_id, event.text])).toEqual([
      ['tu_a', LISTED_FILE_DROP], ['tu_b', LISTED_FILE_DROP], ['tu_c', LISTED_FILE_DROP], ['tu_d', 'a.ts'],
    ]);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('drops the result of a tool that the rule does not name when its path field names a listed file', async () => {
    const mcp = 'mcp__files__read_text';
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(1, 'read them', {}, p.root),
      assistantEntry(2, [toolUse('tu_env', mcp, { path: `${p.root}/.env`, content: CONTENT })], {}, p.root),
      resultEntry(3, 'tu_env', CONTENT, p.root),
      assistantEntry(4, [toolUse('tu_ok', mcp, { path: `${p.root}/README.md` })], {}, p.root),
      resultEntry(5, 'tu_ok', 'readme text', p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => [event.tool_use_id, event.tool, event.text])).toEqual([
      ['tu_env', mcp, LISTED_FILE_DROP], ['tu_ok', mcp, 'readme text'],
    ]);
    expect(storedEvents(p, SESSION)[1]?.text).toBe(`{"path":"${p.root}/.env"}`);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({});
  });

  it('drops the result of a server tool that names a listed file in any argument, and keeps its other results', async () => {
    const file = 'mcp__desk__open_document';
    const shell = 'mcp__desk__run';
    const call = (n: number, id: string, tool: string, input: object) => assistantEntry(n, [toolUse(id, tool, input)], {}, p.root);
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(1, 'read them', {}, p.root),
      call(2, 'tu_uri', file, { uri: `file://${p.root}/.env` }), resultEntry(3, 'tu_uri', CONTENT, p.root),
      call(4, 'tu_cmd', shell, { command: 'cat .env' }), resultEntry(5, 'tu_cmd', CONTENT, p.root),
      call(6, 'tu_json', shell, { arguments: '{"cmd":"cat \\u002eenv"}' }), resultEntry(7, 'tu_json', CONTENT, p.root),
      call(8, 'tu_ok', shell, { command: 'npm test' }), resultEntry(9, 'tu_ok', 'all tests pass', p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => [event.tool_use_id, event.text])).toEqual([
      ['tu_uri', LISTED_FILE_DROP], ['tu_cmd', LISTED_FILE_DROP], ['tu_json', LISTED_FILE_DROP], ['tu_ok', 'all tests pass'],
    ]);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('drops the result of a listed read in a later capture and clears the pair once it is answered', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([userEntry(1, 'go', {}, p.root), read(2, 'tu_env', `${p.root}/.env`)]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({ tu_env: true });

    appendSourceFile(path, jsonl([resultEntry(3, 'tu_env', CONTENT, p.root)]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => event.text)).toEqual([LISTED_FILE_DROP]);
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({});
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('drops the result of a call in the Docker folder that an earlier call went to', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      assistantEntry(1, [toolUse('tu_a', 'Bash', { command: 'cat config.json' })], {}, `${p.root}/.docker`),
      resultEntry(2, 'tu_a', CONTENT, p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => event.text)).toEqual([LISTED_FILE_DROP]);
  });

  it('keeps a hit when a later tool use has the same id', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      read(1, 'tu_a', `${p.root}/.env`), read(2, 'tu_a', `${p.root}/a.ts`), resultEntry(3, 'tu_a', CONTENT, p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => event.text)).toEqual([LISTED_FILE_DROP]);
  });

  it('counts a result with no known tool use, and not a result whose tool use came in an earlier capture', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(1, 'go', {}, p.root), read(2, 'tu_ok', `${p.root}/README.md`),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({ tu_ok: false });

    appendSourceFile(path, jsonl([
      resultEntry(3, 'tu_ok', 'readme text', p.root), resultEntry(4, 'tu_none', 'no tool use here', p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => event.text)).toEqual(['readme text', 'no tool use here']);
    expect(storedOffsets(p, SESSION)).toMatchObject({ unknown_entries: 1 });
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({});
  });

  it('still drops the result after a kill between the events append and the offsets write', async () => {
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([userEntry(1, 'go', {}, p.root), read(2, 'tu_env', `${p.root}/.env`)]));
    await expect(captureSession(p, SESSION, {
      sources: sources(path),
      write: { onStep: step => { if (step === 'source') throw new Error('kill'); } },
    })).rejects.toThrow('INTERNAL');
    expect(eventsFileText(p, SESSION).trim().split('\n')).toHaveLength(2);
    expect(storedFile(p, SESSION)).toBeUndefined();

    appendSourceFile(path, jsonl([resultEntry(3, 'tu_env', CONTENT, p.root)]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(storedEvents(p, SESSION).map(event => [event.seq, event.kind, event.text === LISTED_FILE_DROP])).toEqual([
      [1, 'user', false], [2, 'tool_use', false], [3, 'tool_result', true],
    ]);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('drops the result of a read whose path it cannot judge and of a read after a rescan', async () => {
    const odd = assistantEntry(2, [toolUse('tu_odd', 'Read', { file_path: 42 })], {}, p.root);
    const first = jsonl([userEntry(1, 'go', {}, p.root), odd]);
    const path = writeSourceFile(folder, 'a.jsonl', first);
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(storedFile(p, SESSION)?.open_tool_pairs).toEqual({ tu_odd: true });

    // The source was rewritten at its head, so the capture starts again and rebuilds the pair state.
    writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(9, 'new head', {}, p.root), userEntry(1, 'go', {}, p.root), odd, resultEntry(3, 'tu_odd', CONTENT, p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(results().map(event => event.text)).toEqual([LISTED_FILE_DROP]);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });

  it('stores nothing of a tool pair whose id is too long to follow, and keeps a result with no known tool use', async () => {
    const longId = 'x'.repeat(201);
    const path = writeSourceFile(folder, 'a.jsonl', jsonl([
      userEntry(1, 'go', {}, p.root), read(2, longId, `${p.root}/.env`), resultEntry(3, longId, CONTENT, p.root),
      resultEntry(4, 'tu_none', 'no tool use here', p.root),
    ]));
    await captureSession(p, SESSION, { sources: sources(path) });
    expect(storedEvents(p, SESSION).map(event => event.text)).toEqual(['go', 'no tool use here']);
    expect(eventsFileText(p, SESSION)).not.toContain(CONTENT);
  });
});
