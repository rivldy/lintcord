# UI-UX.md — Guide for enhancing and polishing Lintcord's CLI user experience

This file gives a future AI agent clear, project-specific instructions for
enhancing and polishing Lintcord's CLI so its quality and interaction style
closely match a well-known CLI library.

## Purpose and scope

Improve how Lintcord presents itself on the terminal: command structure,
help output, flags and defaults, progress and status output, errors,
confirmations, exit behavior, and terminal formatting. Do not change the
analysis engine, rule set, diagnostic model, or Discord.js compatibility
logic unless a UI change is inseparable from it and the change is approved
separately.

This guide is scoped to the root-level CLI in `src/cli/` (`main.ts`,
`args.ts`), the formatter in `src/formatters/text.ts`, and related output
paths. It is not a license to rewrite the analyzer, add persistence, add a
database, or introduce network behavior.

## Reference CLI library

No specific reference CLI library was named in the project documentation
(`AGENTS.md`, `SKILLS.md`, `README.md`) or task instructions. This is an
informed choice: because no reference was provided, this guide uses **ESLint**
as the usability and interaction benchmark.

ESLint is a suitable benchmark because:

- It is a well-known, widely used Node.js CLI in the same static-analysis /
  linting domain as Lintcord.
- It is written in JavaScript/TypeScript for Node.js, matching Lintcord's
  ecosystem (`node >= 22`, TypeScript, `tsconfig.json`-driven).
- Its terminal conventions (color on TTY only, deterministic output,
  clear exit codes, concise help, actionable per-rule findings with
  file:line:col locations) align closely with Lintcord's existing design.

Emulate ESLint's interaction and presentation qualities:

- Discoverable, consistent help with `--help` and a short usage line.
- Color only when output is a TTY and `NO_COLOR` is not set; `--no-color`
  to force it off.
- Deterministic ordering and stable output so CI logs and snapshots are
  reproducible.
- Clear per-finding locations (`path:line:column`) plus explanation and
  remediation, never just a rule ID.
- Exit codes: 0 = clean (warnings allowed), 1 = errors found, 2 = usage /
  configuration error.
- Non-interactive and script-friendly output; no spinners or progress in
  pipes/CI.
- Terminal-width handling that never produces lines wider than the panel
  width.
- Meaning does not depend on color alone (severity symbols and text labels
  carry meaning).

Treat ESLint as inspiration for usability and interaction patterns only. Do
not copy its branding, logos, command names, or proprietary text.

## Read and obey the project's own instructions first

Before any change, a future AI agent must read, in order:

1. `AGENTS.md`
2. `SKILLS.md`
3. `README.md`

Then follow all applicable instructions in those files. In particular:

- Default scan is local, deterministic, read-only. No Discord token, no
  Discord API/network calls, no executing the target bot, no modifying the
  scanned project.
- Use pnpm for package management; keep dependencies minimal.
- Keep Discord.js v14 compatibility; do not claim support for other majors.
- Keep one shared diagnostic model across all rules and output formats.
- Paths repository-relative, line/column 1-based, deterministic ordering
  (file path, line, rule ID).
- Warnings and info must not fail CI by accident; exit codes stay aligned
  with `SKILLS.md`/`README.md`.
- Do not add telemetry or analytics.
- Do not invent commands, behavior, dependencies, or repository facts.

## Process: understand the current CLI before proposing changes

Follow this checklist before suggesting or making any UI/UX change:

- [ ] Read `src/cli/args.ts` and note the exact CLI surface: `lintcord`,
      `--project <path>`, `--no-color`, `-h/--help`, `-v/--version`.
      Confirm what `--project` accepts (`tsconfig.json` / `jsconfig.json`
      path or directory) against `HELP_TEXT`.
- [ ] Read `src/cli/main.ts` and note exit-code handling, the TTY-only
      `Scanning…` spinner on stderr, color detection (`stdout.isTTY`,
      `NO_COLOR`), and width from `process.stdout.columns`.
- [ ] Read `src/project/loadProject.ts` and note that `--project` accepts
      `tsconfig.json` or `jsconfig.json`, that a plain JavaScript project
      with no config is scanned with a synthesized `allowJs` config, and
      that no-config / no-analyzable-file cases are exit-2 setup errors.
- [ ] Read `src/formatters/text.ts` and note the panel format, severity
      symbols (`✖`/`⚠`/`ℹ`), severity colors, `Evidence:`/`Fix:`/`Note:`/
      `Confidence:` fields, width clamp (60–100), and sanitized text
      handling.
- [ ] Read `src/diagnostics/types.ts` and note the shared diagnostic model,
      `compareDiagnostics`/`sortDiagnostics` ordering, and
      `exitCodeForDiagnostics` policy.
- [ ] Run `pnpm exec lintcord --help`, `pnpm exec lintcord --version`,
      and a scan against a fixture project; capture exact help text, exit
      codes, and output formatting.
