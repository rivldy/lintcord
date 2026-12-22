# AGENTS.md — Instructions for Coding Agents

These instructions apply to all work in this repository. Read `SKILLS.md` before implementing or changing product behavior.

## 1. Project mission

Lintcord is a local-first static analysis CLI for Discord.js projects. Its purpose is to find statically supported Gateway intent and bot-permission issues, with precise source evidence and honest limitations.

The product's trust depends on **correct findings, useful explanations, and low false-positive rates**. Do not optimize for the number of rules or findings at the expense of accuracy.

## 2. Before making changes

1. Read `SKILLS.md` and this file.
2. Inspect the existing repository structure, `package.json`, lockfile, TypeScript configuration, tests, and current implementation before proposing changes.
3. Identify the smallest implementation slice that satisfies the requested change.
4. Preserve existing project conventions unless there is a concrete reason to change them.
5. Do not silently expand the MVP or introduce a framework, database, service, or workspace that the task does not require.

If the repository state conflicts with `SKILLS.md`, explain the conflict and prefer the actual tested implementation over outdated guidance. Update `SKILLS.md` when a deliberate product decision changes.

## 3. Non-negotiable product constraints

- The default scan is local, deterministic, and read-only.
- Never require or request a Discord bot token for static analysis.
- Never log in to Discord or make Discord API/network calls during a normal scan.
- Never execute the target bot or evaluate arbitrary project code to discover configuration.
- Never modify the target project's files as part of scanning.
- Do not add SQLite or other persistence unless a separately approved feature genuinely requires it.
- Do not claim to inspect Developer Portal settings, live guild permissions, channel overwrites, or live role hierarchy.
- Do not claim that a particular static finding proves the cause of API error `50013`.

## 4. Technical conventions

### TypeScript analysis

- Use the TypeScript Compiler API for project loading, AST traversal, symbol resolution, and type-aware checks.
- Respect the target project's `tsconfig.json`. Support an explicit project path when the CLI exposes it.
- Prefer `Program` and `TypeChecker` information over text or method-name matching alone.
- Resolve import aliases and property symbols when possible.
- Treat unresolved symbols, computed property names, dynamic imports, unknown wrappers, and runtime-generated configuration as uncertainty—not as proof of a missing intent or permission.
- Do not use `eval`, `new Function`, VM execution, or runtime imports of target application files.
- Do not emit compiled output into the target project.
- Avoid repeatedly constructing Programs or TypeCheckers within a single scan.

### Discord.js compatibility

- The compatibility target is Discord.js v14.x, as documented in `SKILLS.md` and the README.
- Keep Discord.js-specific behavior isolated behind rule metadata and compatibility helpers where useful.
- Verify every event-to-intent or method-to-permission mapping against official Discord/discord.js documentation before shipping it.
- Record the relevant documentation URL in the rule definition or its adjacent documentation.
- Do not assume a permission requirement from a method's English name. Resolve the receiver type and method identity wherever possible.
- Do not copy undocumented behavior from forum posts when official documentation is available.
- Do not claim support for another Discord.js major until it has explicit compatibility tests.

### Dependency and package management

- Use pnpm for package installation, scripts, lockfile changes, and workspace operations.
- Do not mix npm/yarn lockfiles into the repository.
- Keep dependencies minimal. Prefer Node.js built-ins and the TypeScript Compiler API where appropriate.
- Do not add a dependency solely to avoid a small, well-contained helper.
- Pin and maintain versions through the package manifest and lockfile; do not hardcode dependency versions in source code.

## 5. Rule design requirements

Every shipped rule must have:

- A stable unique rule ID (for example, `INTENT001` or `PERM001`).
- A clear name and category.
- A concise explanation of the relevant Discord behavior.
- A documented event-to-intent or method-to-permission mapping.
- A severity and confidence policy.
- A source location that points to the triggering expression or event registration.
- A remediation hint that does not invent the user's project structure.
- Positive tests, negative tests, and uncertainty/dynamic-code tests.

### Confidence policy

Use confidence to communicate what the analyzer actually knows:

- **High:** the event/method identity and relevant configuration were resolved statically, and the rule mapping is direct.
- **Medium:** the operation is recognized, but some relevant configuration or control flow is only partially resolved.
- **Low/unknown:** important information is dynamic or ambiguous. Prefer an informational note or no finding; never promote this to a definite error by default.

Do not call an observation “missing” if the analyzer cannot reliably associate the event or operation with the relevant `Client` configuration.

### Intent rules

