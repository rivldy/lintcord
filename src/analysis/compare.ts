import { readFileSync } from "node:fs";
import { permissionNamesFromBitfield } from "../catalogue/bits.js";
import type { Diagnostic } from "../diagnostics/types.js";
import { ProjectLoadError } from "../project/loadProject.js";

export interface InstalledConfig {
  intents: Set<string>;
  permissions: Set<string>;
}

/** Parse a --compare file: {"intents":[...names], "permissions":[...names] | bitfield}. */
export function loadInstalledConfig(path: string): InstalledConfig {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch (error) {
    throw new ProjectLoadError(
      `Cannot read --compare file ${path}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (typeof parsed !== "object" || parsed === null) {
    throw new ProjectLoadError(`--compare file ${path} must contain a JSON object.`);
  }
  const record = parsed as Record<string, unknown>;
  const names = (value: unknown): string[] =>
    Array.isArray(value) ? value.filter((v): v is string => typeof v === "string") : [];
  const permissions = new Set(names(record.permissions));
  if (typeof record.permissions === "number" || typeof record.permissions === "string") {
    try {
      for (const name of permissionNamesFromBitfield(BigInt(record.permissions))) {
        permissions.add(name);
      }
    } catch {
      throw new ProjectLoadError(`--compare permissions bitfield is not a valid integer.`);
    }
  }
  return { intents: new Set(names(record.intents)), permissions };
}

function requiredNames(message: string, prefix: string): string[] | undefined {
  const match = new RegExp(`^${prefix}: (?:one of )?(.+)$`).exec(message);
  return match === null ? undefined : (match[1] as string).split(", ");
}

/**
 * Drop findings the installed configuration already satisfies, and
 * report installed intents/permissions the code does not require as
 * info, so a clean comparison scan means the configuration is exact.
 */
export function compareWithInstalled(
  diagnostics: readonly Diagnostic[],
  installed: InstalledConfig,
): Diagnostic[] {
  const requiredIntents = new Set<string>();
  const requiredPermissions = new Set<string>();
  const kept: Diagnostic[] = [];
  for (const diagnostic of diagnostics) {
    const intents = requiredNames(diagnostic.message, "Missing Gateway intent");
    if (intents !== undefined) {
      for (const name of intents) requiredIntents.add(name);
      if (!intents.some((name) => installed.intents.has(name))) kept.push(diagnostic);
      continue;
    }
    const permissions = requiredNames(diagnostic.message, "Required bot permission");
    if (permissions !== undefined) {
      for (const name of permissions) requiredPermissions.add(name);
      if (
        !installed.permissions.has("Administrator") &&
        !permissions.some((name) => installed.permissions.has(name))
      ) {
        kept.push(diagnostic);
      }
      continue;
    }
    kept.push(diagnostic);
  }
  const extra = (kind: string, names: string[]): Diagnostic[] =>
    names.map((name) => ({
      ruleId: "COMPARE001",
      category: "intent" as const,
      severity: "info" as const,
      confidence: "high" as const,
      message: `Installed ${kind} not required by the code: ${name}`,
      location: { path: "(compare)", startLine: 1, startColumn: 1, endLine: 1, endColumn: 1 },
      remediation: `Consider removing ${name} if nothing outside this scan needs it.`,
    }));
  return [
    ...kept,
    ...extra("intent", [...installed.intents].filter((n) => !requiredIntents.has(n)).sort()),
    ...extra("permission", [...installed.permissions].filter((n) => !requiredPermissions.has(n) && n !== "Administrator").sort()),
  ];
}
