export class UsageError extends Error {
  override readonly name = "UsageError";
}

export type CliAction =
  | { kind: "scan"; projectPath?: string; color?: boolean }
  | { kind: "help" }
  | { kind: "version" };

export const HELP_TEXT = `lintcord — static analysis for Discord.js projects

Usage:
  lintcord [--project <path>] [--no-color]
  lintcord --help
  lintcord --version

Options:
  --project <path>  Path to a tsconfig.json or jsconfig.json file, or a
                    directory containing one. Defaults to the nearest
                    tsconfig.json or jsconfig.json at or above the current
                    directory. A plain JavaScript project with no config
                    is scanned with a built-in allowJs configuration.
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
  // The first --help/--version wins, but only after every argument has
  // been validated: `--help --bogus` is a usage error, not help.
  let special: "help" | "version" | undefined;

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
    if (arg === "--project") {
      const value = argv[index + 1];
      if (value === undefined || value.length === 0 || value.startsWith("-")) {
        throw new UsageError("--project requires a path argument.");
      }
      setProjectPath(value);
      index += 1;
      continue;
    }
    if (arg.startsWith("--project=")) {
      const value = arg.slice("--project=".length);
      if (value.length === 0) {
        throw new UsageError("--project requires a path argument.");
      }
      setProjectPath(value);
      continue;
    }
    if (arg === "--no-color") {
      color = false;
      continue;
    }
    throw new UsageError(`Unknown argument: ${arg}`);
  }

  if (special !== undefined) {
    return { kind: special };
  }
  return {
    kind: "scan",
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(color !== undefined ? { color } : {}),
  };
}
