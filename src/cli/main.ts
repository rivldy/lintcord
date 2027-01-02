#!/usr/bin/env node
import { readFileSync, realpathSync, watch } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { compareWithInstalled, loadInstalledConfig } from "../analysis/compare.js";
import { buildInviteUrl } from "../analysis/invite.js";
import { scanProject } from "../analysis/scan.js";
import { exitCodeForDiagnostics } from "../diagnostics/types.js";
import { formatDiagnosticsJson } from "../formatters/json.js";
import { formatDiagnosticsSarif } from "../formatters/sarif.js";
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
        if (action.watch === true) {
          return watchScan(action, cwd);
        }
        return runScan(action, cwd);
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


function watchScan(
  action: Extract<ReturnType<typeof parseArgs>, { kind: "scan" }>,
  cwd: string,
): number {
  const root = action.projectPath !== undefined
    ? path.resolve(cwd, action.projectPath)
    : cwd;
  const watchRoot = root.endsWith(".json") ? path.dirname(root) : root;
  const run = () => {
    try {
      runScan(action, cwd);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      process.stderr.write(`lintcord: ${message}\n`);
    }
    process.stdout.write("Watching for changes… (Ctrl+C to stop)\n");
  };
  run();
  let timer: ReturnType<typeof setTimeout> | undefined;
  watch(watchRoot, { recursive: true }, (_event, filename) => {
    if (filename === null) return;
    const parts = filename.split(path.sep);
    if (parts.some((part) => part === "node_modules" || part.startsWith("."))) return;
    if (!/\.(ts|tsx|mts|cts|js|mjs|cjs|jsx|json)$/.test(filename)) return;
    clearTimeout(timer);
    timer = setTimeout(run, 200);
  });
  return 0;
}

function runScan(
  action: Extract<ReturnType<typeof parseArgs>, { kind: "scan" }>,
  cwd: string,
): number {
        const startedAt = performance.now();
        const stopSpinner =
          action.format === "json" || action.format === "sarif" ? () => {} : startSpinner();
        let result;
        try {
          result = scanProject({
            cwd,
            ...(action.projectPath !== undefined
              ? { projectPath: action.projectPath }
              : {}),
          });
        } finally {
          stopSpinner();
        }
        if (action.comparePath !== undefined) {
          result = {
            ...result,
            diagnostics: compareWithInstalled(
              result.diagnostics,
              loadInstalledConfig(action.comparePath),
            ),
          };
        }
        const warningCount = result.diagnostics.filter(
          (d) => d.severity === "warning",
        ).length;
        const exitCode =
          exitCodeForDiagnostics(result.diagnostics) === 1 ||
          (action.maxWarnings !== undefined && warningCount > action.maxWarnings)
            ? 1
            : 0;
        if (action.quiet === true) {
          result = {
            ...result,
            diagnostics: result.diagnostics.filter((d) => d.severity === "error"),
          };
        }
        const useColor =
          action.color ??
          (process.stdout.isTTY === true &&
            process.env.NO_COLOR === undefined);
        if (action.format === "sarif") {
          process.stdout.write(
            formatDiagnosticsSarif(result.diagnostics, readVersion()),
          );
          return exitCode;
        }
        if (action.format === "json") {
          process.stdout.write(
            formatDiagnosticsJson(result.diagnostics, {
              sourceFileCount: result.sourceFileCount,
            }),
          );
          return exitCode;
        }
        const inviteLine =
          action.inviteClientId !== undefined
            ? `Invite URL: ${buildInviteUrl(result.diagnostics, action.inviteClientId)}\n`
            : "";
        process.stdout.write(
          formatDiagnostics(result.diagnostics, {
            color: useColor,
            ...(process.stdout.columns !== undefined
              ? { width: process.stdout.columns }
              : {}),
            sourceFileCount: result.sourceFileCount,
            durationMs: performance.now() - startedAt,
          }) + inviteLine,
        );
        return exitCode;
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

/**
 * "Scanning…" indicator on stderr while a scan runs. Only on a
 * TTY, so pipes, CI logs, and captured output stay clean. Returns a
 * stop function that erases the indicator line.
 */
function startSpinner(): () => void {
  if (process.stderr.isTTY !== true) {
    return () => {};
  }
  const frames = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"];
  let frame = 0;
  const render = () => {
    process.stderr.write(`\r${frames[frame % frames.length]} Scanning…`);
    frame += 1;
  };
  render();
  const timer = setInterval(render, 80);
  timer.unref();
  return () => {
    clearInterval(timer);
    process.stderr.write("\r\u001b[K");
  };
}
