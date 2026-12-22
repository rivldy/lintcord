import { existsSync, statSync } from "node:fs";
import path from "node:path";
import ts from "typescript";

/**
 * Project discovery and TypeScript `Program` construction.
 *
 * The scan is local, deterministic, and read-only: this module never emits
 * output into the target project, never executes project code, and never
 * touches the network. The target project's own `tsconfig.json` is
 * respected rather than replaced with a guessed configuration.
 */

export class ProjectLoadError extends Error {
  override readonly name = "ProjectLoadError";
}

export interface LoadProjectOptions {
  /** Directory the scan starts from. Defaults to `process.cwd()`. */
  cwd?: string;
  /**
   * Explicit path to a `tsconfig.json` file, or to a directory containing
   * one. Relative paths are resolved against `cwd`.
   */
  projectPath?: string;
}

export interface LoadedProject {
  /** Directory containing the resolved `tsconfig.json`. */
  rootDir: string;
  /** Absolute path of the resolved `tsconfig.json`. */
  configPath: string;
  program: ts.Program;
  checker: ts.TypeChecker;
  /**
   * Analyzable source files from the program: declaration files and
   * anything under `node_modules` are excluded.
   */
  sourceFiles: readonly ts.SourceFile[];
}

/** Project-relative path with POSIX separators, stable across machines. */
export function toRelativePosixPath(rootDir: string, filePath: string): string {
  return path.relative(rootDir, filePath).split(path.sep).join("/");
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory();
  } catch {
    return false;
  }
}

function resolveExplicitConfigPath(cwd: string, projectPath: string): string {
  const resolved = path.resolve(cwd, projectPath);
  if (isDirectory(resolved)) {
    const configPath = path.join(resolved, "tsconfig.json");
    if (!existsSync(configPath)) {
      throw new ProjectLoadError(
        `No tsconfig.json found in ${resolved}. ` +
          "Pass --project with the path to your tsconfig.json.",
      );
    }
    return configPath;
  }
  if (!existsSync(resolved)) {
    throw new ProjectLoadError(
      `Project path does not exist: ${resolved}. ` +
        "Pass --project with the path to your tsconfig.json.",
    );
  }
  return resolved;
}

function discoverConfigPath(cwd: string): string {
  let directory = path.resolve(cwd);
  for (;;) {
    const candidate = path.join(directory, "tsconfig.json");
    if (existsSync(candidate)) {
      return candidate;
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      throw new ProjectLoadError(
        `No tsconfig.json found in ${path.resolve(cwd)} or any parent directory. ` +
          "Run lintcord from your Discord.js project root, or pass --project <path>.",
      );
    }
    directory = parent;
  }
}

function formatTsDiagnostic(
  diagnostic: ts.Diagnostic,
  rootDir: string,
): string {
  const message = ts.flattenDiagnosticMessageText(diagnostic.messageText, " ");
  if (diagnostic.file && diagnostic.start !== undefined) {
    const position = diagnostic.file.getLineAndCharacterOfPosition(
      diagnostic.start,
    );
    const relativePath = toRelativePosixPath(
      rootDir,
      diagnostic.file.fileName,
    );
    return `${relativePath}:${position.line + 1}:${position.character + 1} ${message}`;
  }
  return message;
}

export function loadProject(options: LoadProjectOptions = {}): LoadedProject {
  const cwd = options.cwd ?? process.cwd();
  const configPath =
    options.projectPath !== undefined
      ? resolveExplicitConfigPath(cwd, options.projectPath)
      : discoverConfigPath(cwd);
  const rootDir = path.dirname(configPath);

  const readResult = ts.readConfigFile(configPath, ts.sys.readFile);
  if (readResult.error) {
    throw new ProjectLoadError(
      `Could not read ${toRelativePosixPath(cwd, configPath)}: ` +
        formatTsDiagnostic(readResult.error, rootDir),
    );
  }

  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    rootDir,
    undefined,
    configPath,
  );
  if (parsed.errors.length > 0) {
    const details = parsed.errors
      .map((diagnostic) => formatTsDiagnostic(diagnostic, rootDir))
      .join("\n");
    throw new ProjectLoadError(
      `Could not parse the TypeScript configuration:\n${details}`,
    );
  }
  if (parsed.fileNames.length === 0) {
    throw new ProjectLoadError(
      "The TypeScript configuration does not include any source files. " +
        "Check the \"include\"/\"files\" settings in your tsconfig.json.",
    );
  }

  const program = ts.createProgram({
    rootNames: parsed.fileNames,
    options: { ...parsed.options, noEmit: true },
    ...(parsed.projectReferences !== undefined
      ? { projectReferences: parsed.projectReferences }
      : {}),
  });

  // A file that cannot even be parsed makes every later conclusion
  // unreliable, so fail clearly instead of guessing. Semantic problems
  // (for example a missing discord.js install) do not fail the scan:
  // unresolved symbols are uncertainty, not proof of a finding.
  const syntacticDiagnostics = program.getSyntacticDiagnostics();
  if (syntacticDiagnostics.length > 0) {
    const details = syntacticDiagnostics
      .slice(0, 20)
      .map((diagnostic) => formatTsDiagnostic(diagnostic, rootDir))
      .join("\n");
    throw new ProjectLoadError(
      `The project contains files that could not be parsed:\n${details}`,
    );
  }

  const sourceFiles = program
    .getSourceFiles()
    .filter(
      (sourceFile) =>
        !sourceFile.isDeclarationFile &&
        !sourceFile.fileName.split(path.sep).includes("node_modules"),
    );

  return {
    rootDir,
    configPath,
    program,
    checker: program.getTypeChecker(),
    sourceFiles,
  };
}