- Keep event subscription requirements separate from privileged message-field access requirements.
- `messageCreate` by itself must not cause a `MessageContent` finding. Check for access to fields covered by the privileged intent, such as message content, and explain the distinction.
- A missing `GuildMembers` intent finding must identify the relevant member event and the associated client configuration when both can be resolved.
- A privileged intent being present in `Client` configuration does not prove it is enabled or approved in the Developer Portal. State that limitation separately.
- Track intents required by all recognized usages before proposing any “unused/excess intent” finding.
- If dynamic registrations, plugins, or unresolved files could add uses, do not claim that an intent is definitely unnecessary.

### Permission rules

- Separate the permission required by an API operation from the bot's effective permission state in a live guild.
- Include contextual caveats for channel overwrites, role hierarchy, target roles/members, and method arguments when relevant.
- Be careful with methods whose permission depends on whether the bot is modifying itself, another member, another user's message, or a particular channel resource.
- Do not make a broad method rule if it would incorrectly cover an overload or argument shape with different requirements. Add argument-sensitive analysis or defer the rule.
- A requirement such as `ModerateMembers` for a timeout operation is a code-level requirement, not proof that the bot currently lacks it.

### Least-privilege / excess-permission rules

- Never infer the bot's granted permissions from its code.
- Only compare required permissions with a declared permission set when that set is found in a supported, statically resolvable configuration source.
- If the invite URL/builder or configuration is generated dynamically or configured outside the repository, report “cannot verify” rather than “excess permission”.
- Keep static requested permissions distinct from effective permissions assigned in each guild.

## 6. Diagnostics and CLI behavior

- Use one shared diagnostic model across all rules and output formats.
- Paths should be repository-relative and stable across machines where possible.
- Line and column numbers are 1-based.
- Preserve the original source location; do not point only to an internal helper if the relevant call site is elsewhere.
- Findings must be deterministic in ordering (for example, file path, line, then rule ID).
- Human-readable output should be concise but include enough context to explain why a finding exists and how to investigate it.
- Do not claim a fix is guaranteed to resolve a live Discord failure.
- Keep exit-code behavior aligned with `SKILLS.md` and the README; do not make warnings fail CI by accident.
- If a machine-readable output is added, document its schema and add snapshot/schema tests.

## 7. Testing expectations

For every rule, add at least:

1. A positive fixture that should trigger the finding.
2. A negative fixture that should not trigger it.
3. A fixture with aliases/import variations where applicable.
4. A dynamic or unresolved fixture that demonstrates conservative behavior.
5. A fixture where the required intent/permission is already present.

Also test:

- Multiple `Client` instances with different intent configurations.
- Separate event files and imported configuration constants.
- `Events.*` constants and supported string event names.
- `tsconfig.json` path handling and parse failures.
- Windows and POSIX path normalization where practical.
- No source files are changed and no build artifacts are emitted into the scanned project.
- Running the CLI from a clean package install against a fixture project.

A rule is not complete merely because its positive example passes. False-positive tests are mandatory.

## 8. Security and privacy

- Treat scanned source code and configuration as untrusted input.
- Do not print environment variables, tokens, secrets, or full contents of unrelated files.
- Do not upload source code, diagnostics, or project metadata to any remote service.
- Do not add telemetry or analytics without an explicit product decision and clear user opt-in.
- Avoid following symlinks outside the intended project root unless explicitly designed and documented.
- Handle malformed project files without crashing or writing into the target repository.

## 9. Documentation and change management

- Keep README examples aligned with the implementation and supported Discord.js versions.
- Document unsupported patterns and known analysis limitations instead of hiding them.
- When adding a rule, include its documentation reference and test fixture in the same change.
- When behavior or scope changes, update `SKILLS.md` in the same change.
- Avoid claiming “complete Discord.js support”; describe the specific supported rules and versions.
- Keep changes focused. Do not reformat or rename unrelated files as part of a feature change.

## 10. Completion checklist

Before marking a task complete:

- [ ] The implementation matches the requested scope and `SKILLS.md`.
- [ ] New rules include stable IDs, documentation references, and positive/negative/uncertainty tests.
- [ ] Existing tests and relevant type checks pass.
- [ ] No unexpected source files or generated outputs were modified.
- [ ] CLI output and exit codes match the documented behavior.
- [ ] Limitations and compatibility claims are accurate.
- [ ] `SKILLS.md` and README are updated when product behavior or scope changed.
- [ ] The final report states what changed, tests run, and any remaining limitations.
