# lintcord

Local-first static analysis CLI for Discord.js projects. Lintcord checks
whether statically visible code appears to use Gateway events or Discord
operations without the corresponding configured intents or permissions,
and explains each finding with a source location and evidence.

> **Status: pre-release foundation.** Project discovery, TypeScript
> program loading, the diagnostic model, and the CLI are in place, but no
> intent or permission rules ship yet — a successful scan currently
> reports `No findings.` See `PLANS.md` for the roadmap and `AGENTS.md`
> for the accuracy rules every future rule must satisfy.

## Principles

- **Local and read-only.** The scan never asks for a Discord bot token,
  never logs in to Discord, never makes Discord API calls, never executes
  your bot, and never modifies your files.
- **Evidence before assertion.** Every finding will carry a stable rule
  ID, a source location, an explanation, and a confidence level.
- **Conservative.** Dynamic or unresolved code is reported as unknown,
  never as a definite failure.
- **Honest limits.** Static analysis cannot inspect Developer Portal
  privileged-intent settings, live guild permissions, channel overwrites,
  or role hierarchy, and lintcord will say so instead of guessing.

## Compatibility

- Discord.js **v14.x** is the initial compatibility target. Other majors
  are unsupported until they have dedicated compatibility tests.
- Node.js **>= 22**.
- Analysis uses the TypeScript Compiler API (`Program`/`TypeChecker`)
  against your project's own `tsconfig.json`. The bundled TypeScript
  dependency is pinned to the 6.x line because the TypeScript 7 native
  compiler exposes a different API surface.

## Usage

Once published, the intended interface is:

```sh
npx lintcord
npx lintcord --project ./tsconfig.json
npx lintcord --help
```

`--project` accepts a `tsconfig.json` path or a directory containing one.
Without it, lintcord uses the nearest `tsconfig.json` at or above the
current directory.

Exit codes:

| Code | Meaning |
| ---- | ------- |
| `0` | Scan completed; no error-severity findings. |
| `1` | Scan completed; at least one error-severity finding. |
| `2` | Usage, project configuration, or analysis setup error. |

Warnings and info findings do not fail the scan by default.

## Development

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
node dist/cli/main.js --project test/fixtures/basic-bot
```

Tests use the Node.js built-in test runner against fixture projects in
`test/fixtures/`.
