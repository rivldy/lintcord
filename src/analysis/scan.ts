import {
  sortDiagnostics,
  type Diagnostic,
} from "../diagnostics/types.js";
import {
  loadProject,
  type LoadProjectOptions,
} from "../project/loadProject.js";
import { runRules } from "../rules/index.js";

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
  const diagnostics = sortDiagnostics(runRules(project));
  return {
    rootDir: project.rootDir,
    configPath: project.configPath,
    sourceFileCount: project.sourceFiles.length,
    diagnostics,
  };
}
