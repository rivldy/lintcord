![Lintcord](https://github.com/user-attachments/assets/55631f90-8e39-4c12-9fbd-1ffc516676f2)

# Lintcord

[![npm version](https://img.shields.io/npm/v/lintcord.svg)](https://www.npmjs.com/package/lintcord)
[![npm downloads](https://img.shields.io/npm/dm/lintcord.svg)](https://www.npmjs.com/package/lintcord)
[![CI](https://github.com/rivldy/lintcord/actions/workflows/ci.yml/badge.svg)](https://github.com/rivldy/lintcord/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/node-%3E%3D22-brightgreen.svg)](https://nodejs.org)

**Find the Discord intents and permissions your bot actually needs — by reading your code.**

Ever had a bot that silently ignores events, or crashes with a `50013 Missing Permissions` error in production? That usually means a missing Gateway intent or bot permission. The usual fix is an online calculator where you tick boxes yourself — which means you already need to know the answer.

Lintcord reads the answer from your source code instead. Point it at your Discord.js project and it reports the intents and permissions your code requires, each finding pinned to the exact line that caused it, with a plain explanation and how to fix it.

No token. No login. No running your bot. The scan is local and read-only.

## Quick Start

Run this inside your bot project:

```sh
npx lintcord
```

That's it. Lintcord finds your `tsconfig.json`, scans your code, and prints what it finds. For example:

```text
1 finding  1 error - 12 files scanned - 1.8s

[INTENT001] Missing Gateway intent: GuildMembers
  src/index.ts:5:1  guildMemberAdd

  Evidence:   Discord only delivers the guildMemberAdd event to apps
              that identify with the GuildMembers intent, and this
              Client's intents do not include it.
  Fix:        Include GatewayIntentBits.GuildMembers in this
              Client's intents option.
  Note:       Privileged intent: also enable it in the Discord
              Developer Portal.
  Confidence: high
```

To use it regularly, install it as a dev dependency:

```sh
pnpm add -D lintcord   # or: npm install -D lintcord
pnpm exec lintcord     # or: npx lintcord
```

## What It Checks

**Gateway intents.** Lintcord follows every `client.on(...)` registration back to the `Client` it belongs to and checks the event against that client's configured intents — including the privileged `GuildMembers`, `GuildPresences`, and `MessageContent` intents. Listening to `messageCreate` is fine on its own; reading `message.content` is what needs `MessageContent`, and Lintcord knows the difference.

**Bot permissions.** Lintcord reports the permission each Discord.js call in your code requires: `member.timeout(...)` needs `ModerateMembers`, sending embeds needs `EmbedLinks`, attaching files needs `AttachFiles`, and so on. Methods that merely share a name on unrelated objects are never reported, and interaction replies — which go through a webhook and need no bot permissions — are correctly left alone.

## Why You Can Trust It

- **Local and read-only.** Lintcord never asks for your bot token, never logs in to Discord, never calls the Discord API, never executes your bot, and never modifies your files.
- **Evidence, not guesses.** Every finding carries a rule ID, the source location, an explanation, and a confidence level.
- **Honest about uncertainty.** Dynamic or unresolved code is reported as unknown, never as a definite failure. If Lintcord cannot verify something statically, it says so.
- **Honest about limits.** Static analysis cannot see your Developer Portal settings, live server roles, channel overwrites, or role hierarchy — and every finding says so instead of pretending otherwise.

## Usage

```sh
lintcord                          # scan the nearest tsconfig/jsconfig project
lintcord --project ./tsconfig.json
lintcord --project ./packages/bot   # or -p ./packages/bot
lintcord --no-color
lintcord --format json            # machine-readable output for CI (or -f json)
lintcord --compare installed.json # diff against installed intents/permissions
lintcord --invite-url <clientId>  # invite URL with required permissions
lintcord --help
```

`--project` accepts a `tsconfig.json` or `jsconfig.json` path, or a directory containing one. Without it, Lintcord uses the nearest `tsconfig.json` or `jsconfig.json` at or above the current directory, and follows project references. A plain JavaScript bot with no config at all is scanned with a built-in `allowJs` configuration, including `message.content` detection in untyped handlers.

Exit codes, handy for CI:

| Code | Meaning |
| ---- | ------- |
| `0` | Scan completed; no error-severity findings. |
| `1` | Scan completed; at least one error-severity finding. |
| `2` | Usage, project configuration, or analysis setup error. |

Warnings and info findings do not fail the scan by default; `--max-warnings <n>` makes excess warnings exit `1`, and `-q/--quiet` shows errors only.

`--compare installed.json` diffs findings against what you already installed (`{"intents": ["Guilds", ...], "permissions": ["ViewChannel", ...]}` or a permission bitfield integer): satisfied findings disappear, installed extras are reported as info, so a clean scan means your configuration is exact.

`--format json` prints one JSON document instead of the panels: a `schemaVersion`, a `summary` with finding/error/warning/info counts and files scanned, and the structured `diagnostics` array in the same deterministic order. Exit codes are unchanged, and JSON mode never emits color or progress output.

## Programmatic API

Lintcord can also run from your own build script, so the scan happens automatically when you compile:

```js
import { scanProject, formatDiagnostics, exitCodeForDiagnostics } from "lintcord";

const result = scanProject({ cwd: process.cwd() });
console.log(formatDiagnostics(result.diagnostics, {
  sourceFileCount: result.sourceFileCount,
}));
process.exitCode = exitCodeForDiagnostics(result.diagnostics);
```

`scanProject` is synchronous and returns structured `diagnostics` if you want to process findings yourself. It throws `ProjectLoadError` when the project cannot be loaded, the programmatic equivalent of exit code `2`. Both `import` and `require` work.

## GitHub Action

Run Lintcord in CI with one step, and optionally upload SARIF to code scanning:

```yaml
name: Lintcord
on: [push, pull_request]
permissions:
  contents: read
  security-events: write
jobs:
  lintcord:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: rivldy/lintcord@v0.5.0
        with:
          project: .
          format: sarif
          sarif-file: lintcord.sarif
      - uses: github/codeql-action/upload-sarif@v3
        if: always()
        with:
          sarif_file: lintcord.sarif
```

## Requirements

- **Discord.js v14** projects. Other majors are not supported yet.
- **Node.js 22 or newer.**
- A `tsconfig.json` describing your project. JavaScript projects work too: a `jsconfig.json` is respected, and a plain JavaScript bot with no config at all is scanned with a built-in `allowJs` configuration.

Intentional exceptions can be silenced per line: `// lintcord-disable-next-line PERM028`, or without rule IDs to silence every rule on that line (`lintcord-disable-line` applies to its own line).

## Limitations

Lintcord only sees statically visible code. Dynamic intent configuration, dynamically named events, and unresolved receivers are reported as unknown or not at all — never as definite failures. A permission finding states what your code requires; it is not proof of what your bot currently has in a live server, and not proof of the cause of a Discord API `50013` error.

## Documentation

- [SKILLS.md](SKILLS.md) — how to run Lintcord and interpret its findings, including for AI coding agents.
- [AGENTS.md](AGENTS.md) — the accuracy rules every Lintcord rule must satisfy.
- [CHANGELOG.md](CHANGELOG.md) — what changed in each release.

## Development

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
```

## License

[MIT](LICENSE) © Akbar Rivaldy