- [ ] Review `test/*.test.mjs` and `test/fixtures/` to see what CLI
      behavior is already tested (exit codes, help text, formatting,
      `--no-color`, `--project`, parse failures).
- [ ] Confirm no source files are changed and no build artifacts are
      emitted into scanned projects as a result of any UI change.

Only after these steps should you propose a concrete change, and the
proposal should state the smallest slice that satisfies the request.

## Concrete UI/UX guidance

### Consistent command structure

- Keep the command surface minimal and stable: `lintcord`, `lintcord
  --project <path>`, `lintcord --no-color`, `lintcord --help`, `lintcord
  --version`. Do not add subcommands, aliases, or option combinations
  without a clear product reason and tests.
- Accept `--project` as a `tsconfig.json` or `jsconfig.json` path, or a
  directory containing one (or a plain JavaScript project with no config),
  matching the existing behavior documented in `SKILLS.md` and the README.
- Preserve the existing flag parsing rule: `--help`/`--version` wins only
  after all arguments are validated, so `--help --bogus` is a usage error,
  not help.
- `--project` may only be given once; it requires a non-empty path
  argument.

### Discoverable help

- `lintcord --help` / `-h` prints the exact help text to stdout and exits
  0; do not gate it behind a scan or project load.
- Help must include usage, options, the exit-code table, and a one-line
  statement that the scan is local and read-only (no token, no login, no
  API calls).
- Keep `HELP_TEXT` in `src/cli/args.ts` as the single source of truth for
  the help text; any addition to flags must be reflected there and in the
  README usage section.
- The `--project` help line mentions `jsconfig.json` and scanning a plain
  JavaScript project with no config, so help, README, and behavior agree.
  Keep them in sync when project discovery changes.
- Do not duplicate help content across multiple places in a way that can
  drift.

### Clear flags and defaults

- Default project path: nearest `tsconfig.json` or `jsconfig.json` at or
  above the current directory, following project references. Document this
  default in help and README. A plain JavaScript bot with no config is
  scanned with a built-in `allowJs` configuration instead of failing
  setup.
- `--project` accepts a `tsconfig.json` or `jsconfig.json` path, or a
  directory containing one. Document this in help and README.
- `--no-color` disables color; color is also disabled automatically when
  output is not a terminal or `NO_COLOR` is set. Never force color in
  pipes, CI logs, or redirected output.
- Color detection: `process.stdout.isTTY === true && process.env.NO_COLOR
  === undefined`, overridable by `--no-color`.
- Defaults must be obvious and stated in help/README; never change a
  default without updating documentation and tests.

### Useful progress and status output

- The `Scanning…` spinner is stderr-only and TTY-only; it must never
  appear in pipes, CI logs, or captured output. Keep `startSpinner()` as
  implemented.
- Summary header comes first, before panels, so the result is visible
  before scrolling: `N finding(s) [N error] [N warning] [N info] · N
  file(s) scanned · Nms`.
- Do not add spinners, animations, or progress bars for non-interactive
  use. If progress is added for long scans, keep it TTY-only, erasable,
  and off by default in CI.
- Do not print tokens, secrets, environment variables, or full contents of
  unrelated files.

### Actionable errors

- Usage errors (`UsageError`) print `lintcord: <message>\n\n<HELP_TEXT>`
  to stderr and exit 2.
- `ProjectLoadError` prints `lintcord: <message>` to stderr and exits 2.
- Unexpected errors print `lintcord: <message>` to stderr and exit 2;
  `--version` must never crash (it falls back to `0.0.0`).
- Every finding panel includes: severity symbol + rule ID + message +
  count, locations (`path:line:column` plus trigger), and fields
  `Evidence:`/`Fix:`/`Note:`/`Confidence:` when present.
- `Fix:` must be a practical next step that does not invent the user's
  project structure. `Note:` states what static analysis cannot verify
  (e.g., Developer Portal privileged-intent setting) as a separate manual
  step.
- Never present low/unknown confidence as a definite error. Do not claim a
  fix is guaranteed to resolve a live Discord failure.
- Color must not be the only carrier of meaning: severity symbols and text
  labels (`error`/`warning`/`info`) must be present even without color.

### Safe confirmations

- Lintcord is read-only and never modifies the scanned project, so there
  are currently no destructive operations requiring confirmation. If any
  future change introduces a write or a fix-apply path, require an
  explicit opt-in flag (never on by default), confirm on TTY, skip
  confirmation in non-interactive/CI unless explicitly allowed, and state
  the behavior in help.

### Sensible exit behavior

- Exit 0: scan completed, no error-severity findings (warnings may exist).
- Exit 1: scan completed, at least one error-severity finding.
- Exit 2: usage, project-configuration, or analysis-setup error.
- Warnings and info findings do not fail the scan by default; do not treat
  a non-zero warning count as failure.
