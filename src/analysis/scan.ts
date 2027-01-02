import {
  sortDiagnostics,
  type Diagnostic,
} from "../diagnostics/types.js";
import {
  deepNestingError,
  isStackOverflowError,
  loadProject,
  type LoadProjectOptions,
} from "../project/loadProject.js";
import { runRules } from "../rules/index.js";
import { applySuppressions } from "./suppress.js";

export interface ScanResult {
  /** Directory containing the resolved `tsconfig.json`. */
  rootDir: string;
  /** Absolute path of the resolved `tsconfig.json`. */
  configPath: string;
  /** Number of analyzable source files in the TypeScript program. */
  sourceFileCount: number;
  /** Findings in deterministic order (path, position, rule ID). */
  diagnostics: Diagnostic[];
}

/**
 * Run one local, read-only scan.
 *
 * Throws `ProjectLoadError` when the project cannot be discovered or
 * parsed; the CLI maps that to exit code 2.
 */
export function scanProject(options: LoadProjectOptions = {}): ScanResult {
  const project = loadProject(options);
  let diagnostics: Diagnostic[];
  try {
    diagnostics = sortDiagnostics(applySuppressions(runRules(project), project));
  } catch (error) {
    // Rule traversal recurses over the AST, so a file with an extremely
    // deep expression (for example a binary-operator chain thousands of
    // terms long) can overflow the stack here even though it parsed.
    // Name that file instead of surfacing a bare RangeError; every
    // other error propagates unchanged.
    if (isStackOverflowError(error)) {
      throw deepNestingError(
        project.rootDir,
        project.sourceFiles.map((sourceFile) => sourceFile.fileName),
      );
    }
    throw error;
  }
  return {
    rootDir: project.rootDir,
    configPath: project.configPath,
    sourceFileCount: project.sourceFiles.length,
    diagnostics,
  };
}
