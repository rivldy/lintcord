export { scanProject, type ScanResult } from "./analysis/scan.js";
export {
  compareDiagnostics,
  exitCodeForDiagnostics,
  sortDiagnostics,
  type Diagnostic,
  type DiagnosticCategory,
  type DiagnosticConfidence,
  type DiagnosticSeverity,
  type SourceLocation,
} from "./diagnostics/types.js";
export { formatDiagnostics, type FormatOptions } from "./formatters/text.js";
export {
  loadProject,
  ProjectLoadError,
  toRelativePosixPath,
  type LoadedProject,
  type LoadProjectOptions,
} from "./project/loadProject.js";
