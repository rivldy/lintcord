import type { Diagnostic } from "../diagnostics/types.js";

const LEVEL = { error: "error", warning: "warning", info: "note" } as const;

/** SARIF 2.1.0 document for GitHub code scanning. */
export function formatDiagnosticsSarif(
  diagnostics: readonly Diagnostic[],
  version = "0.0.0",
): string {
  const rules = [...new Map(diagnostics.map((d) => [d.ruleId, d])).values()].map(
    (d) => ({
      id: d.ruleId,
      name: d.ruleId,
      shortDescription: { text: d.message },
      fullDescription: { text: d.evidence ?? d.message },
      help: { text: d.remediation ?? d.message },
      defaultConfiguration: { level: LEVEL[d.severity] },
    }),
  );
  const document = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "Lintcord",
            version,
            informationUri: "https://github.com/rivldy/lintcord",
            rules,
          },
        },
        results: diagnostics.map((d) => ({
          ruleId: d.ruleId,
          level: LEVEL[d.severity],
          message: { text: d.message },
          locations: [
            {
              physicalLocation: {
                artifactLocation: { uri: d.location.path },
                region: {
                  startLine: d.location.startLine,
                  startColumn: d.location.startColumn,
                  endLine: d.location.endLine,
                  endColumn: d.location.endColumn,
                },
              },
            },
          ],
        })),
      },
    ],
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
