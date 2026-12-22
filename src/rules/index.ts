import type { Diagnostic } from "../diagnostics/types.js";
import type { LoadedProject } from "../project/loadProject.js";
import { runIntentRules } from "./intents/intentRules.js";
import { runPermissionRules } from "./permissions/permissionRules.js";

/**
 * Rule registry.
 *
 * Gateway intent rules (PLANS.md Week 2) live in `intents/`; permission
 * call-site rules (Week 3) live in `permissions/`. Every shipped rule
 * satisfies AGENTS.md section 5: stable ID, documented Discord.js v14
 * mapping with an official documentation URL, severity/confidence
 * policy, and positive, negative, alias, and dynamic/unresolved tests.
 * Accuracy beats rule count.
 */
export function runRules(project: LoadedProject): Diagnostic[] {
  return [...runIntentRules(project), ...runPermissionRules(project)];
}