- Deterministic output ordering: file path, start line, start column,
  end line, end column, severity, rule ID, then remaining fields. The same
  project must always produce byte-identical output ordering.

### Polished terminal formatting

- Keep one shared diagnostic model across all rules and output formats
  (`src/diagnostics/types.ts`).
- Panels: severity-colored border and title, locations, then aligned
  `Evidence:`/`Fix:`/`Note:`/`Confidence:` fields. Identical findings
  collapse into one panel listing every location.
- Width clamped to 60–100 columns; no line exceeds the panel width; URLs
  and long paths hard-wrap.
- `displayWidth` accounts for East Asian wide/fullwidth and emoji (count
  2), combining marks/variation selectors/ZWJ (count 0), everything else
  (count 1); ANSI escapes are stripped before measurement.
- `sanitizeText` strips C0/C1 control characters (except tab/newline) and
  collapses tabs/newlines to single spaces, so untrusted paths/triggers
  cannot inject ANSI escapes or move the cursor.
- Colors only on TTY without `NO_COLOR`; panels remain readable without
  color.
- Summary line is bold; panel title uses the severity symbol; locations are
  dimmed; field labels are dimmed and padded to `LABEL_WIDTH` (11,
  "Confidence:").

## Programmatic API

- The CLI is not the only public surface. `scanProject` (exported from the
  package root, usable via both `import` and `require`) is a public API:
  it is synchronous, returns a structured `ScanResult` (`rootDir`,
  `configPath`, `sourceFileCount`, `diagnostics`), and throws
  `ProjectLoadError` for setup problems, the programmatic equivalent of
  exit code 2.
- `formatDiagnostics` and `exitCodeForDiagnostics` are exported alongside
  it so build scripts can render the same output and apply the same
  exit-code policy as the CLI.
- A UI/UX change must not silently break this API: keep exported names,
  result fields, and diagnostic shape stable, or treat the change as a
  breaking change that needs explicit approval and a version bump.
- The API is documented in the README alongside the CLI usage, so users
  who want the scan to run automatically at build time can find it. Keep
  that section in sync with the exports.

## Accessibility and usability considerations

- Color-independent meaning: every severity must be identifiable by symbol
  and text, not color alone.
- Terminal-width handling: respect `process.stdout.columns`, clamp 60–100,
  never overflow; fall back to 88 when width is unavailable or invalid.
- Non-interactive and scripted use: use `--no-color` for logs/reports;
  keep stderr for the spinner only; stdout for scan results; exit codes
  suitable for CI.
- Avoid unnecessary output: no telemetry, no branding banners on every
  run, no full-file contents, no secrets.
- Keep output concise but include enough context to explain why a finding
  exists and how to investigate it.

## Rules to preserve functionality and compatibility

- Do not modify source code, configuration, tests, or other files beyond
  the agreed UI/UX slice.
- Do not add a framework, database, service, or workspace the task does not
  require.
- Do not add SQLite or other persistence unless separately approved.
- Do not add a dependency solely to avoid a small, well-contained helper.
- Do not claim to inspect Developer Portal settings, live guild permissions,
  channel overwrites, or role hierarchy; do not claim a finding proves the
  cause of Discord API error `50013`.
- Do not claim support for another Discord.js major until it has explicit
  compatibility tests.
- Keep README examples aligned with the implementation and supported
  Discord.js versions.
- When behavior or scope changes, update `SKILLS.md` in the same change.
- Keep changes focused; do not reformat or rename unrelated files as part
  of a UI/UX change.

## Validation expectations

For every UI/UX change, validate with:

- [ ] Existing tests pass: `pnpm test` (build + `node --test
      test/*.test.mjs`).
- [ ] Typecheck passes: `pnpm run typecheck`.
- [ ] Help output unchanged or intentionally updated in both
      `src/cli/args.ts` (`HELP_TEXT`) and the README usage section.
- [ ] Exit codes verified for `--help` (0), `--version` (0), clean scan
      (0), scan with errors (1), and usage/config errors (2).
- [ ] `--no-color` produces identical output minus ANSI escapes; `NO_COLOR`
      and non-TTY output also disable color.
- [ ] Command examples run against a fixture project and produce
      deterministic output.
- [ ] No source files changed in scanned projects; no build artifacts
      emitted into scanned projects.
- [ ] Terminal width edge cases: very narrow (clamp to 60), very wide
      (clamp to 100), and unavailable width (default 88).
- [ ] Snapshot/schema tests for any machine-readable output added, with its
      schema documented.

Report completion concisely:

- What changed (files and behavior).
- Tests run and results.
- Any remaining limitations.
- Confirmation that `AGENTS.md`, `SKILLS.md`, and README were obeyed and
  updated only when product behavior/scope changed.
