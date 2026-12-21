# Lintcord — Product and Engineering Plan

> Status: planning document. This file describes the proposed product and implementation sequence; it does not imply that any feature has been implemented.

## 1. Product summary

**Lintcord** is a local-first static analysis CLI for Discord.js projects. It checks whether statically visible code appears to use Gateway events or Discord operations without the corresponding configured intents or permissions, and it explains each finding with a source location and evidence.

The intended first command is:

```sh
npx lintcord
```

Example output (illustrative, not a promise that every case can be detected):

```text
✖ Missing Gateway intent: GuildMembers
  src/events/welcome.ts:8  Events.GuildMemberAdd
  Evidence: this event requires the GUILD_MEMBERS Gateway intent.
  Fix: include GatewayIntentBits.GuildMembers in the relevant Client configuration.
  Note: also enable the privileged intent in the Discord Developer Portal.
  Confidence: high

! Required bot permission: ModerateMembers
  src/commands/mute.ts:21  member.timeout(...)
  Evidence: GuildMember.timeout requires the Moderate Members permission.
  Check: confirm the bot's effective permissions in the target guild.
  Confidence: high
```

## 2. Problem and users

### Problems to solve

- A Gateway event is registered but its required intent is absent from the `Client` configuration.
- A bot reads message fields that are gated by the privileged Message Content intent, but that intent is not statically visible in the client configuration.
- A Discord.js method is called that requires a bot permission the developer may not have granted.
- A project requests broad permissions even though the statically detected operations appear to need fewer permissions.
- Developers mistake a code-level requirement for proof that the bot will succeed in a live guild.

### Primary users

- Beginner and intermediate Discord.js developers debugging configuration issues.
- Maintainers who want a reviewable, least-privilege permission footprint.
- Teams that want a deterministic check in local development or CI.

## 3. Product principles

1. **Evidence before assertion.** Every finding must point to the relevant source range and explain the rule that produced it.
2. **Conservative analysis.** Unknown or dynamic code must not be reported as a definite failure. Prefer an explicit `unknown`/`not verified` result over a false positive.
3. **Separate distinct security layers.** Gateway intents, Developer Portal privileged-intent approval/settings, guild-level bot permissions, channel overwrites, and role hierarchy are not interchangeable.
4. **Local-first and read-only.** The default scan must not log in to Discord, make API calls, execute the user's bot, modify source files, or require a bot token.
5. **Least privilege without overclaiming.** Recommend the smallest statically justified permission set only when the project configuration being compared is itself visible and analyzable.
6. **Useful for CI.** Results must be deterministic, have documented exit codes, and support a machine-readable format after the human-readable MVP.

## 4. Technical direction

### Proposed baseline

- Runtime: Node.js; choose and document a supported LTS range when the package is bootstrapped.
- Language: TypeScript.
- Package manager: pnpm.
- Initial Discord.js compatibility target: Discord.js v14.x. Treat any other major as unsupported until it has a dedicated fixture and compatibility test; do not silently claim compatibility.
- Analysis engine: TypeScript Compiler API (`Program`, AST nodes, and `TypeChecker`) rather than regex-only matching.
- Persistence: none for the MVP. SQLite is not needed.
- Distribution: npm CLI package invoked through `npx`/`pnpm dlx`.

The exact dependency versions and Node.js engine range must be selected during repository bootstrap and recorded in `package.json`, the lockfile, and CI. Do not copy version numbers from this planning document.

### Analysis pipeline

1. Resolve the scan root and `tsconfig.json` (allow an explicit `--project` path).
2. Parse the TypeScript configuration and construct a TypeScript `Program` without emitting output.
3. Collect Discord.js client construction sites and event registrations that can be resolved statically.
4. Resolve identifiers and aliases with the type checker where possible.
5. Run intent rules and permission-call rules against the collected program model.
6. Normalize results into a shared diagnostic structure.
7. Render text output; later add JSON and SARIF formatters.

The TypeScript configuration should be respected rather than replaced with a guessed configuration. JavaScript analysis may be supported when the target project's `tsconfig.json` includes JavaScript files with `allowJs`; do not claim that arbitrary unconfigured JavaScript is fully analyzed.

### Suggested internal boundaries

Keep the initial implementation as one package unless the codebase demonstrates a real need for a workspace. Suggested module boundaries:

