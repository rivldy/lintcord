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
 * Solution-style configs are followed through their project references
 * so referenced projects are scanned instead of silently reporting a
 * clean result for zero files.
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
   * Analyzable source files from the program: declaration files, JSON
   * files, and anything under `node_modules` are excluded.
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

const TSCONFIG_NAME = /^tsconfig(\..+)?\.json$/;

function resolveExplicitConfigPath(cwd: string, projectPath: string): string {
  if (projectPath.length === 0) {
    throw new ProjectLoadError(
      "--project requires a path argument: pass the path to your tsconfig.json or its directory.",
    );
  }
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
  if (!TSCONFIG_NAME.test(path.basename(resolved))) {
    throw new ProjectLoadError(
      `--project must point to a tsconfig file (tsconfig.json or tsconfig.<name>.json) or a directory containing one, not ${path.basename(resolved)}.`,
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

interface CollectedConfig {
  fileNames: string[];
  options: ts.CompilerOptions;
  projectReferences: ts.ProjectReference[];
}

/**
 * Parse one tsconfig and, recursively, every project it references.
 * Referenced projects contribute their files (solution-style configs
 * often include no files of their own); the first config that declares
 * compiler options wins as the base, with the root config overriding.
 */
function collectConfig(
  configPath: string,
  rootDir: string,
  visited: Set<string>,
): CollectedConfig {
  const absolute = path.resolve(configPath);
  if (visited.has(absolute)) {
    return { fileNames: [], options: {}, projectReferences: [] };
  }
  visited.add(absolute);
  const configDir = path.dirname(absolute);
  const readResult = ts.readConfigFile(absolute, ts.sys.readFile);
  if (readResult.error) {
    throw new ProjectLoadError(
      `Could not read ${toRelativePosixPath(rootDir, absolute)}: ` +
        formatTsDiagnostic(readResult.error, rootDir),
    );
  }
  const parsed = ts.parseJsonConfigFileContent(
    readResult.config,
    ts.sys,
    configDir,
    undefined,
    absolute,
  );
  // TS18003 "No inputs were found" is expected for solution-style
  // configs whose files live in referenced projects; the zero-file
  // check after collecting references covers the truly empty case.
  const errors = parsed.errors.filter((diagnostic) => diagnostic.code !== 18003);
  if (errors.length > 0) {
    const details = errors
      .map((diagnostic) => formatTsDiagnostic(diagnostic, rootDir))
      .join("\n");
    throw new ProjectLoadError(
      `Could not parse the TypeScript configuration:\n${details}`,
    );
  }

  const fileNames = [...parsed.fileNames];
  const projectReferences = [...(parsed.projectReferences ?? [])];
  let options: ts.CompilerOptions = { ...parsed.options };
  const hasOwnOptions =
    typeof readResult.config === "object" &&
    readResult.config !== null &&
    "compilerOptions" in readResult.config;

  for (const reference of parsed.projectReferences ?? []) {
    const referencePath = path.resolve(configDir, reference.path);
    const referenceConfig = isDirectory(referencePath)
      ? path.join(referencePath, "tsconfig.json")
      : referencePath;
    if (!existsSync(referenceConfig)) {
      throw new ProjectLoadError(
        `Referenced project config does not exist: ${referenceConfig}. ` +
          "Check the \"references\" settings in your tsconfig.json.",
      );
    }
    const collected = collectConfig(referenceConfig, rootDir, visited);
    fileNames.push(...collected.fileNames);
    projectReferences.push(...collected.projectReferences);
    if (!hasOwnOptions && Object.keys(options).length <= 1) {
      options = { ...collected.options, ...options };
    }
  }
  return { fileNames, options, projectReferences };
}

export function loadProject(options: LoadProjectOptions = {}): LoadedProject {
  const cwd = options.cwd ?? process.cwd();
  const configPath =
    options.projectPath !== undefined
      ? resolveExplicitConfigPath(cwd, options.projectPath)
      : discoverConfigPath(cwd);
  const rootDir = path.dirname(configPath);

  const collected = collectConfig(configPath, rootDir, new Set());
  const rootNames = [...new Set(collected.fileNames)];
  if (rootNames.length === 0) {
    throw new ProjectLoadError(
      "The TypeScript configuration does not include any source files. " +
        "Check the \"include\"/\"files\"/\"references\" settings in your tsconfig.json.",
    );
  }

  // Project references are already followed above by unioning their
  // files; passing them to createProgram would redirect those source
  // files to their (possibly unbuilt) declaration outputs.
  const program = ts.createProgram({
    rootNames,
    options: { ...collected.options, noEmit: true },
  });

  // A user file that cannot even be parsed makes every later conclusion
  // unreliable, so fail clearly instead of guessing. Syntax errors in
  // dependency declaration files (node_modules / .d.ts) do not block
  // scanning the user's own files. Semantic problems (for example a
  // missing discord.js install) do not fail the scan either:
  // unresolved symbols are uncertainty, not proof of a finding.
  const syntacticDiagnostics = program
    .getSyntacticDiagnostics()
    .filter(
      (diagnostic) =>
        diagnostic.file === undefined ||
        (!diagnostic.file.isDeclarationFile &&
          !diagnostic.file.fileName
            .split(/[\\/]/)
            .includes("node_modules")),
    );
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
        !sourceFile.fileName.toLowerCase().endsWith(".json") &&
        !sourceFile.fileName.split(/[\\/]/).includes("node_modules"),
    );
  if (sourceFiles.length === 0) {
    throw new ProjectLoadError(
      "The TypeScript configuration includes no analyzable source files " +
        "(only declaration files, JSON, or node_modules). " +
        "Check the \"include\"/\"files\" settings in your tsconfig.json.",
    );
  }

  return {
    rootDir,
    configPath,
    program,
    checker: program.getTypeChecker(),
    sourceFiles,
  };
}
