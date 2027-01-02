import {
  existsSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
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

/**
 * Canonical path with symlinks resolved, for identity comparisons: the
 * same physical file reached through a symlinked alias must count once.
 * Falls back to the resolved path when the file cannot be stat'ed
 * (for example a `files` entry that does not exist).
 */
function realpathOrResolved(candidate: string): string {
  try {
    return realpathSync(candidate);
  } catch {
    return path.resolve(candidate);
  }
}

/** True for the RangeError V8 throws when recursion exhausts the stack. */
export function isStackOverflowError(error: unknown): boolean {
  return (
    error instanceof RangeError &&
    /call stack|too much recursion/i.test(error.message)
  );
}

function scriptKindFor(filePath: string): ts.ScriptKind | undefined {
  const lower = filePath.toLowerCase();
  if (lower.endsWith(".tsx")) return ts.ScriptKind.TSX;
  if (lower.endsWith(".jsx")) return ts.ScriptKind.JSX;
  if (/\.(?:js|mjs|cjs)$/.test(lower)) return ts.ScriptKind.JS;
  if (/\.(?:ts|mts|cts)$/.test(lower)) return ts.ScriptKind.TS;
  return undefined;
}

/** AST depth via an explicit stack, so measuring never recurses. */
function astDepth(sourceFile: ts.SourceFile): number {
  let maxDepth = 0;
  const stack: [ts.Node, number][] = [[sourceFile, 0]];
  while (stack.length > 0) {
    const [node, depth] = stack.pop() as [ts.Node, number];
    if (depth > maxDepth) {
      maxDepth = depth;
    }
    node.forEachChild((child) => {
      stack.push([child, depth + 1]);
    });
  }
  return maxDepth;
}

/**
 * Best-effort identification of the file whose nesting overflowed the
 * stack: a file that overflows even a standalone parse is the culprit;
 * otherwise the most deeply nested candidate is. Returns undefined
 * when no candidate can be read or parsed at all.
 */
function identifyDeepestFile(
  candidates: readonly string[],
): { filePath: string; certain: boolean } | undefined {
  let deepest: string | undefined;
  let maxDepth = -1;
  for (const candidate of new Set(candidates)) {
    const scriptKind = scriptKindFor(candidate);
    if (scriptKind === undefined) {
      continue;
    }
    let text: string;
    try {
      text = readFileSync(candidate, "utf8");
    } catch {
      continue;
    }
    let sourceFile: ts.SourceFile;
    try {
      sourceFile = ts.createSourceFile(
        candidate,
        text,
        ts.ScriptTarget.Latest,
        false,
        scriptKind,
      );
    } catch (error) {
      if (isStackOverflowError(error)) {
        return { filePath: candidate, certain: true };
      }
      continue;
    }
    const depth = astDepth(sourceFile);
    if (depth > maxDepth) {
      maxDepth = depth;
      deepest = candidate;
    }
  }
  return deepest !== undefined
    ? { filePath: deepest, certain: false }
    : undefined;
}

/**
 * Turn a stack overflow from parsing/analyzing deeply nested code into
 * a clear setup error naming the likely file, instead of surfacing a
 * bare "Maximum call stack size exceeded" with no context.
 */
export function deepNestingError(
  rootDir: string,
  candidates: readonly string[],
): ProjectLoadError {
  const culprit = identifyDeepestFile(candidates);
  const where =
    culprit !== undefined && culprit.certain
      ? ` (${toRelativePosixPath(rootDir, culprit.filePath)})`
      : "";
  const hint =
    culprit !== undefined && !culprit.certain
      ? ` Most deeply nested file: ${toRelativePosixPath(rootDir, culprit.filePath)}.`
      : "";
  return new ProjectLoadError(
    `Could not analyze the project: a source file${where} is nested ` +
      "too deeply to parse or analyze (maximum call stack size " +
      `exceeded).${hint} Reduce the nesting depth and run lintcord again.`,
  );
}

/**
 * Drop duplicate source files that are the same physical file reached
 * through symlinked aliases, so it is counted and reported once. When
 * one alias is the canonical path itself, that spelling wins.
 */
function dedupSourceFiles(
  sourceFiles: readonly ts.SourceFile[],
): ts.SourceFile[] {
  const indexByRealpath = new Map<string, number>();
  const deduped: ts.SourceFile[] = [];
  for (const sourceFile of sourceFiles) {
    const realpath = realpathOrResolved(sourceFile.fileName);
    const existingIndex = indexByRealpath.get(realpath);
    if (existingIndex === undefined) {
      indexByRealpath.set(realpath, deduped.length);
      deduped.push(sourceFile);
    } else if (
      (deduped[existingIndex] as ts.SourceFile).fileName !== realpath &&
      sourceFile.fileName === realpath
    ) {
      deduped[existingIndex] = sourceFile;
    }
  }
  return deduped;
}

const TSCONFIG_NAME = /^tsconfig(\..+)?\.json$/;
const CONFIG_NAME = /^(?:tsconfig|jsconfig)(\..+)?\.json$/;
const JS_SOURCE_NAME = /\.(?:js|mjs|cjs|jsx)$/i;

/**
 * True when a directory tree holds JavaScript sources (skipping
 * node_modules and dot-directories), so a plain JavaScript bot with
 * no tsconfig/jsconfig can still be scanned with a synthesized
 * allowJs configuration instead of failing setup.
 */
function hasJavaScriptSources(rootDir: string): boolean {
  const stack = [rootDir];
  let visited = 0;
  while (stack.length > 0 && visited < 5000) {
    const directory = stack.pop() as string;
    let entries;
    try {
      entries = readdirSync(directory, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      visited += 1;
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && !entry.name.startsWith(".")) {
          stack.push(path.join(directory, entry.name));
        }
      } else if (entry.isFile() && JS_SOURCE_NAME.test(entry.name)) {
        return true;
      }
    }
  }
  return false;
}

