import { permissionBitfield } from "../catalogue/bits.js";
import type { Diagnostic } from "../diagnostics/types.js";

/** Required permission names from findings, any-of alternatives included. */
export function requiredPermissionNames(
  diagnostics: readonly Diagnostic[],
): string[] {
  const names = new Set<string>();
  for (const diagnostic of diagnostics) {
    const match = /^Required bot permission: (?:one of )?(.+)$/.exec(diagnostic.message);
    if (match !== null) {
      for (const name of (match[1] as string).split(", ")) names.add(name);
    }
  }
  return [...names].sort();
}

export function buildInviteUrl(
  diagnostics: readonly Diagnostic[],
  clientId: string,
): string {
  const permissions = permissionBitfield(requiredPermissionNames(diagnostics));
  const params = new URLSearchParams({
    client_id: clientId,
    permissions: permissions.toString(),
    scope: "bot applications.commands",
  });
  return `https://discord.com/oauth2/authorize?${params.toString()}`;
}
