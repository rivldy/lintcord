export class UsageError extends Error {
  override readonly name = "UsageError";
}

export type OutputFormat = "text" | "json" | "sarif";

export type CliAction =
  | {
      kind: "scan";
      projectPath?: string;
      color?: boolean;
      format?: OutputFormat;
      comparePath?: string;
      inviteClientId?: string;
      maxWarnings?: number;
      quiet?: boolean;
      watch?: boolean;
    }
  | { kind: "help" }
  | { kind: "version" };

export const HELP_TEXT = `lintcord — static analysis for Discord.js projects

Usage:
  lintcord [--project <path>] [--format <text|json>] [--no-color]
  lintcord --help
  lintcord --version

Options:
  -p, --project <path>
                    Path to a tsconfig.json or jsconfig.json file, or a
                    directory containing one. Defaults to the nearest
                    tsconfig.json or jsconfig.json at or above the current
                    directory. A plain JavaScript project with no config
                    is scanned with a built-in allowJs configuration.
  -f, --format <format>
                    Output format: text (default), json, or sarif. JSON prints one
                    machine-readable document with a summary and the
                    structured diagnostics; exit codes are unchanged.
  --compare <path>  JSON file with installed intents/permissions; findings
                    already satisfied are dropped, extras reported as info.
  --invite-url <id> Also print an invite URL for this client ID with the
                    required permissions integer filled in.
  --max-warnings <n>
                    Exit 1 when warnings exceed n (default: unlimited).
  -q, --quiet       Show errors only.
  -w, --watch       Re-run on file changes (text format only).
  --no-color        Disable colored output. Colors are also disabled
                    automatically when output is not a terminal or the
                    NO_COLOR environment variable is set.
  -h, --help        Show this help.
  -v, --version     Show the lintcord version.

The scan is local and read-only. It never asks for a Discord bot token,
never logs in to Discord, and never executes or modifies your project.

Exit codes:
  0  Scan completed; no error-severity findings.
  1  Scan completed; at least one error-severity finding.
  2  Usage, project configuration, or analysis setup error.
`;

export function parseArgs(argv: readonly string[]): CliAction {
  let projectPath: string | undefined;
  let color: boolean | undefined;
  let format: OutputFormat | undefined;
  let comparePath: string | undefined;
  let inviteClientId: string | undefined;
  let maxWarnings: number | undefined;
  let quiet: boolean | undefined;
  let watch: boolean | undefined;
  // The first --help/--version wins, but only after every argument has
  // been validated: `--help --bogus` is a usage error, not help.
  let special: "help" | "version" | undefined;

  const setFormat = (value: string): void => {
    if (format !== undefined) {
      throw new UsageError("--format may only be given once.");
    }
    if (value !== "text" && value !== "json" && value !== "sarif") {
      throw new UsageError(
        `--format must be "text", "json", or "sarif", got "${value}".`,
      );
    }
    format = value;
  };

  const setProjectPath = (value: string): void => {
    if (projectPath !== undefined) {
      throw new UsageError("--project may only be given once.");
    }
    projectPath = value;
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index] as string;

    if (arg === "--help" || arg === "-h") {
      special ??= "help";
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      special ??= "version";
      continue;
    }
    if (arg === "--project" || arg === "-p") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        throw new UsageError("--project requires a path argument.");
      }
      setProjectPath(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--project=") || arg.startsWith("-p=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (value.length === 0) {
        throw new UsageError("--project requires a path argument.");
      }
      setProjectPath(value);
      continue;
    }
    if (arg === "--format" || arg === "-f") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        throw new UsageError("--format requires a value: text, json, or sarif.");
      }
      setFormat(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--format=") || arg.startsWith("-f=")) {
      const value = arg.slice(arg.indexOf("=") + 1);
      if (value.length === 0) {
        throw new UsageError("--format requires a value: text, json, or sarif.");
      }
      setFormat(value);
      continue;
    }
    if (arg === "--compare" || arg.startsWith("--compare=")) {
      const value = arg === "--compare" ? argv[index + 1] : arg.slice("--compare=".length);
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        throw new UsageError("--compare requires a path argument.");
      }
      if (comparePath !== undefined) {
        throw new UsageError("--compare may only be given once.");
      }
      comparePath = value;
      if (arg === "--compare") index += 1;
      continue;
    }
    if (arg === "--invite-url" || arg.startsWith("--invite-url=")) {
      const value = arg === "--invite-url" ? argv[index + 1] : arg.slice("--invite-url=".length);
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new UsageError("--invite-url requires a numeric client ID.");
      }
      if (inviteClientId !== undefined) {
        throw new UsageError("--invite-url may only be given once.");
      }
      inviteClientId = value;
      if (arg === "--invite-url") index += 1;
      continue;
    }
    if (arg === "--max-warnings" || arg.startsWith("--max-warnings=")) {
      const value = arg === "--max-warnings" ? argv[index + 1] : arg.slice("--max-warnings=".length);
      if (value === undefined || !/^\d+$/.test(value)) {
        throw new UsageError("--max-warnings requires a non-negative integer.");
      }
      if (maxWarnings !== undefined) {
        throw new UsageError("--max-warnings may only be given once.");
      }
      maxWarnings = Number(value);
      if (arg === "--max-warnings") index += 1;
      continue;
    }
    if (arg === "--quiet" || arg === "-q") {
      quiet = true;
      continue;
    }
    if (arg === "--watch" || arg === "-w") {
      watch = true;
      continue;
    }
    if (arg === "--no-color") {
      color = false;
      continue;
    }
    throw new UsageError(`Unknown argument: ${arg}`);
  }

  if (watch === true && format !== undefined && format !== "text") {
    throw new UsageError("--watch only supports the text format.");
  }
  if (special !== undefined) {
    return { kind: special };
  }
  return {
    kind: "scan",
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(color !== undefined ? { color } : {}),
    ...(format !== undefined ? { format } : {}),
    ...(comparePath !== undefined ? { comparePath } : {}),
    ...(inviteClientId !== undefined ? { inviteClientId } : {}),
    ...(maxWarnings !== undefined ? { maxWarnings } : {}),
    ...(quiet !== undefined ? { quiet } : {}),
    ...(watch !== undefined ? { watch } : {}),
  };
}