interface ResolvedConfig {
  configPath: string;
  /** True when no config file exists and one is synthesized for JS. */
  synthesized: boolean;
}

function resolveExplicitConfigPath(
  cwd: string,
  projectPath: string,
): ResolvedConfig {
  if (projectPath.length === 0) {
    throw new ProjectLoadError(
      "--project requires a path argument: pass the path to your tsconfig.json or its directory.",
    );
  }
  const resolved = path.resolve(cwd, projectPath);
  if (isDirectory(resolved)) {
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const configPath = path.join(resolved, name);
      if (existsSync(configPath)) {
        return { configPath, synthesized: false };
      }
    }
    if (hasJavaScriptSources(resolved)) {
      return {
        configPath: path.join(resolved, "jsconfig.json"),
        synthesized: true,
      };
    }
    throw new ProjectLoadError(
      `No tsconfig.json found in ${resolved}. ` +
        "Pass --project with the path to your tsconfig.json.",
    );
  }
  if (!existsSync(resolved)) {
    throw new ProjectLoadError(
      `Project path does not exist: ${resolved}. ` +
        "Pass --project with the path to your tsconfig.json.",
    );
  }
  if (!CONFIG_NAME.test(path.basename(resolved))) {
    throw new ProjectLoadError(
      `--project must point to a tsconfig file (tsconfig.json or tsconfig.<name>.json) or a directory containing one, not ${path.basename(resolved)}.`,
    );
  }
  return { configPath: resolved, synthesized: false };
}

