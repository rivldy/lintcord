import type { Diagnostic } from "../diagnostics/types.js";
import type { LoadedProject } from "../project/loadProject.js";

/**
 * Rule registry.
 *
 * Foundation slice (PLANS.md Week 1): project loading, the diagnostic
 * model, and the CLI exist, but no intent or permission rules ship yet,
 * so a successful scan deterministically produces no findings.
 *
 * Intent rules (Week 2) and permission rules (Week 3) register here.
 * Every shipped rule must satisfy AGENTS.md section 5: stable ID,
 * documented Discord.js v14 mapping with an official documentation URL,
 * severity/confidence policy, and positive, negative, alias, and
 * dynamic/unresolved tests. Accuracy beats rule count.
 */
export function runRules(_project: LoadedProject): Diagnostic[] {
  return [];
}
