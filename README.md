# lintcord

Local-first static analysis CLI for Discord.js projects. Lintcord checks
whether statically visible code appears to use Gateway events or Discord
operations without the corresponding configured intents or permissions,
and explains each finding with a source location and evidence.

Intent and permission calculators ask you to tick the boxes
yourself — which means you already need to know the answer. Lintcord
reads it from your code instead. Point it at a Discord.js project and
it statically traces the Gateway events you listen to and the Discord
operations you call, then reports the intents and bot permissions that
code requires, each finding pinned to the source line that caused it.
No token, no login, no running your bot: just your source, checked
locally before a missing intent silently drops your events or a
missing permission surfaces as a `50013` in production.

> **Status: MVP.** Project discovery, TypeScript program loading, the
> diagnostic model, the CLI, the Gateway intent rules, and the
> permission call-site rules are in place. See [`SKILLS.md`](SKILLS.md)
> for the agent workflow for running and interpreting a scan, and
> [`AGENTS.md`](AGENTS.md) for the accuracy rules every rule must
> satisfy.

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

Run it in your bot project — no token, no Discord connection:

```sh
npx lintcord
npx lintcord --project ./tsconfig.json
npx lintcord --help
```

Or install it as a dev dependency (`pnpm add -D lintcord`) and run
`pnpm exec lintcord`, including in CI.

Example output:

```text
1 finding  ✖ 1 error · 12 files scanned · 1.8s

╭── ✖ [INTENT001] Missing Gateway intent: GuildMembers ────────────────────────────────╮
│ src/index.ts:5:1  guildMemberAdd                                                     │
│                                                                                      │
│ Evidence:   Discord only delivers the guildMemberAdd event to apps that identify     │
│             with the GuildMembers intent, and this Client's statically visible       │
│             intents do not include it. Reference:                                    │
│             https://discord.com/developers/docs/events/gateway#list-of-intents and   │
│             https://discord.com/developers/docs/events/gateway#privileged-intents    │
│ Fix:        Include GatewayIntentBits.GuildMembers in this Client's intents option.  │
│ Note:       Privileged intent: also enable it in the Discord Developer Portal (not   │
│             verifiable from source).                                                 │
│ Confidence: high                                                                     │
╰──────────────────────────────────────────────────────────────────────────────────────╯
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

Each distinct finding is a panel sized to your terminal (clamped to
60–100 columns), with a summary line first (including files scanned
and scan time); identical findings are grouped into one panel listing
every location. Colors appear only on a terminal and can be disabled
with `--no-color` or the `NO_COLOR` environment variable.

## Intent rules

Lintcord resolves each `client.on(...)` / `client.once(...)` registration
to the specific `new Client(...)` it belongs to — across files, import
aliases, imported intent constants, and multiple clients — and compares
the event against that client's statically visible `intents`:

| Rule | Checks |
| ---- | ------ |
| `INTENT000` | Info: a client's intents could not be verified statically (dynamic configuration). Never an error. |
| `INTENT001` | Member events (`guildMemberAdd`/`Remove`/`Update`) without the privileged `GuildMembers` intent. |
| `INTENT002` | Message events without `GuildMessages` or `DirectMessages`. |
| `INTENT003` | Reading `message.content`/`embeds`/`attachments`/`components`/`poll` in a handler without the privileged `MessageContent` intent (warning; Discord's DM/mention/own-message exceptions are noted). Listening to `messageCreate` alone never triggers this. |
| `INTENT004`–`INTENT019` | The remaining documented event-to-intent mappings: guilds/channels/threads, moderation, expressions, integrations, webhooks, invites, voice states, presences (privileged), reactions, typing, scheduled events, auto-moderation, polls, channel pins, and bulk message deletion. Guild/DM event pairs accept either variant, so a DM-only bot is not flagged for missing guild intents. |

Events Discord sends without any intent (`interactionCreate`,
`clientReady`, `error`, ...) never produce findings. Dynamic event
names and unresolvable client configurations are reported as unknown,
not as definite failures. A privileged intent present in code does not
prove it is enabled in the Developer Portal, and findings say so.

## Permission rules

Lintcord also reports the bot permission each recognized Discord.js
call requires, as warnings (`PERM001`–`PERM031`): for example
`member.timeout(...)` needs `ModerateMembers`, `member.kick(...)` needs
`KickMembers`, deleting another user's message needs `ManageMessages`,
and sending in a guild channel needs `SendMessages` (threads need
`SendMessagesInThreads`; DMs need neither).

The receiver's class must resolve to a discord.js class through the
TypeChecker (or an explicit type annotation imported from discord.js),
so a method that merely shares a name on an unrelated object is never
reported. Context-dependent requirements — deleting the bot's own
message, changing its own nickname, creating expressions or scheduled
events versus managing other people's — are reported at medium
confidence with the caveat spelled out.

Message payloads are argument-sensitive: sending `embeds` needs
`EmbedLinks`, attaching `files` needs `AttachFiles`, fetching message
history needs `ReadMessageHistory`, and guild channel message
operations also report the implicit `ViewChannel` prerequisite once per
scan. Statically resolvable payload builders are followed for channel
sends — local and imported functions, arrow functions, object and class
methods, spreads, variables holding a builder result, conditional
returns, payloads passed through a builder parameter, and discord.js
`MessagePayload` — with later spreads/properties overriding earlier
ones, so `{ ...reportPayload(), embeds: [] }` does not report
`EmbedLinks`. Fully dynamic payloads stay unknown. `message.reply(...)`
and sends through `TextBasedChannel` / `GuildTextBasedChannel` aliases
are recognized too. Interaction responses (`interaction.reply` and
friends) go through the interaction webhook and need none of these,
even when they spread the same builder payload.

A permission finding is a code-level requirement, not proof about a
live guild: effective permissions also depend on the bot's roles,
channel overwrites, and role hierarchy, which lintcord cannot inspect
and every finding says so.

## Limitations

- Static analysis only sees statically visible code. Dynamic intent
  configuration, dynamically named events, and unresolved receivers are
  reported as unknown (or not at all), never as definite failures.
- Lintcord cannot inspect Developer Portal privileged-intent settings,
  live guild permissions, channel overwrites, or role hierarchy. A
  finding is a code-level requirement, not proof about a live guild,
  and not proof of the cause of a Discord API `50013` error.
- JavaScript projects are analyzed when the project's `tsconfig.json`
  includes the JavaScript files with `allowJs`. Arbitrary unconfigured
  JavaScript is not claimed to be fully analyzed.
- Only Discord.js v14 is supported. Other majors are unsupported until
  they have dedicated compatibility tests.

## Development

```sh
pnpm install
pnpm run build
pnpm run typecheck
pnpm test
pnpm run smoke
node dist/cli/main.js --project test/fixtures/basic-bot
```

Tests use the Node.js built-in test runner against fixture projects in
`test/fixtures/`. The smoke test packs the package, installs the tarball
into a clean sample-bot project, and runs the installed binary against
it (it needs network access for the install step, like a first
`npx lintcord` run).
