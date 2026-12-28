/**
 * Shared diagnostic model used by every rule and output format.
 *
 * A diagnostic is evidence, not a verdict about a live Discord server:
 * it states what was resolved statically, where, and with what confidence.
 * See SKILLS.md and AGENTS.md for the product rules behind these fields.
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
  const text = (left: string, right: string): number =>
    left === right ? 0 : left < right ? -1 : 1;
  const severityRank: Record<DiagnosticSeverity, number> = {
    error: 0,
    warning: 1,
    info: 2,
  };
  return (
    text(a.location.path, b.location.path) ||
    a.location.startLine - b.location.startLine ||
    a.location.startColumn - b.location.startColumn ||
    a.location.endLine - b.location.endLine ||
    a.location.endColumn - b.location.endColumn ||
    severityRank[a.severity] - severityRank[b.severity] ||
    text(a.ruleId, b.ruleId) ||
    text(a.category, b.category) ||
    text(a.confidence, b.confidence) ||
    text(a.trigger ?? "", b.trigger ?? "") ||
    text(a.message, b.message) ||
    text(a.evidence ?? "", b.evidence ?? "") ||
    text(a.remediation ?? "", b.remediation ?? "") ||
    text(a.limitation ?? "", b.limitation ?? "")
  );
}

export function sortDiagnostics(
  diagnostics: readonly Diagnostic[],
): Diagnostic[] {
  return [...diagnostics].sort(compareDiagnostics);
}

/**
 * Exit-code policy: only error-severity findings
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