```text
src/
  cli/                 argument parsing and command entry point
  project/             tsconfig discovery and Program creation
  analysis/             project model and AST traversal helpers
  rules/
    intents/            event-to-intent rules and client configuration checks
    permissions/       Discord.js call-site permission rules
  diagnostics/          shared finding types, confidence and source locations
  formatters/           terminal output (JSON/SARIF later)
  index.ts
```

This is a logical guide, not a requirement to create empty folders before they are needed.

## 5. MVP scope

### P0 — required for the first usable release

#### A. Project discovery and CLI

- `npx lintcord` scans the current project.
- Support `--project <path>` for an explicit tsconfig path.
- Provide `--help` and `--version`.
- Fail clearly when the project cannot be parsed or the TypeScript configuration cannot be loaded.
- Exclude dependency and generated output files according to the resolved TypeScript program; do not recursively parse all of `node_modules`.
- Do not execute project code.

#### B. Gateway intent checks

- Detect common static Discord.js event registrations such as `client.on(...)`, `client.once(...)`, and equivalent supported listener calls.
- Resolve `Events.*` constants and common string event names when they can be identified safely.
- Maintain a versioned event-to-intent rule table with a source reference and tests for every rule.
- Compare detected event usage with the corresponding `Client` constructor's statically resolvable `intents` option.
- Initial high-value cases include member lifecycle events (`guildMemberAdd`, `guildMemberUpdate`, `guildMemberRemove`) and message creation/content access.
- Distinguish the intent needed to receive an event from the privileged intent needed to access particular message payload fields. For example, `messageCreate` requires `GuildMessages`; reading gated message content requires the privileged `MessageContent` intent.
- Report privileged Developer Portal settings as a separate item that cannot be verified from local source code.

#### C. Permission call-site checks

- Resolve supported Discord.js receiver types and method symbols where possible; do not match every property named `timeout`, `ban`, or `edit` indiscriminately.
- Begin with a curated catalogue of high-confidence operations, such as `GuildMember.timeout`, `GuildMember.kick`, `GuildMember.ban`, and other methods only after their requirements have been verified against official API/Discord.js documentation.
- The initial target is approximately 20 rule patterns, but accuracy takes priority over reaching a numeric rule count.
- Each rule must state whether it is unconditional or depends on arguments/context. Do not make an unconditional claim for overloaded methods whose required permission depends on which fields are changed.
- Explain that a permission requirement is not proof that the bot currently has that permission in a server.

#### D. Diagnostics

Every finding should carry:

- Stable rule ID.
- Category (`intent`, `permission`, or `configuration`).
- Severity (`error`, `warning`, or `info`).
- Confidence (`high`, `medium`, or `low`).
- Relative file path and 1-based start/end line and column.
- The event or Discord.js method that triggered the rule.
- The required intent/permission and a short explanation.
- A practical remediation hint.
- A limitation note when a live Discord setting cannot be inspected.

Low-confidence observations should not be presented as definite errors. Consider suppressing them by default or rendering them as informational hints.

#### E. Tests and release hygiene

- Unit tests for each rule's positive and negative cases.
- Fixture projects with realistic imports, aliases, split event files, and multiple `Client` instances.
- Tests for dynamic or unresolved values to prove the analyzer does not produce unjustified definite findings.
- A packed-package smoke test that runs the installed CLI against a fixture project.
- README covering supported versions, limitations, examples, and CI usage.

### Explicitly out of scope for MVP

- Logging in to Discord or validating a live bot token.
- Reading the Developer Portal or checking whether privileged intents are enabled/approved there.
- Inspecting live guild roles, role hierarchy, channel overwrites, or application installation settings.
- Proving the cause of Discord API error `50013` from source code alone.
- Executing the target project, evaluating arbitrary user code, or loading runtime plugins.
- Automatic source-code fixes.
- Database, hosted dashboard, telemetry, or account system.
- Full support for every JavaScript/TypeScript framework or custom Discord.js wrapper.

## 6. Important semantic rules

### Gateway intents are not bot permissions

An intent controls which Gateway event/data classes Discord sends to the application. A bot permission controls what the bot can do in a guild or channel. Do not combine them into a single “permission check”.

### Message Content is payload access, not a separate message event

Do not claim that `MessageContent` is required merely because the bot listens to `messageCreate`. The tool should look for access to fields covered by the privileged intent, and it must explain that source analysis cannot verify the corresponding Developer Portal setting or approval.

### Permission requirements are contextual

