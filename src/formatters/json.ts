import type { Diagnostic } from "../diagnostics/types.js";

export interface JsonFormatOptions {
  sourceFileCount?: number;
}

/**
 * One machine-readable JSON document: schema version, summary counts,
 * and the structured diagnostics in the same deterministic order the
 * text formatter uses. No color, no spinner, no duration, so identical
 * scans produce byte-identical output.
 */
export function formatDiagnosticsJson(
  diagnostics: readonly Diagnostic[],
  options: JsonFormatOptions = {},
): string {
  const count = (severity: Diagnostic["severity"]): number =>
    diagnostics.filter((d) => d.severity === severity).length;
  const document = {
    schemaVersion: 1,
    summary: {
      findings: diagnostics.length,
      errors: count("error"),
      warnings: count("warning"),
      infos: count("info"),
      ...(options.sourceFileCount !== undefined
        ? { filesScanned: options.sourceFileCount }
        : {}),
    },
    diagnostics,
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