function discoverConfigPath(cwd: string): ResolvedConfig {
  let directory = path.resolve(cwd);
  for (;;) {
    for (const name of ["tsconfig.json", "jsconfig.json"]) {
      const candidate = path.join(directory, name);
      if (existsSync(candidate)) {
        return { configPath: candidate, synthesized: false };
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      break;
    }
    directory = parent;
  }
  // Plain JavaScript bot with no config at all: synthesize an
  // allowJs configuration rooted at the start directory.
  const rootDir = path.resolve(cwd);
  if (hasJavaScriptSources(rootDir)) {
    return {
      configPath: path.join(rootDir, "jsconfig.json"),
      synthesized: true,
    };
  }
  throw new ProjectLoadError(
    `No tsconfig.json found in ${rootDir} or any parent directory. ` +
      "Run lintcord from your Discord.js project root, or pass --project <path>.",
  );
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
  // Key visited by realpath: a self-reference through a symlinked
  // alias (self -> ., references: ["./self"]) resolves to this same
  // config and must stop here instead of recursing into
  // self/self/self/... until the OS reports ELOOP.
  const visitedKey = realpathOrResolved(absolute);
  if (visited.has(visitedKey)) {
    return { fileNames: [], options: {}, projectReferences: [] };
  }
  visited.add(visitedKey);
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
  if (path.basename(absolute).startsWith("jsconfig")) {
    parsed.options.allowJs = true;
  }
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
    // Same validation as --project: a reference must name a tsconfig
    // file (or a directory containing one), not e.g. package.json,
    // which would otherwise be silently parsed as an empty config.
    if (!TSCONFIG_NAME.test(path.basename(referenceConfig))) {
      throw new ProjectLoadError(
        "Referenced project must point to a tsconfig file " +
          "(tsconfig.json or tsconfig.<name>.json) or a directory " +
          `containing one, not ${path.basename(referenceConfig)}. ` +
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

/**
 * Synthesized configuration for a JavaScript project with no
 * tsconfig/jsconfig: analyze the JS sources under the root with
 * allowJs. Nothing is written to the target project.
 */
function collectSynthesizedJsConfig(rootDir: string): CollectedConfig {
  const parsed = ts.parseJsonConfigFileContent(
    {
      compilerOptions: {
        allowJs: true,
        checkJs: false,
        module: "NodeNext",
        moduleResolution: "NodeNext",
        target: "ES2022",
        skipLibCheck: true,
        strict: false,
      },
      include: ["**/*.js", "**/*.mjs", "**/*.cjs", "**/*.jsx"],
      exclude: ["node_modules"],
    },
    ts.sys,
    rootDir,
  );
  return {
    fileNames: parsed.fileNames,
    options: parsed.options,
    projectReferences: [],
  };
}

export function loadProject(options: LoadProjectOptions = {}): LoadedProject {
  const cwd = options.cwd ?? process.cwd();
  const resolved =
    options.projectPath !== undefined
      ? resolveExplicitConfigPath(cwd, options.projectPath)
      : discoverConfigPath(cwd);
  const configPath = resolved.configPath;
  const rootDir = path.dirname(configPath);

  const collected = resolved.synthesized
    ? collectSynthesizedJsConfig(rootDir)
    : collectConfig(configPath, rootDir, new Set());
  const rootNames = [...new Set(collected.fileNames)];
  if (rootNames.length === 0) {
    throw new ProjectLoadError(
      "The TypeScript configuration does not include any source files. " +
        "Check the \"include\"/\"files\"/\"references\" settings in your tsconfig.json.",
    );
  }

  let program: ts.Program;
  let checker: ts.TypeChecker;
  let sourceFiles: ts.SourceFile[];
  try {
    // Project references are already followed above by unioning their
    // files; passing them to createProgram would redirect those source
    // files to their (possibly unbuilt) declaration outputs.
    program = ts.createProgram({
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

    sourceFiles = dedupSourceFiles(
      program
        .getSourceFiles()
        .filter(
          (sourceFile) =>
            !sourceFile.isDeclarationFile &&
            !sourceFile.fileName.toLowerCase().endsWith(".json") &&
            !sourceFile.fileName.split(/[\\/]/).includes("node_modules"),
        ),
    );
    checker = program.getTypeChecker();
  } catch (error) {
    // Extremely deeply nested code (~thousands of nested calls) makes
    // the TypeScript parser/binder recurse until the stack overflows.
    // Report which file is too deep instead of a bare RangeError;
    // every other error propagates unchanged.
    if (isStackOverflowError(error)) {
      throw deepNestingError(rootDir, rootNames);
    }
    throw error;
  }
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
    checker,
    sourceFiles,
  };
}
