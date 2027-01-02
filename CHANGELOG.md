# Changelog

## 0.5.0 — 2027-01-02

JavaScript projects are now first-class: a plain JavaScript bot with
no config at all is scanned with a synthesized in-memory `allowJs`
configuration (nothing written to the project), `jsconfig.json` is
respected including via `--project`, and CommonJS and ESModule both
work. Reading `message.content` in an untyped handler reports the
missing MessageContent intent even when the guild message intent is
also missing.

Official GitHub Action (`action.yml`) with optional SARIF upload
for code scanning (issue #39).

Watch mode: `-w/--watch` re-runs the scan on file changes
(issue #37).

`--format sarif` emits SARIF 2.1.0 for GitHub code scanning
(issue #35).

Suppression comments: `lintcord-disable-next-line [RULE...]` and
`lintcord-disable-line` (issue #33).

`--max-warnings <n>` exits 1 when warnings exceed n; `-q/--quiet`
shows errors only (issue #31).

`--invite-url <clientId>` prints a Discord invite URL with the
required permissions integer filled in (issue #29).

Reading `message.content` (or other gated fields) in a handler now
reports the missing MessageContent intent even when the guild message
intent is also missing, closing the untyped-JavaScript gap from
issue #27.

Comparison mode: `--compare <file.json>` drops findings already
satisfied by the installed intents/permissions and reports installed
extras as info (issue #25).

Short flags: `-p` for `--project` and `-f` for `--format`, with the
same validation as the long forms (issue #23).

Text output now ends with a Conclusion panel listing the missing
intents and required permissions deduplicated (any-of alternatives
kept as alternatives, privileged intents flagged), and the
Evidence/Fix/Note/Confidence labels carry distinct colors on a TTY
(issue #21).

`--format json` prints one machine-readable JSON document
(`schemaVersion`, summary counts, structured diagnostics) for CI and
editor integrations; text stays the default, exit codes are unchanged,
and `formatDiagnosticsJson` is exported from the package root
(issue #19).

CLI help now mentions `jsconfig.json` and scanning a plain JavaScript
project with no config, matching the README and actual behavior. The
README documents the programmatic API (`scanProject`,
`formatDiagnostics`, `exitCodeForDiagnostics`) for running the scan
from a build script (issue #17).

## 0.4.6 — 2026-12-31

Crash and performance fix. Resolving a parameter's call sites no
longer recurses until stack overflow on projects where a recursive
helper's callback leads back to the same parameter (0.4.5 errored on
such bots instead of reporting findings). Permission analysis caches
its hot paths (issue #13): a per-file write index replaces the
whole-file walk per send call site, payload and member-options
evaluation is memoized per declaration/callable and use site with a
cycle-guard taint check and a depth cap bounding pathological
nesting, and symbol/type lookups are cached, so scan cost no longer
grows super-linearly on large projects. Findings semantics are
unchanged; memoized results are isolated from mutation by other
uses, and depth-capped results are not cached.

## 0.4.5 — 2026-12-29

Bug-fix release from a full audit of 0.4.4. Intent analysis: `Client`
subclasses (including subclass-of-subclass) now resolve through their
constructor's `super(...)` call instead of reporting false missing
intents; quoted/getter `intents` keys, nested spreads, element-access
`Events["..."]` / `GatewayIntentBits["..."]`, namespace
`Discord.IntentsBitField`, and `IntentsBitField.remove(...)` are
recognized; `intents.push` / `bits.add` mutations before construction are
followed (discarded `client.options.intents.add/remove` calls are
no-ops, as in discord.js itself); reassignments and unresolvable spreads after
`intents` report unknown (`INTENT000`) instead of a definite error.
`MessageContent` detection follows aliases, destructured parameters,
and method handlers, and no longer fires on shadowed locals or plain
writes. Project loading follows `references` (solution-style
tsconfigs), fails with exit 2 when zero analyzable files remain or
`--project` points at a non-tsconfig file or an empty path, ignores
syntax errors in dependency declaration files, and does not count JSON
files as scanned. Permissions: argument-sensitive `GuildMember.edit`,
forum/media thread starter payloads, DM message managers no longer
report guild permissions, payload mutations/reassignments are followed,
numeric thread types and `channel["send"](...)` are recognized, the
catalogue gains crosspost, suppressEmbeds, reaction removal,
startThread, ban/automod fetching, guild vanity/onboarding/welcome/
invite controls, channel clone/positions, voice/stage bulkDelete,
announcement followers, stage instances, stage suppression, and
message-manager react/crosspost, and annotation-only receivers
(`this.channel`, annotated return types, `message.channel`,
`guild.soundboardSounds`) resolve. The formatter never exceeds the
panel width (hard-wrapping long words/URLs, wrapped titles and
locations), sanitizes control characters, measures Unicode display
width, prints "2 info", groups by trigger, and sorts ties
deterministically. `AGENTS.md` is now included in the npm tarball.

A second audit pass before release fixed more false positives and
false negatives in the same version: registrations through client
parameters, factories, `bot.client`, and constructor injection are
associated with their call sites (unresolved ones report
`INTENT000`); barrel re-exports, `require("discord.js").Client`,
plain aliases, and custom event constants resolve; `MessageContent`
reads through helper forwarding, `reaction.message`, and
bulk-delete collections are detected; mutation timing is respected
for intents, payloads, and `GuildMember.edit` options (mutations
after construction/send no longer count, conditional mutations are
unknown, `undefined` fields are absent); destructured/aliased
methods such as `send.call(channel, ...)` keep their receiver;
DM/guild union sends name only the permissions that union can need;
`--help`/`--version` no longer swallow unknown arguments and a
repeated `--project` is a usage error; project references and file
deduplication use real paths (symlink aliases no longer recurse or
double-report), references must point at a tsconfig, and deeply
nested files fail with an error naming the file; the formatter
sanitizes non-finite API options; and the package exports a
`require` condition so CommonJS consumers on Node >= 22.12 can load
the programmatic API.

## 0.4.4 — 2026-12-27

Retired the completed roadmap document and replaced it with
`SKILLS.md`, an agent skill for running Lintcord, interpreting intent
and permission findings, applying least-privilege fixes, and reporting
manual Developer Portal / live-guild checks honestly. `AGENTS.md`,
README, and source comments now point at `SKILLS.md`, which is
also included in the published npm tarball.
The README now opens with the positioning against manual intent
and permission calculators: they require knowing the answer up
front, Lintcord derives it from your source.

## 0.4.3 — 2026-12-22

Payload-builder detection for channel sends: `EmbedLinks` (`PERM028`)
and `AttachFiles` (`PERM029`) are now reported when the payload comes
from a statically resolvable builder — local/imported functions, arrow
functions, object and class methods, spreads, variables holding a
builder result, conditional returns, payloads passed through a builder
parameter, and discord.js `MessagePayload`. Later spreads and
properties override earlier ones. Dynamic payloads remain unknown, and
interaction responses remain excluded.

## 0.4.2 — 2026-12-22

Permission coverage from a live-bot scan: `EmbedLinks` (`PERM028`) and
`AttachFiles` (`PERM029`) from statically visible `embeds`/`files`
message options, `ReadMessageHistory` (`PERM030`) from message-history
fetching, the implicit `ViewChannel` prerequisite (`PERM031`, once per
scan), `message.reply(...)`, and sends through `TextBasedChannel` /
`GuildTextBasedChannel` / `SendableChannels` aliases. Also a scan-speed
fix: calls whose method name can never produce a finding no longer pay
for TypeChecker resolution.

## 0.4.1 — 2026-12-22

Terminal output redesign: summary line first (with files scanned and
scan time), each distinct finding as a rounded panel sized to the
terminal, identical findings grouped with every location listed,
aligned Evidence/Fix/Note/Confidence labels, colors on a TTY (disabled
by `--no-color`/`NO_COLOR`, never in pipes or CI), a "Scanning…"
indicator on a TTY, and shorter evidence/fix/note text.

## 0.4.0 — 2026-12-22

Week 4 hardening: summary line in text output, package metadata and
LICENSE for publication, clean-install package smoke test, and complete
README documentation (usage, exit codes, rule catalogue, limitations).

## 0.3.0 — 2026-12-22

Permission call-site rules (`PERM001`–`PERM027`): type-aware receiver
resolution with a verified method-to-permission catalogue and
contextual caveats.

## 0.2.0 — 2026-12-22

Gateway intent rules (`INTENT000`–`INTENT019`): event registrations are
resolved to their specific `Client` configuration across files and
aliases; dynamic configurations are reported as unknown, never as
definite failures.

## 0.1.0 — 2026-12-22

Foundation: pnpm package bootstrap, CLI (`--project`/`--help`/`--version`),
tsconfig discovery and TypeScript `Program` loading, diagnostic model,
text formatter, and fixture test harness.
