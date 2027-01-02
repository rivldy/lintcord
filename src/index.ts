export { scanProject, type ScanResult } from "./analysis/scan.js";
export {
  compareWithInstalled,
  loadInstalledConfig,
  type InstalledConfig,
} from "./analysis/compare.js";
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
  formatDiagnosticsJson,
  type JsonFormatOptions,
} from "./formatters/json.js";
export {
  loadProject,
  ProjectLoadError,
  toRelativePosixPath,
  type LoadedProject,
  type LoadProjectOptions,
} from "./project/loadProject.js";
export { buildInviteUrl, requiredPermissionNames } from "./analysis/invite.js";
export { formatDiagnosticsSarif } from "./formatters/sarif.js";
