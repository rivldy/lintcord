import type { Diagnostic } from "../diagnostics/types.js";
import { toRelativePosixPath, type LoadedProject } from "../project/loadProject.js";

const SUPPRESS_PATTERN =
  /lintcord-disable-(next-line|line)\b([^\n*]*)/g;

/**
 * `// lintcord-disable-next-line PERM028` suppresses matching findings
 * on the following line; no rule IDs suppresses every rule there.
 * `lintcord-disable-line` applies to its own line.
 */
export function applySuppressions(
  diagnostics: readonly Diagnostic[],
  project: LoadedProject,
): Diagnostic[] {
  const suppressed = new Map<string, Set<string> | "all">();
  for (const sourceFile of project.sourceFiles) {
    const relative = toRelativePosixPath(project.rootDir, sourceFile.fileName);
    const lines = sourceFile.text.split("\n");
    lines.forEach((line, index) => {
      for (const match of line.matchAll(SUPPRESS_PATTERN)) {
        const targetLine = match[1] === "next-line" ? index + 2 : index + 1;
        const ids = (match[2] ?? "").match(/[A-Z]+\d{3}/g) ?? [];
        const key = `${relative}:${targetLine}`;
        if (ids.length === 0) {
          suppressed.set(key, "all");
        } else if (suppressed.get(key) !== "all") {
          const set = (suppressed.get(key) as Set<string> | undefined) ?? new Set();
          for (const id of ids) set.add(id);
          suppressed.set(key, set);
        }
      }
    });
  }
  if (suppressed.size === 0) return [...diagnostics];
  return diagnostics.filter((diagnostic) => {
    const entry = suppressed.get(
      `${diagnostic.location.path}:${diagnostic.location.startLine}`,
    );
    return entry === undefined || (entry !== "all" && !entry.has(diagnostic.ruleId));
  });
}
