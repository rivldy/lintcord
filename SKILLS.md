---
name: lintcord
description: Audit a Discord.js v14 bot for statically visible Gateway intent and bot-permission requirements, interpret Lintcord findings, and apply or report the smallest safe fixes without using a Discord token.
---

# Lintcord Skill

Use this skill when a Discord.js v14 project needs a static audit of its
Gateway intents or bot permissions: for example, an event handler never
fires, `message.content` is empty, a moderation action fails with a
permission error, or an invite/role permission set needs to be derived
from the code instead of guessed.

Lintcord is local, deterministic, and read-only. It never needs a bot
token, never logs in to Discord, never calls the Discord API, never
executes the target bot, and never modifies the scanned project.

## Before scanning

1. Confirm the target is Discord.js **v14.x** and Node.js **>= 22**.
   Other Discord.js majors are unsupported until they have dedicated
   compatibility tests.
2. Find the project's `tsconfig.json` (or `jsconfig.json` for a
   JavaScript project). Lintcord respects that configuration instead
   of guessing one, and follows project `references` so
   solution-style configs scan their referenced projects. A plain
   JavaScript bot with no config at all is scanned with a built-in
   `allowJs` configuration. A configuration that includes no
   analyzable files is an exit-2 setup error, never a clean scan.
3. Do not ask for or use a Discord token. A token is never required for
   this audit, and source code must not be uploaded anywhere to run it.

## Run the scan

Use whichever installation is available in the project:

```sh
# Installed as a dev dependency
pnpm exec lintcord

# Explicit project configuration
pnpm exec lintcord --project ./tsconfig.json
pnpm exec lintcord --project ./path/to/bot

# From a Lintcord source checkout
pnpm install
pnpm run build
node dist/cli/main.js --project ./path/to/bot
```

Use `--no-color` when capturing output for a log or report. Use
`--format json` when a tool will consume the result: it prints one JSON
document (`schemaVersion`, `summary` counts, structured `diagnostics`
in deterministic order) with no color or progress output. Exit codes:

| Code | Meaning |
| ---- | ------- |
| `0` | Scan completed; no error-severity finding. Warnings may exist. |
| `1` | Scan completed; at least one error-severity finding. |
| `2` | Usage, project-configuration, or analysis-setup error. |

Warnings and info findings do not fail the scan by default. Do not
treat a non-zero warning count as a failed scan.

## Interpret findings

Group findings by rule ID and required intent/permission before acting.
Identical findings are already grouped in the terminal output with every
source location listed.

### Intent findings

- An intent error means the event registration, the associated
  `Client`, and that client's statically visible intents were resolved,
  and the required intent is absent. Fix the specific `Client`
  configuration named by the evidence, not every client in the project.
- `INTENT000` means part of the intents configuration is dynamic or
  unresolved. Inspect it manually; do not report a definite missing
  intent from dynamic code. Client subclasses are resolved through
  their constructor's `super(...)` call, and statically visible
  `intents.push` / `bits.add` mutations before construction are
  followed (discarded `client.options.intents.add/remove` calls are
  no-ops, as in discord.js); reassigned clients/intents and
  unresolvable spreads after `intents` are unknown, never definite
  errors. Registrations through client parameters, factories,
  `bot.client`, and constructor injection are associated with their
  in-project call sites; a client parameter or factory result that
  cannot be associated reports `INTENT000`.
- `messageCreate` alone does not require `MessageContent`. That
  privileged intent is reported only when gated fields such as
  `content`, `embeds`, `attachments`, `components`, or `poll` are read.
- `GuildMembers`, `GuildPresences`, and `MessageContent` are privileged.
  Adding one in code is not enough: it must also be enabled or approved
  in the Discord Developer Portal. Lintcord cannot verify that setting,
  so always report it as a separate manual step.
- Events Discord sends without an intent, such as
  `interactionCreate`, must not be "fixed" by adding unrelated intents.

### Permission findings

Permission warnings state what recognized code requires. They do **not**
prove the bot lacks the permission in a live guild, and they normally
remain after the invite or role is fixed because the code still requires
that permission. Do not chase a zero-warning result.

- Build the invite/role set from the distinct required permissions,
  preferring least privilege. Never recommend `Administrator` as a
  shortcut.
- An "one of A, B" finding is context-dependent. Inspect the call site
  to decide which branch the bot actually exercises; grant both only
  when both contexts are real.
- `ViewChannel` is reported once per scan as the implicit prerequisite
  for guild channel message operations.
- `EmbedLinks` and `AttachFiles` are argument-sensitive. Lintcord
  follows statically resolvable payload builders, spreads, variables,
  conditional returns, and `MessagePayload` for channel sends. A fully
  dynamic payload remains unknown and needs manual inspection.
- Interaction responses such as `interaction.reply(...)` and
  `interaction.editReply(...)` go through the interaction webhook, so
  embeds/files there do not by themselves require the bot role's
  `EmbedLinks`/`AttachFiles` permissions.
- Effective live permission still depends on guild roles, channel
  overwrites, and role hierarchy. A static finding does not prove the
  cause of Discord API error `50013`.

## Apply fixes

1. Make the smallest change supported by the evidence: add the missing
   intent to the associated `Client`, or record the exact permission
   needed in the invite/role configuration the project actually uses.
2. Do not invent a declared permission set. Only compare required
   permissions against an invite URL or builder configuration that is
   statically visible in the project; otherwise say the comparison
   cannot be verified.
3. Re-run Lintcord after code changes. Intent errors should disappear
   when the configuration is fixed; permission warnings are expected to
   remain as the code-derived requirement list.
4. Run the target project's own typecheck/tests when code was changed.
5. Report manual steps separately: Developer Portal privileged intents,
   invite/role changes, channel overwrites, and role hierarchy.

## Report format

Keep the report evidence-based:

```text
Command: <exact Lintcord command>
Result: <findings, files scanned, duration, exit code>
Intent errors: <rule IDs, locations, fix applied or proposed>
Required permissions: <distinct list, with any-of choices explained>
Manual checks: <Developer Portal, invite/role, overwrites, hierarchy>
Unknowns: <dynamic configuration or payloads not statically resolved>
Verification: <re-scan and project tests actually run>
```

Distinguish clearly between what was verified locally, what CI verified,
what was merged, and what was proven against a live bot or guild. Never
present one as another.

## Known limits

- Dynamic intent configuration, dynamically named events, unresolved
  receivers, and fully dynamic message payloads are unknown, not
  definite failures.
- Lintcord cannot inspect Developer Portal settings, live guild roles,
  channel overwrites, role hierarchy, or application installation
  settings.
- There is no JSON/SARIF output, OAuth2 declared-permission comparison,
  or automatic source fix yet. Do not claim those capabilities.
- Only Discord.js v14 is supported.

## Maintaining Lintcord itself

When changing Lintcord rather than scanning another bot, read
`AGENTS.md` first. Every shipped rule needs a stable ID, an official
Discord/Discord.js documentation reference, a severity/confidence
policy, precise source evidence, a remediation hint, and positive,
negative, alias/import-variation, and dynamic/unresolved tests where
applicable. Accuracy and low false-positive rate matter more than rule
count.