For example, a timeout operation maps to `ModerateMembers`, but success can still depend on the bot's effective guild permissions and other Discord-side conditions. Role hierarchy restricts some member/role actions. Channel permission overwrites can change effective channel permissions. A static analyzer cannot infer the full live server state.

### Excess-permission detection needs a visible baseline

Do not report that a bot has “excess permissions” merely because the code uses only a few permissions. The actual granted permissions may live in the Developer Portal invite URL, an external deployment manifest, or the target guild's roles.

For a later release, compare:

1. permissions statically required by recognized code paths; and
2. permissions statically declared in a supported, explicitly documented source (for example, a recognized OAuth2 invite URL/builder configuration).

If either side is dynamic or unavailable, report that the comparison is incomplete instead of guessing. Do not claim to know the bot's effective permissions in a live guild.

## 7. Roadmap

The following is a target sequence for a small initial implementation, not a delivery guarantee.

| Phase | Focus | Exit criteria |
|---|---|---|
| Week 1 — Foundation | Package bootstrap, CLI, tsconfig loading, TypeScript Program, diagnostic model, fixture harness | CLI can load representative TypeScript projects and produce deterministic empty results without modifying them. |
| Week 2 — Intents | Event registration recognition, client intent extraction, curated event-to-intent catalogue | High-value missing-intent rules pass positive, negative, alias, and dynamic-value tests. |
| Week 3 — Permissions | Type-aware method resolution, verified permission catalogue, contextual caveats | Initial high-confidence permission rules work on fixtures without relying on method-name-only regexes. |
| Week 4 — Hardening | Human-readable output, exit codes, documentation, package smoke test, CI | A clean install can run `npx lintcord` on a sample bot repository and report supported findings reproducibly. |

### Post-MVP priorities

1. JSON output for integration with other tools.
2. Detect supported statically declared OAuth2 permission sets and compare them with code-derived requirements.
3. SARIF output for GitHub code scanning and other CI systems.
4. More Discord.js event/method coverage, versioned by Discord.js major.
5. Optional ESLint integration that reuses the same rule catalogue and diagnostic engine.
6. Better support for JS projects and popular bot framework conventions.

## 8. CLI behavior proposal

Initial interface:

```sh
npx lintcord
npx lintcord --project ./tsconfig.json
npx lintcord --help
```

Proposed exit codes:

- `0`: scan completed; no finding at the configured failure threshold.
- `1`: scan completed; at least one finding met the configured failure threshold.
- `2`: usage, project configuration, or analysis setup error.

Do not make warnings fail CI by default unless the behavior is explicitly documented. Add severity/format options only when they are implemented and tested.

## 9. MVP acceptance criteria

The MVP is ready for an initial public release when:

- A user can run it locally without a Discord token or Discord network connection.
- It reads the target project's TypeScript configuration and does not emit or modify project files.
- Each reported finding includes a stable rule ID and an accurate source location.
- The event/intent rules distinguish event subscription from gated message-content access.
- Permission findings identify a documented method-to-permission relationship and clearly state any contextual limitations.
- Dynamic/unresolved cases do not become high-confidence errors.
- Tests cover both detection and non-detection cases for every released rule.
- CLI exit codes and supported compatibility range are documented.
- The package can be installed and invoked from a clean fixture project.

## 10. References

Use official documentation as the source of truth when adding or updating rule mappings. Re-check these links during implementation because Discord and discord.js evolve.

- [Discord Gateway Intents](https://discord.com/developers/docs/events/gateway#gateway-intents)
- [Discord Gateway Events](https://discord.com/developers/docs/events/gateway-events)
- [Discord privileged intents guide](https://discord.com/developers/docs/events/gateway#privileged-intents)
- [Discord permissions](https://discord.com/developers/docs/topics/permissions)
- [discord.js Client documentation](https://discord.js.org/docs/packages/discord.js/14.22.0/Client%3Aclass)
- [discord.js GuildMember documentation](https://discord.js.org/docs/packages/discord.js/main/GuildMember%3AClass)
- [discord.js PermissionFlagsBits](https://discord.js.org/docs/packages/core/main/PermissionFlagsBits%3AVariable)
- [TypeScript Compiler API guide](https://github.com/microsoft/TypeScript/wiki/Using-the-Compiler-API)
- [TypeScript compiler options](https://www.typescriptlang.org/docs/handbook/compiler-options)
- [pnpm workspaces](https://pnpm.io/workspaces/)
