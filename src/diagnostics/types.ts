/**
 * Shared diagnostic model used by every rule and output format.
 *
 * A diagnostic is evidence, not a verdict about a live Discord server:
 * it states what was resolved statically, where, and with what confidence.
 * See PLANS.md sections 5D and 6 for the product rules behind these fields.
 */

export type DiagnosticCategory = "intent" | "permission" | "configuration";

export type DiagnosticSeverity = "error" | "warning" | "info";

/**
 * How much the analyzer actually knows.
 *
 * - `high`: the event/method identity and the relevant configuration were
 *   resolved statically and the rule mapping is direct.
 * - `medium`: the operation is recognized, but some relevant configuration
 *   or control flow is only partially resolved.
 * - `low`: important information is dynamic or ambiguous. Low-confidence
 *   observations must never be presented as definite errors.
 */
export type DiagnosticConfidence = "high" | "medium" | "low";

export interface SourceLocation {
  /** Repository/project-relative path with POSIX separators. */
  path: string;
  /** 1-based line of the start of the triggering expression. */
  startLine: number;
  /** 1-based column of the start of the triggering expression. */
  startColumn: number;
  /** 1-based line of the end of the triggering expression. */
  endLine: number;
  /** 1-based column of the end of the triggering expression. */
  endColumn: number;
}

export interface Diagnostic {
  /** Stable unique rule ID, for example `INTENT001` or `PERM001`. */
  ruleId: string;
  category: DiagnosticCategory;
  severity: DiagnosticSeverity;
  confidence: DiagnosticConfidence;
  /** One-line summary of the finding. */
  message: string;
  location: SourceLocation;
  /** The event or Discord.js method that triggered the rule, if any. */
  trigger?: string;
  /** Why the rule fired, in terms of documented Discord behavior. */
  evidence?: string;
  /** Practical next step that does not invent the user's project structure. */
  remediation?: string;
  /** What static analysis cannot verify about this finding, if relevant. */
  limitation?: string;
}

/**
 * Deterministic ordering: file path, then position, then rule ID.
 * The same project must always produce byte-identical output ordering.
 */
export function compareDiagnostics(a: Diagnostic, b: Diagnostic): number {
  if (a.location.path !== b.location.path) {
    return a.location.path < b.location.path ? -1 : 1;
  }
  if (a.location.startLine !== b.location.startLine) {
    return a.location.startLine - b.location.startLine;
  }
  if (a.location.startColumn !== b.location.startColumn) {
    return a.location.startColumn - b.location.startColumn;
  }
  if (a.ruleId !== b.ruleId) {
    return a.ruleId < b.ruleId ? -1 : 1;
  }
  return 0;
}

export function sortDiagnostics(
  diagnostics: readonly Diagnostic[],
): Diagnostic[] {
  return [...diagnostics].sort(compareDiagnostics);
}

/**
 * Exit-code policy from PLANS.md section 8: only error-severity findings
 * fail the scan by default. Warnings and info findings never fail CI
 * unless a future, explicitly documented option says otherwise.
 */
export function exitCodeForDiagnostics(
  diagnostics: readonly Diagnostic[],
): 0 | 1 {
  return diagnostics.some((diagnostic) => diagnostic.severity === "error")
    ? 1
    : 0;
}
