# Changelog

## 0.4.4 — 2026-12-22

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
