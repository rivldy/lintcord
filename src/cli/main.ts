#!/usr/bin/env node
import { readFileSync, realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { scanProject } from "../analysis/scan.js";
import { exitCodeForDiagnostics } from "../diagnostics/types.js";
import { formatDiagnostics } from "../formatters/text.js";
import { ProjectLoadError } from "../project/loadProject.js";
import { HELP_TEXT, parseArgs, UsageError } from "./args.js";

function readVersion(): string {
  try {
    const packageJsonUrl = new URL("../../package.json", import.meta.url);
    const parsed: unknown = JSON.parse(readFileSync(packageJsonUrl, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "version" in parsed &&
      typeof parsed.version === "string"
    ) {
      return parsed.version;
    }
  } catch {
    // Fall through to the placeholder below; --version must not crash.
  }
  return "0.0.0";
}

export function main(
  argv: readonly string[] = process.argv.slice(2),
  cwd: string = process.cwd(),
): number {
  try {
    const action = parseArgs(argv);
    switch (action.kind) {
      case "help":
        process.stdout.write(HELP_TEXT);
        return 0;
      case "version":
        process.stdout.write(`${readVersion()}\n`);
        return 0;
      case "scan": {
        const result = scanProject({
          cwd,
          ...(action.projectPath !== undefined
            ? { projectPath: action.projectPath }
            : {}),
        });
        const useColor =
          action.color ??
          (process.stdout.isTTY === true &&
            process.env.NO_COLOR === undefined);
        process.stdout.write(
          formatDiagnostics(result.diagnostics, {
            color: useColor,
            ...(process.stdout.columns !== undefined
              ? { width: process.stdout.columns }
              : {}),
          }),
        );
        return exitCodeForDiagnostics(result.diagnostics);
      }
    }
  } catch (error) {
    if (error instanceof UsageError) {
      process.stderr.write(`lintcord: ${error.message}\n\n${HELP_TEXT}`);
      return 2;
    }
    if (error instanceof ProjectLoadError) {
      process.stderr.write(`lintcord: ${error.message}\n`);
      return 2;
    }
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`lintcord: ${message}\n`);
    return 2;
  }
}

const entryPoint = process.argv[1];
let isEntryPoint = false;
if (entryPoint !== undefined) {
  try {
    // Resolve symlinks: package managers expose the bin through a
    // node_modules/.bin symlink, so argv[1] is not this file's path.
    isEntryPoint =
      import.meta.url === pathToFileURL(realpathSync(entryPoint)).href;
  } catch {
    isEntryPoint = import.meta.url === pathToFileURL(entryPoint).href;
  }
}
if (isEntryPoint) {
  process.exitCode = main();
}
