# lintcord

Local-first static analysis CLI for Discord.js projects. Lintcord checks
whether statically visible code appears to use Gateway events or Discord
operations without the corresponding configured intents or permissions,
and explains each finding with a source location and evidence.

> **Status: pre-release.** Project discovery, TypeScript program
> loading, the diagnostic model, the CLI, the Gateway intent rules, and
> the permission call-site rules are in place (see `PLANS.md` for the
> roadmap and `AGENTS.md` for the accuracy rules every rule must
> satisfy).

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
call requires, as warnings (`PERM001`–`PERM027`): for example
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

A permission finding is a code-level requirement, not proof about a
live guild: effective permissions also depend on the bot's roles,
channel overwrites, and role hierarchy, which lintcord cannot inspect
and every finding says so.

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
