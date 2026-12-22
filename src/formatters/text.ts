import {
  sortDiagnostics,
  type Diagnostic,
  type DiagnosticSeverity,
} from "../diagnostics/types.js";

const SEVERITY_SYMBOL: Record<DiagnosticSeverity, string> = {
  error: "✖",
  warning: "!",
  info: "i",
};

/**
 * Human-readable terminal output. Concise, but every finding carries its
 * rule ID, source location, evidence, and confidence so the reader can
 * investigate instead of taking the tool's word for it.
 */
export function formatDiagnostics(
  diagnostics: readonly Diagnostic[],
): string {
  if (diagnostics.length === 0) {
    return "No findings.\n";
  }

  const blocks = sortDiagnostics(diagnostics).map((diagnostic) => {
    const lines = [
      `${SEVERITY_SYMBOL[diagnostic.severity]} [${diagnostic.ruleId}] ${diagnostic.message}`,
      `  ${diagnostic.location.path}:${diagnostic.location.startLine}:${diagnostic.location.startColumn}` +
        (diagnostic.trigger !== undefined ? `  ${diagnostic.trigger}` : ""),
    ];
    if (diagnostic.evidence !== undefined) {
      lines.push(`  Evidence: ${diagnostic.evidence}`);
    }
    if (diagnostic.remediation !== undefined) {
      lines.push(`  Fix: ${diagnostic.remediation}`);
    }
    if (diagnostic.limitation !== undefined) {
      lines.push(`  Note: ${diagnostic.limitation}`);
    }
    lines.push(`  Confidence: ${diagnostic.confidence}`);
    return lines.join("\n");
  });

  const counts = { error: 0, warning: 0, info: 0 };
  for (const diagnostic of diagnostics) {
    counts[diagnostic.severity] += 1;
  }
  const plural = (count: number, noun: string) =>
    `${count} ${noun}${count === 1 ? "" : "s"}`;
  const summary =
    `${plural(diagnostics.length, "finding")} ` +
    `(${plural(counts.error, "error")}, ${plural(counts.warning, "warning")}, ${plural(counts.info, "info")})`;

  return `${blocks.join("\n\n")}\n\n${summary}\n`;
}
