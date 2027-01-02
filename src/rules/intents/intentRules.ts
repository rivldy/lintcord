import ts from "typescript";
import type {
  Diagnostic,
  SourceLocation,
} from "../../diagnostics/types.js";
import {
  toRelativePosixPath,
  type LoadedProject,
} from "../../project/loadProject.js";
import {
  EVENTS_ENUM,
  GATEWAY_INTENTS_DOCS_URL,
  intentByBit,
  intentByName,
  MESSAGE_CONTENT_DOCS_URL,
  MESSAGE_CONTENT_FIELDS,
  PRIVILEGED_INTENTS_DOCS_URL,
  requirementForEvent,
} from "./catalogue.js";

/**
 * Gateway intent rules.
 *
 * A definite missing-intent error is emitted only when the event, the
 * associated Client construction/context, and that client's intents are
 * all statically resolved and every statically possible configuration
 * lacks the required intent.  Dynamic or branch-dependent configuration
 * is represented as explicit possibilities: `known` intents are present
 * in that possibility, `unknown` means more intents may be present, and
 * `mayRemove` means an unresolved operation may revoke a known intent
 * (for example a dynamic spread after `intents`, or `.remove(dynamic)`).
 * Additive unknowns (a dynamic array element) therefore do not taint a
 * configuration that already definitely contains the required intent,
 * while revocable unknowns do.  Anything unresolved is at most an
 * informational INTENT000 note, never a definite error.
 *
 * Flow is position-aware: straight-line reassignments/mutations before
 * the relevant use (construction for source intents/options, registration
 * for the client/event bindings) replace/apply, conditional or
 * other-function mutations become alternative possibilities, and source
 * mutations after construction are ignored because discord.js copies
 * intents into a frozen IntentsBitField in the Client constructor.
 * Discarded `client.options.intents.add/remove(...)` calls are no-ops
 * for the same reason; only assigning `client.options.intents = ...`
 * (before login) changes the configured intents.
 */

const LISTENER_METHODS = new Set([
  "on",
  "once",
  "addListener",
  "prependListener",
  "prependOnceListener",
]);

const KNOWN_DISCORD_EXPORTS = new Set([
  "Client",
  "Events",
  "GatewayIntentBits",
  "IntentsBitField",
  "Message",
  "PermissionFlagsBits",
]);

interface IntentPossibility {
  known: Set<string>;
  unknown: boolean;
  mayRemove: boolean;
}

/** Branch possibilities for an intents value; always non-empty. */
type IntentValue = IntentPossibility[];

interface BindingValue {
  expr?: ts.Expression;
  rest?: ts.Expression[];
  env: Env;
  useNode: ts.Node;
  missing?: boolean;
}

type Env = Map<string, BindingValue>;

interface EvalCtx {
  env: Env;
  /** Cutoff for identifier reassignments (capture point). */
  bindingUse: ts.Node;
  /** Cutoff for mutations of captured objects (construction point). */
  mutationUse: ts.Node;
  visited: Set<string>;
  currentOptions?: { originKey: string; possibilities: IntentValue };
}

interface OptionsTransform {
  node: ts.BinaryExpression;
  rhs: ts.Expression;
  env: Env;
  conditional: boolean;
  originKey: string;
}

interface ClientAlt {
  construction: ts.NewExpression;
  env: Env;
  originKey: string;
  transforms: OptionsTransform[];
}

interface ClientContext {
  key: string;
  locationNode: ts.Node;
  alts: ClientAlt[];
  unknownClient: boolean;
  transforms: OptionsTransform[];
}

interface ClientConfig {
  key: string;
  locationNode: ts.Node;
  possibilities: IntentValue;
  unknownClient: boolean;
  unresolvedNeeds: number;
}

interface Registration {
  contexts: ClientContext[];
  event: string;
  call: ts.CallExpression;
  handler: ts.Expression | undefined;
}

type FunctionLike =
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.ArrowFunction
  | ts.FunctionExpression
  | ts.GetAccessorDeclaration
  | ts.SetAccessorDeclaration
  | ts.ConstructorDeclaration;

type FlowKind =
  | "straightline"
  | "conditional"
  | "other"
  | "after"
  | "dead";

export function runIntentRules(project: LoadedProject): Diagnostic[] {
  return new IntentAnalyzer(project).run();
}

function poss(
  known: Iterable<string> = [],
  unknown = false,
  mayRemove = false,
): IntentPossibility {
  return { known: new Set(known), unknown, mayRemove };
}

function clonePoss(p: IntentPossibility): IntentPossibility {
  return poss(p.known, p.unknown, p.mayRemove);
}

function dedupePossibilities(values: IntentValue): IntentValue {
  const seen = new Map<string, IntentPossibility>();
  for (const value of values) {
    const key = `${[...value.known].sort().join(",")}|${value.unknown ? 1 : 0}|${value.mayRemove ? 1 : 0}`;
    if (!seen.has(key)) seen.set(key, clonePoss(value));
  }
  const result = [...seen.values()];
  if (result.length <= 16) return result.length > 0 ? result : [poss([], true)];
  // Cap branch explosion conservatively: intersection + unknown.
  let known = new Set(result[0]?.known ?? []);
  for (const value of result.slice(1)) {
    known = new Set([...known].filter((name) => value.known.has(name)));
  }
  return [poss(known, true, result.some((value) => value.mayRemove))];
}

function unionPossibilities(a: IntentValue, b: IntentValue): IntentValue {
  return dedupePossibilities([...a, ...b]);
}

/**
 * Additive combination: intents from both sides are present.
 *
 * `mayRemove` is scoped to the side that carries it: a revocable
 * component (for example a dynamic element, or `bits.remove(dynamic)`)
 * may fail to contribute its own known intents, but it cannot revoke
 * intents another component definitely contributes, so
 * `[GuildMembers, dynamicFlag]` still definitely has GuildMembers.
 * Only known intents from non-revocable sides stay definite; known
 * intents contributed solely by a revocable side become `unknown`
 * (possibly present) instead of tainting the whole combination.
 */
function combineAdditive(a: IntentValue, b: IntentValue): IntentValue {
  const out: IntentValue = [];
  for (const left of a) {
    for (const right of b) {
      const definite = new Set<string>([
        ...(left.mayRemove ? [] : left.known),
        ...(right.mayRemove ? [] : right.known),
      ]);
      const uncertainExtras =
        (left.mayRemove &&
          [...left.known].some((name) => !definite.has(name))) ||
        (right.mayRemove &&
          [...right.known].some((name) => !definite.has(name)));
      out.push(
        poss(
          definite,
          left.unknown || right.unknown || uncertainExtras,
          false,
        ),
      );
    }
  }
  return dedupePossibilities(out);
}

function applyAdd(base: IntentValue, added: IntentValue): IntentValue {
  return combineAdditive(base, added);
}

function applyRemove(base: IntentValue, removed: IntentValue): IntentValue {
  const out: IntentValue = [];
  for (const left of base) {
    for (const right of removed) {
      const known = new Set(
        [...left.known].filter((name) => !right.known.has(name)),
      );
      out.push(
        poss(
          known,
          left.unknown || right.unknown || right.mayRemove,
          left.mayRemove || right.unknown || right.mayRemove,
        ),
      );
    }
  }
  return dedupePossibilities(out);
}

function unknownIntentValue(): IntentValue {
  return [poss([], true)];
}

function revocableValue(base: IntentValue): IntentValue {
  return dedupePossibilities(
    base.map((p) => poss(p.known, true, true)),
  );
}

class IntentAnalyzer {
  readonly #project: LoadedProject;
  readonly #checker: ts.TypeChecker;
  readonly #diagnostics: Diagnostic[] = [];
  readonly #configs = new Map<string, ClientConfig>();
  readonly #declarationCache = new Map<string, ts.Declaration | undefined>();
  readonly #discordNameCache = new Map<string, string | undefined>();
  readonly #functionCache = new Map<string, FunctionLike[]>();
  readonly #activeParameterCallsites = new Set<string>();
  #calls: ts.CallExpression[] | undefined;
  #news: ts.NewExpression[] | undefined;
  #assignments: ts.BinaryExpression[] | undefined;
  #deletes: ts.DeleteExpression[] | undefined;
  #globalOptionsTransforms:
    | { transform: OptionsTransform; originKeys: Set<string>; constructionKeys: Set<string> }[]
    | undefined;

  constructor(project: LoadedProject) {
    this.#project = project;
    this.#checker = project.checker;
  }

  run(): Diagnostic[] {
    const registrations: Registration[] = [];
    for (const call of this.#allCalls()) {
      const registration = this.#asRegistration(call);
      if (registration !== undefined) registrations.push(registration);
    }
    const emittedErrors = new Set<string>();
    const emittedWarnings = new Set<string>();
    for (const registration of registrations) {
      this.#checkRegistration(registration, emittedErrors, emittedWarnings);
    }
    const emittedUnknown = new Set<string>();
    for (const config of this.#configs.values()) {
      if (config.unresolvedNeeds === 0) continue;
      const location = this.#location(config.locationNode);
      const dedupe = `${location.path}:${location.startLine}:${location.startColumn}`;
      if (emittedUnknown.has(dedupe)) continue;
      emittedUnknown.add(dedupe);
      this.#diagnostics.push({
        ruleId: "INTENT000",
        category: "configuration",
        severity: "info",
        confidence: "low",
        message:
          "Could not statically verify the Gateway intents of this Client",
        location,
        evidence:
          "Part of this Client's intents configuration is dynamic or could not be resolved, so lintcord cannot tell whether the registered events have the intents they need.",
        remediation:
          "Declare the intents as a statically visible array of GatewayIntentBits values (or a constant lintcord can follow) to enable missing-intent checks for this Client.",
      });
    }
    return this.#diagnostics;
  }

  #baseCtx(useNode: ts.Node): EvalCtx {
    return {
      env: new Map(),
      bindingUse: useNode,
      mutationUse: useNode,
      visited: new Set(),
    };
  }

  #ctx(ctx: EvalCtx, partial: Partial<EvalCtx>): EvalCtx {
    return { ...ctx, ...partial };
  }

  // ------------------------------------------------------------------
  // Indexes (built once, iterative traversal)
  // ------------------------------------------------------------------

  #index(): void {
    if (this.#calls !== undefined) return;
    const calls: ts.CallExpression[] = [];
    const news: ts.NewExpression[] = [];
    const assignments: ts.BinaryExpression[] = [];
    const deletes: ts.DeleteExpression[] = [];
    for (const sourceFile of this.#project.sourceFiles) {
      const stack: ts.Node[] = [sourceFile];
      while (stack.length > 0) {
        const node = stack.pop() as ts.Node;
        if (ts.isCallExpression(node)) calls.push(node);
        else if (ts.isNewExpression(node)) news.push(node);
        else if (
          ts.isBinaryExpression(node) &&
          node.operatorToken.kind >= ts.SyntaxKind.EqualsToken &&
          node.operatorToken.kind <= ts.SyntaxKind.CaretEqualsToken
        ) {
          assignments.push(node);
        } else if (ts.isDeleteExpression(node)) deletes.push(node);
        const children: ts.Node[] = [];
        node.forEachChild((child) => {
          children.push(child);
        });
        for (let i = children.length - 1; i >= 0; i -= 1) {
          stack.push(children[i] as ts.Node);
        }
      }
    }
    const byPos = (a: ts.Node, b: ts.Node): number =>
      a.getSourceFile().fileName.localeCompare(b.getSourceFile().fileName) ||
      a.pos - b.pos;
    calls.sort(byPos);
    news.sort(byPos);
    assignments.sort(byPos);
    deletes.sort(byPos);
    this.#calls = calls;
    this.#news = news;
    this.#assignments = assignments;
    this.#deletes = deletes;
  }

  #allCalls(): ts.CallExpression[] {
    this.#index();
    return this.#calls as ts.CallExpression[];
  }

  #allNews(): ts.NewExpression[] {
    this.#index();
    return this.#news as ts.NewExpression[];
  }

  #allAssignments(): ts.BinaryExpression[] {
    this.#index();
    return this.#assignments as ts.BinaryExpression[];
  }

  #allDeletes(): ts.DeleteExpression[] {
    this.#index();
    return this.#deletes as ts.DeleteExpression[];
  }

  // ------------------------------------------------------------------
  // Registration collection and checks
  // ------------------------------------------------------------------

  #asRegistration(call: ts.CallExpression): Registration | undefined {
    const callee = this.#unwrap(call.expression);
    if (
      (!ts.isPropertyAccessExpression(callee) &&
        !ts.isElementAccessExpression(callee)) ||
      !LISTENER_METHODS.has(this.#memberName(callee) ?? "")
    ) {
      return undefined;
    }
    const eventArgument = call.arguments[0];
    if (eventArgument === undefined) return undefined;
    const event = this.#resolveEventName(
      eventArgument,
      this.#baseCtx(call),
    );
    if (event === undefined) return undefined;
    const contexts = this.#resolveClientContexts(
      callee.expression,
      this.#baseCtx(call),
    );
    if (contexts.length === 0) return undefined;
    return { contexts, event, call, handler: call.arguments[1] };
  }

  #configFor(context: ClientContext): ClientConfig {
    const altKey = context.alts
      .map(
        (alt) =>
          `${alt.originKey}@${this.#nodeKey(alt.construction)}[${this.#envKey(alt.env)}]`,
      )
      .join(";");
    const transformKey = [
      ...context.alts.flatMap((alt) => alt.transforms),
      ...context.transforms,
    ]
      .map((t) => `${this.#nodeKey(t.node)}${t.conditional ? "?" : ""}`)
      .join(";");
    const key = `${context.key}|${altKey}|${transformKey}|${context.unknownClient ? "u" : ""}`;
    const existing = this.#configs.get(key);
    if (existing !== undefined) return existing;
    let possibilities: IntentValue = [];
    const applied = new Set<string>(
      [...context.alts.flatMap((alt) => alt.transforms), ...context.transforms].map(
        (t) => this.#nodeKey(t.node),
      ),
    );
    for (const alt of context.alts) {
      let value = this.#extractAltIntents(alt);
      for (const transform of alt.transforms) {
        value = this.#applyOptionsTransform(value, transform);
      }
      // Global `x.options.intents = ...` assignments for this instance.
      for (const entry of this.#optionsTransformsGlobal()) {
        if (applied.has(this.#nodeKey(entry.transform.node))) continue;
        const matchesOrigin = entry.originKeys.has(alt.originKey);
        const matchesConstruction =
          entry.constructionKeys.has(this.#nodeKey(alt.construction)) &&
          this.#enclosingFunction(entry.transform.node) ===
            this.#enclosingFunction(alt.construction);
        if (matchesOrigin || matchesConstruction) {
          value = this.#applyOptionsTransform(value, {
            ...entry.transform,
            env: matchesConstruction && !matchesOrigin ? alt.env : entry.transform.env,
          });
        }
      }
      possibilities = unionPossibilities(possibilities, value);
    }
    for (const transform of context.transforms) {
      possibilities = this.#applyOptionsTransform(possibilities, transform);
    }
    if (possibilities.length === 0) possibilities = unknownIntentValue();
    const config: ClientConfig = {
      key,
      locationNode: context.locationNode,
      possibilities,
      unknownClient: context.unknownClient,
      unresolvedNeeds: 0,
    };
    this.#configs.set(key, config);
    return config;
  }

  #envKey(env: Env, depth = 0): string {
    if (depth > 3) return "…";
    return [...env.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([key, value]) => {
        const exprKey = value.missing
          ? "missing"
          : value.rest !== undefined
            ? `...${value.rest.map((e) => this.#nodeKey(e)).join(",")}`
            : value.expr !== undefined
              ? this.#nodeKey(value.expr)
              : "?";
        return `${key}=${exprKey}(${this.#envKey(value.env, depth + 1)})`;
      })
      .join(",");
  }

  #applyOptionsTransform(
    base: IntentValue,
    transform: OptionsTransform,
  ): IntentValue {
    const ctx: EvalCtx = {
      env: transform.env,
      bindingUse: transform.node,
      mutationUse: transform.node,
      visited: new Set(),
      currentOptions: {
        originKey: transform.originKey,
        possibilities: base,
      },
    };
    const assigned = this.#resolveIntentsExpression(transform.rhs, ctx);
    if (!transform.conditional) return assigned;
    return unionPossibilities(base, assigned);
  }

  #checkRegistration(
    registration: Registration,
    emittedErrors: Set<string>,
    emittedWarnings: Set<string>,
  ): void {
    const requirement = requirementForEvent(registration.event);
    for (const context of registration.contexts) {
      const config = this.#configFor(context);
      if (requirement !== undefined) {
        const required = requirement.requiredAnyOf;
        const definitelySatisfied =
          !config.unknownClient &&
          config.possibilities.every(
            (p) =>
              !p.mayRemove && required.some((name) => p.known.has(name)),
          );
        const possiblySatisfied =
          config.unknownClient ||
          config.possibilities.some(
            (p) =>
              p.unknown ||
              p.mayRemove ||
              required.some((name) => p.known.has(name)),
          );
        if (!possiblySatisfied) {
          const dedupe = `${requirement.ruleId}:${this.#nodeKey(registration.call)}`;
          if (!emittedErrors.has(dedupe)) {
            emittedErrors.add(dedupe);
            this.#diagnostics.push(
              this.#missingIntentDiagnostic(registration, requirement),
            );
          }
        } else if (!definitelySatisfied) {
          config.unresolvedNeeds += 1;
        }
      }
      this.#checkMessageContent(registration, config, emittedWarnings);
    }
  }

  #missingIntentDiagnostic(
    registration: Registration,
    requirement: NonNullable<ReturnType<typeof requirementForEvent>>,
  ): Diagnostic {
    const { event, call } = registration;
    const required = requirement.requiredAnyOf;
    const privileged = required.some(
      (name) => intentByName(name)?.privileged === true,
    );
    const intentList = required
      .map((name) => `GatewayIntentBits.${name}`)
      .join(" or ");
    const limitations: string[] = [];
    if (privileged) {
      limitations.push(
        "Privileged intent: also enable it in the Discord Developer Portal (not verifiable from source).",
      );
    }
    if (requirement.caveat !== undefined) limitations.push(requirement.caveat);
    return {
      ruleId: requirement.ruleId,
      category: "intent",
      severity: "error",
      confidence: "high",
      message:
        required.length === 1
          ? `Missing Gateway intent: ${required[0]}`
          : `Missing Gateway intent: one of ${required.join(", ")}`,
      location: this.#location(call),
      trigger: event,
      evidence:
        `Discord only delivers the ${event} event to apps that identify with ` +
        `${required.length === 1 ? `the ${required[0]} intent` : `one of the ${required.join(" / ")} intents`}, ` +
        `and this Client's statically visible intents do not include it. ` +
        `Reference: ${GATEWAY_INTENTS_DOCS_URL}` +
        (privileged ? ` and ${PRIVILEGED_INTENTS_DOCS_URL}` : ""),
      remediation: `Include ${intentList} in this Client's intents option.`,
      ...(limitations.length > 0
        ? { limitation: limitations.join(" ") }
        : {}),
    };
  }

  // ------------------------------------------------------------------
  // MessageContent (INTENT003)
  // ------------------------------------------------------------------

  #checkMessageContent(
    registration: Registration,
    config: ClientConfig,
    emittedWarnings: Set<string>,
  ): void {
    const { event, handler } = registration;
    if (handler === undefined) return;
    let guildIntent: string;
    let dmIntent: string | undefined;
    let kind: "message" | "reaction" | "collection";
    let indexes: readonly number[];
    if (event === "messageCreate") {
      guildIntent = "GuildMessages"; dmIntent = "DirectMessages";
      kind = "message"; indexes = [0];
    } else if (event === "messageUpdate") {
      guildIntent = "GuildMessages"; dmIntent = "DirectMessages";
      kind = "message"; indexes = [0, 1];
    } else if (event === "messageDelete") {
      guildIntent = "GuildMessages"; dmIntent = "DirectMessages";
      kind = "message"; indexes = [0];
    } else if (
      event === "messageReactionAdd" ||
      event === "messageReactionRemove" ||
      event === "messageReactionRemoveAll" ||
      event === "messageReactionRemoveEmoji"
    ) {
      guildIntent = "GuildMessageReactions";
      dmIntent = "DirectMessageReactions";
      kind = "reaction"; indexes = [0];
    } else if (event === "messageDeleteBulk") {
      guildIntent = "GuildMessages"; dmIntent = undefined;
      kind = "collection"; indexes = [0];
    } else {
      return;
    }
    const accesses = this.#findMessageContentAccesses(handler, indexes, kind);
    if (accesses.length === 0) return;
    let definiteWarning = false;
    let unresolved = false;
    const possibilities = config.unknownClient
      ? [...config.possibilities, poss([], true, true)]
      : config.possibilities;
    for (const p of possibilities) {
      const hasContent = p.known.has("MessageContent") && !p.mayRemove;
      if (hasContent) continue;
      const guildDefinite = p.known.has(guildIntent) && !p.mayRemove;
      const guildPossible =
        p.known.has(guildIntent) || p.unknown || p.mayRemove;
      const dmOnlyDefinite =
        dmIntent !== undefined &&
        p.known.has(dmIntent) &&
        !p.known.has(guildIntent) &&
        !p.unknown &&
        !p.mayRemove;
      if (dmOnlyDefinite) continue;
      const contentMissingDefinite =
        !p.known.has("MessageContent") && !p.unknown && !p.mayRemove;
      // Warn even when the guild intent is also missing (common in
      // untyped JavaScript bots): adding GuildMessages alone would
      // still leave message.content empty without MessageContent.
      if (contentMissingDefinite && (guildDefinite || !guildPossible)) {
        definiteWarning = true;
      }
      else unresolved = true;
    }
    if (definiteWarning) {
      const dedupe = `INTENT003:${this.#nodeKey(registration.call)}`;
      if (emittedWarnings.has(dedupe)) return;
      emittedWarnings.add(dedupe);
      const first = (accesses[0] as { node: ts.Node }).node;
      const fields = [...new Set(accesses.map((a) => a.field))];
      this.#diagnostics.push({
        ruleId: "INTENT003",
        category: "intent",
        severity: "warning",
        confidence: "medium",
        message:
          "Message content fields read without the MessageContent intent",
        location: this.#location(first),
        trigger: event,
        evidence:
          `This ${event} handler reads ${fields.map((field) => `message.${field}`).join(", ")}, ` +
          `which Discord only populates for apps with the privileged MessageContent intent. ` +
          `Reference: ${MESSAGE_CONTENT_DOCS_URL}`,
        remediation:
          "Include GatewayIntentBits.MessageContent in this Client's intents option, and enable the privileged intent in the Discord Developer Portal.",
        limitation:
          "Exceptions: the app's own messages, DMs with the app, and messages mentioning the app still carry content. The Developer Portal setting is not verifiable from source.",
      });
    } else if (unresolved) {
      config.unresolvedNeeds += 1;
    }
  }

  #findMessageContentAccesses(
    handler: ts.Expression,
    parameterIndexes: readonly number[],
    kind: "message" | "reaction" | "collection",
  ): { node: ts.Node; field: string }[] {
    const accesses: { node: ts.Node; field: string }[] = [];
    for (const fn of this.#resolveHandlerFunctions(handler, new Set())) {
      if (fn.body === undefined) continue;
      const scope: MessageScope = {
        message: new Set(),
        reaction: new Set(),
        collection: new Set(),
        guarded: new Set(),
        bound: new Set(),
      };
      for (const index of parameterIndexes) {
        const parameter = fn.parameters[index];
        if (parameter === undefined) continue;
        this.#bindTrackedParameter(parameter, kind, scope, accesses);
      }
      this.#scanMessageBody(fn.body, scope, accesses, new Set());
    }
    return accesses;
  }

  #bindTrackedParameter(
    parameter: ts.ParameterDeclaration,
    kind: "message" | "reaction" | "collection",
    scope: MessageScope,
    accesses: { node: ts.Node; field: string }[],
  ): void {
    const boundNames = new Set<string>();
    this.#boundNames(parameter.name, boundNames);
    for (const name of boundNames) scope.bound.add(name);
    if (ts.isIdentifier(parameter.name)) {
      scope[kind].add(parameter.name.text);
      return;
    }
    if (ts.isObjectBindingPattern(parameter.name) && kind === "message") {
      for (const element of parameter.name.elements) {
        const field = this.#bindingFieldName(element);
        if (field !== undefined && MESSAGE_CONTENT_FIELDS.includes(field)) {
          accesses.push({ node: element, field });
        }
      }
    }
    if (ts.isObjectBindingPattern(parameter.name) && kind === "reaction") {
      // ({ message }) => message.content
      for (const element of parameter.name.elements) {
        if (
          this.#bindingFieldName(element) === "message" &&
          ts.isIdentifier(element.name)
        ) {
          scope.message.add(element.name.text);
        }
      }
    }
  }

  #bindingFieldName(element: ts.BindingElement): string | undefined {
    const name = element.propertyName ?? element.name;
    return ts.isIdentifier(name) ||
      ts.isStringLiteral(name) ||
      ts.isNumericLiteral(name)
      ? name.text
      : undefined;
  }

  #boundNames(name: ts.BindingName, into: Set<string>): void {
    if (ts.isIdentifier(name)) {
      into.add(name.text);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) this.#boundNames(element.name, into);
    }
  }

  #cloneScope(scope: MessageScope): MessageScope {
    return {
      message: new Set(scope.message),
      reaction: new Set(scope.reaction),
      collection: new Set(scope.collection),
      guarded: new Set(scope.guarded),
      bound: new Set(scope.bound),
    };
  }

  #shadowScope(scope: MessageScope, names: Set<string>): MessageScope {
    const next = this.#cloneScope(scope);
    for (const name of names) {
      next.message.delete(name);
      next.reaction.delete(name);
      next.collection.delete(name);
      next.guarded.delete(name);
    }
    return next;
  }

  /** Is this expression a tracked Message (or reaction.message etc.)? */
  #isMessageExpression(
    expression: ts.Expression,
    scope: MessageScope,
    visited: Set<string>,
  ): boolean {
    const expr = this.#unwrap(expression);
    if (ts.isIdentifier(expr)) return scope.message.has(expr.text);
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      if (this.#memberName(expr) === "message") {
        const owner = this.#unwrap(expr.expression);
        if (ts.isIdentifier(owner) && scope.reaction.has(owner.text)) {
          return true;
        }
      }
      return false;
    }
    if (ts.isCallExpression(expr)) {
      const callee = this.#unwrap(expr.expression);
      if (
        ts.isPropertyAccessExpression(callee) ||
        ts.isElementAccessExpression(callee)
      ) {
        const method = this.#memberName(callee);
        if (
          (method === "first" || method === "last" || method === "at" ||
            method === "get" || method === "find") &&
          this.#isCollectionExpression(callee.expression, scope, visited)
        ) {
          return true;
        }
        if (
          method === "fetch" &&
          this.#isMessageExpression(callee.expression, scope, visited)
        ) {
          return false; // a Promise<Message>, handled via .then
        }
      }
      // identity(message) / helper returning its message argument.
      for (const fn of this.#resolveFunctionDeclarations(
        expr.expression,
        this.#baseCtx(expr),
      )) {
        const key = `ret:${this.#nodeKey(fn)}`;
        if (visited.has(key) || fn.body === undefined) continue;
        const inner = this.#cloneScope(scope);
        let mapped = false;
        fn.parameters.forEach((parameter, index) => {
          const argument = expr.arguments[index];
          if (argument === undefined || !ts.isIdentifier(parameter.name)) return;
          if (this.#isMessageExpression(argument, scope, visited)) {
            inner.message.add(parameter.name.text);
            mapped = true;
          }
        });
        if (!mapped && ![...scope.message].some((n) => this.#functionCaptures(fn, n))) {
          continue;
        }
        const nextVisited = new Set(visited);
        nextVisited.add(key);
        for (const returned of this.#functionReturnExpressions(fn)) {
          if (this.#isMessageExpression(returned, inner, nextVisited)) {
            return true;
          }
        }
      }
      return false;
    }
    if (ts.isConditionalExpression(expr)) {
      return (
        this.#isMessageExpression(expr.whenTrue, scope, visited) &&
        this.#isMessageExpression(expr.whenFalse, scope, visited)
      );
    }
    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return (
        this.#isMessageExpression(expr.left, scope, visited) ||
        this.#isMessageExpression(expr.right, scope, visited)
      );
    }
    if (ts.isAwaitExpression(expr)) {
      const inner = this.#unwrap(expr.expression);
      if (ts.isCallExpression(inner)) {
        const callee = this.#unwrap(inner.expression);
        if (
          (ts.isPropertyAccessExpression(callee) ||
            ts.isElementAccessExpression(callee)) &&
          this.#memberName(callee) === "fetch" &&
          this.#isMessageExpression(callee.expression, scope, visited)
        ) {
          return true;
        }
      }
      return this.#isMessageExpression(expr.expression, scope, visited);
    }
    if (ts.isElementAccessExpression(expr)) return false;
    return false;
  }

  #functionCaptures(fn: FunctionLike, name: string): boolean {
    let found = false;
    const visit = (node: ts.Node): void => {
      if (found) return;
      if (ts.isIdentifier(node) && node.text === name) found = true;
      node.forEachChild(visit);
    };
    if (fn.body !== undefined) visit(fn.body);
    return found;
  }

  #isCollectionExpression(
    expression: ts.Expression,
    scope: MessageScope,
    visited: Set<string>,
  ): boolean {
    const expr = this.#unwrap(expression);
    if (ts.isIdentifier(expr)) return scope.collection.has(expr.text);
    if (ts.isArrayLiteralExpression(expr)) {
      return expr.elements.some((element) =>
        this.#isMessageExpression(
          ts.isSpreadElement(element) ? element.expression : element,
          scope,
          visited,
        ),
      );
    }
    if (ts.isCallExpression(expr)) {
      const callee = this.#unwrap(expr.expression);
      if (
        (ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
        ["values", "keys", "filter", "map"].includes(
          this.#memberName(callee) ?? "",
        ) &&
        this.#isCollectionExpression(callee.expression, scope, visited)
      ) {
        return this.#memberName(callee) !== "keys";
      }
      if (
        ts.isIdentifier(callee) &&
        callee.text === "Array" &&
        false
      ) {
        return false;
      }
      // Array.from(messages)
      if (
        (ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
        this.#memberName(callee) === "from" &&
        ts.isIdentifier(this.#unwrap(callee.expression)) &&
        (this.#unwrap(callee.expression) as ts.Identifier).text === "Array" &&
        expr.arguments[0] !== undefined
      ) {
        return this.#isCollectionExpression(
          expr.arguments[0],
          scope,
          visited,
        );
      }
    }
    return false;
  }

  /**
   * Scope-aware scan for gated-field reads. Nested functions are only
   * scanned when actually invoked (called with a tracked argument,
   * passed as a callback, or returned), so a never-called closure that
   * mentions message.content is not a finding. Forwarding calls into
   * project helpers are followed with the tracked argument mapped to
   * the helper's parameter.
   */
  #scanMessageBody(
    node: ts.Node,
    scope: MessageScope,
    accesses: { node: ts.Node; field: string }[],
    visited: Set<string>,
  ): MessageScope {
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const scoped = this.#cloneScope(scope);
      for (const statement of node.statements) {
        this.#scanMessageBody(statement, scoped, accesses, visited);
        this.#applyMessageBinding(statement, scoped, accesses, visited);
        this.#applyGuard(statement, scoped);
      }
      return scoped;
    }
    if (
      ts.isArrowFunction(node) ||
      ts.isFunctionExpression(node) ||
      ts.isFunctionDeclaration(node) ||
      ts.isMethodDeclaration(node) ||
      ts.isGetAccessorDeclaration(node) ||
      ts.isSetAccessorDeclaration(node) ||
      ts.isConstructorDeclaration(node)
    ) {
      // A function value by itself does not read anything. Call sites
      // and callback positions scan it through #scanFunctionValue.
      for (const parameter of node.parameters) {
        if (parameter.initializer !== undefined) {
          this.#scanMessageBody(parameter.initializer, scope, accesses, visited);
        }
      }
      return scope;
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      return scope;
    }
    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node)
    ) {
      const shadowedNames = new Set<string>();
      let loopKind: "message" | undefined;
      if (ts.isForOfStatement(node)) {
        this.#scanMessageBody(node.expression, scope, accesses, visited);
        if (this.#isCollectionExpression(node.expression, scope, visited)) {
          loopKind = "message";
        }
      } else if (ts.isForInStatement(node)) {
        this.#scanMessageBody(node.expression, scope, accesses, visited);
      }
      if (
        node.initializer !== undefined &&
        ts.isVariableDeclarationList(node.initializer)
      ) {
        for (const declaration of node.initializer.declarations) {
          this.#boundNames(declaration.name, shadowedNames);
          if (declaration.initializer !== undefined) {
            this.#scanMessageBody(declaration.initializer, scope, accesses, visited);
          }
        }
      } else if (node.initializer !== undefined) {
        this.#scanMessageBody(node.initializer, scope, accesses, visited);
      }
      const inner = this.#shadowScope(scope, shadowedNames);
      if (loopKind === "message" && node.initializer !== undefined &&
        ts.isVariableDeclarationList(node.initializer)) {
        for (const declaration of node.initializer.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            inner.message.add(declaration.name.text);
          }
        }
      }
      if (ts.isForStatement(node)) {
        if (node.condition !== undefined) {
          this.#scanMessageBody(node.condition, inner, accesses, visited);
        }
        if (node.incrementor !== undefined) {
          this.#scanMessageBody(node.incrementor, inner, accesses, visited);
        }
      }
      const loopFinal = this.#scanBranchStatement(
        node.statement,
        inner,
        accesses,
        visited,
      );
      for (const name of loopFinal.message) {
        if (scope.bound.has(name)) scope.message.add(name);
      }
      return scope;
    }
    if (ts.isCatchClause(node)) {
      const bound = new Set<string>();
      if (node.variableDeclaration !== undefined) {
        this.#boundNames(node.variableDeclaration.name, bound);
      }
      this.#scanMessageBody(
        node.block,
        this.#shadowScope(scope, bound),
        accesses,
        visited,
      );
      return scope;
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer !== undefined) {
        this.#scanMessageBody(node.initializer, scope, accesses, visited);
      }
      return scope;
    }
    if (ts.isIfStatement(node)) {
      this.#scanMessageBody(node.expression, scope, accesses, visited);
      const guardedNames = this.#guardedNamesWhenFalse(node.expression, scope);
      const thenScope = this.#cloneScope(scope);
      for (const name of this.#guardedNamesWhenTrue(node.expression, scope)) {
        thenScope.guarded.add(name);
      }
      const thenFinal = this.#scanBranchStatement(
        node.thenStatement,
        thenScope,
        accesses,
        visited,
      );
      let elseFinal: MessageScope | undefined;
      if (node.elseStatement !== undefined) {
        const elseScope = this.#cloneScope(scope);
        for (const name of guardedNames) elseScope.guarded.add(name);
        elseFinal = this.#scanBranchStatement(
          node.elseStatement,
          elseScope,
          accesses,
          visited,
        );
      }
      // An alias to an outer variable that may have become the message
      // in a branch is still possibly the message afterwards. Names
      // declared inside the branch do not leak.
      const branchScopes = [
        thenFinal,
        ...(elseFinal !== undefined ? [elseFinal] : []),
      ];
      for (const branch of branchScopes) {
        for (const name of branch.message) {
          if (scope.bound.has(name)) scope.message.add(name);
        }
        for (const name of branch.reaction) {
          if (scope.bound.has(name)) scope.reaction.add(name);
        }
        for (const name of branch.collection) {
          if (scope.bound.has(name)) scope.collection.add(name);
        }
      }
      return scope;
    }
    if (ts.isReturnStatement(node)) {
      if (node.expression !== undefined) {
        const returned = this.#unwrap(node.expression);
        if (
          ts.isArrowFunction(returned) ||
          ts.isFunctionExpression(returned)
        ) {
          this.#scanFunctionValue(returned, scope, accesses, visited, new Map());
        } else {
          this.#scanMessageBody(node.expression, scope, accesses, visited);
        }
      }
      return scope;
    }
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const right = this.#unwrap(node.right);
      if (ts.isObjectLiteralExpression(node.left)) {
        if (this.#isMessageExpression(right, scope, visited)) {
          for (const property of node.left.properties) {
            const field =
              property.name !== undefined &&
              (ts.isIdentifier(property.name) ||
                ts.isStringLiteral(property.name))
                ? property.name.text
                : undefined;
            if (
              field !== undefined &&
              MESSAGE_CONTENT_FIELDS.includes(field) &&
              !this.#isGuardedExpression(right, scope)
            ) {
              accesses.push({ node: property, field });
            }
          }
        }
        this.#scanMessageBody(node.right, scope, accesses, visited);
        return scope;
      }
      this.#scanMessageBody(node.right, scope, accesses, visited);
      if (!ts.isIdentifier(node.left)) {
        const left = node.left;
        const isDirectFieldWrite =
          (ts.isPropertyAccessExpression(left) ||
            ts.isElementAccessExpression(left)) &&
          this.#isMessageExpression(left.expression, scope, visited);
        if (!isDirectFieldWrite) {
          this.#scanMessageBody(left, scope, accesses, visited);
        }
      }
      return scope;
    }
    if (ts.isCallExpression(node)) {
      this.#scanCallForMessage(node, scope, accesses, visited);
      return scope;
    }
    if (
      (ts.isPropertyAccessExpression(node) ||
        ts.isElementAccessExpression(node)) &&
      this.#memberName(node) !== undefined &&
      MESSAGE_CONTENT_FIELDS.includes(this.#memberName(node) as string) &&
      this.#isMessageExpression(node.expression, scope, visited) &&
      !this.#isGuardedExpression(node.expression, scope)
    ) {
      accesses.push({ node, field: this.#memberName(node) as string });
    }
    node.forEachChild((child) => {
      this.#scanMessageBody(child, scope, accesses, visited);
    });
    return scope;
  }

  #scanBranchStatement(
    statement: ts.Statement,
    scope: MessageScope,
    accesses: { node: ts.Node; field: string }[],
    visited: Set<string>,
  ): MessageScope {
    const final = this.#scanMessageBody(statement, scope, accesses, visited);
    if (!ts.isBlock(statement)) {
      this.#applyMessageBinding(statement, final, accesses, visited);
    }
    return final;
  }  #isGuardedExpression(
    expression: ts.Expression,
    scope: MessageScope,
  ): boolean {
    const expr = this.#unwrap(expression);
    return ts.isIdentifier(expr) && scope.guarded.has(expr.text);
  }

  /** Names whose content is excepted when `condition` is true. */
  #guardedNamesWhenTrue(
    condition: ts.Expression,
    scope: MessageScope,
  ): Set<string> {
    const guarded = new Set<string>();
    const expr = this.#unwrap(condition);
    if (
      ts.isPrefixUnaryExpression(expr) &&
      expr.operator === ts.SyntaxKind.ExclamationToken
    ) {
      // if (!message.guild) { ...content is DM... }
      const inner = this.#unwrap(expr.operand);
      const name = this.#guildCheckName(inner, scope);
      if (name !== undefined) guarded.add(name);
      return guarded;
    }
    const mention = this.#mentionCheckName(expr, scope);
    if (mention !== undefined) guarded.add(mention);
    return guarded;
  }

  #guardedNamesWhenFalse(
    condition: ts.Expression,
    scope: MessageScope,
  ): Set<string> {
    const guarded = new Set<string>();
    const expr = this.#unwrap(condition);
    const name = this.#guildCheckName(expr, scope);
    if (name !== undefined) guarded.add(name);
    if (
      ts.isPrefixUnaryExpression(expr) &&
      expr.operator === ts.SyntaxKind.ExclamationToken
    ) {
      const mention = this.#mentionCheckName(
        this.#unwrap(expr.operand),
        scope,
      );
      if (mention !== undefined) guarded.add(mention);
    }
    return guarded;
  }

  #guildCheckName(
    expr: ts.Expression,
    scope: MessageScope,
  ): string | undefined {
    if (
      (ts.isPropertyAccessExpression(expr) ||
        ts.isElementAccessExpression(expr)) &&
      (this.#memberName(expr) === "guild" ||
        this.#memberName(expr) === "guildId")
    ) {
      const owner = this.#unwrap(expr.expression);
      if (ts.isIdentifier(owner) && scope.message.has(owner.text)) {
        return owner.text;
      }
    }
    return undefined;
  }

  #mentionCheckName(
    expr: ts.Expression,
    scope: MessageScope,
  ): string | undefined {
    // message.mentions.has(message.client.user.id)
    if (!ts.isCallExpression(expr)) return undefined;
    const callee = this.#unwrap(expr.expression);
    if (
      (!ts.isPropertyAccessExpression(callee) &&
        !ts.isElementAccessExpression(callee)) ||
      this.#memberName(callee) !== "has"
    ) {
      return undefined;
    }
    const mentions = this.#unwrap(callee.expression);
    if (
      (!ts.isPropertyAccessExpression(mentions) &&
        !ts.isElementAccessExpression(mentions)) ||
      this.#memberName(mentions) !== "mentions"
    ) {
      return undefined;
    }
    const owner = this.#unwrap(mentions.expression);
    if (!ts.isIdentifier(owner) || !scope.message.has(owner.text)) {
      return undefined;
    }
    const argument = expr.arguments[0];
    if (argument !== undefined && argument.getText().includes("client.user")) {
      return owner.text;
    }
    return undefined;
  }

  /** `if (message.guild) return;` guards the rest of the block. */
  #applyGuard(statement: ts.Statement, scope: MessageScope): void {
    if (!ts.isIfStatement(statement) || statement.elseStatement !== undefined) {
      return;
    }
    const then = statement.thenStatement;
    const exits =
      ts.isReturnStatement(then) ||
      ts.isThrowStatement(then) ||
      ts.isContinueStatement(then) ||
      ts.isBreakStatement(then) ||
      (ts.isBlock(then) &&
        then.statements.length > 0 &&
        (ts.isReturnStatement(then.statements[then.statements.length - 1] as ts.Statement) ||
          ts.isThrowStatement(then.statements[then.statements.length - 1] as ts.Statement)));
    if (!exits) return;
    for (const name of this.#guardedNamesWhenFalse(statement.expression, scope)) {
      scope.guarded.add(name);
    }
  }

  #scanCallForMessage(
    node: ts.CallExpression,
    scope: MessageScope,
    accesses: { node: ts.Node; field: string }[],
    visited: Set<string>,
  ): void {
    const callee = this.#unwrap(node.expression);
    // Collection callbacks: messages.forEach(m => m.content),
    // [message].forEach(...), messages.map/filter/find/...
    if (
      ts.isPropertyAccessExpression(callee) ||
      ts.isElementAccessExpression(callee)
    ) {
      const method = this.#memberName(callee) ?? "";
      const receiver = callee.expression;
      if (
        ["forEach", "map", "filter", "find", "some", "every", "flatMap"].includes(method) &&
        this.#isCollectionExpression(receiver, scope, visited)
      ) {
        this.#scanMessageBody(receiver, scope, accesses, visited);
        node.arguments.forEach((argument, index) => {
          if (index === 0) {
            this.#scanCallbackArgument(argument, scope, accesses, visited, "message");
          } else {
            this.#scanMessageBody(argument, scope, accesses, visited);
          }
        });
        return;
      }
      if (
        (method === "then" || method === "catch") &&
        ts.isCallExpression(this.#unwrap(receiver))
      ) {
        const innerCall = this.#unwrap(receiver) as ts.CallExpression;
        const innerCallee = this.#unwrap(innerCall.expression);
        if (
          (ts.isPropertyAccessExpression(innerCallee) ||
            ts.isElementAccessExpression(innerCallee)) &&
          this.#memberName(innerCallee) === "fetch" &&
          this.#isMessageExpression(innerCallee.expression, scope, visited)
        ) {
          this.#scanMessageBody(receiver, scope, accesses, visited);
          node.arguments.forEach((argument, index) => {
            if (index === 0 && method === "then") {
              this.#scanCallbackArgument(argument, scope, accesses, visited, "message");
            } else {
              this.#scanMessageBody(argument, scope, accesses, visited);
            }
          });
          return;
        }
      }
      // Array.from(messages, m => m.content)
      if (
        method === "from" &&
        ts.isIdentifier(this.#unwrap(receiver)) &&
        (this.#unwrap(receiver) as ts.Identifier).text === "Array" &&
        node.arguments[0] !== undefined &&
        this.#isCollectionExpression(node.arguments[0], scope, visited)
      ) {
        this.#scanMessageBody(node.arguments[0], scope, accesses, visited);
        if (node.arguments[1] !== undefined) {
          this.#scanCallbackArgument(node.arguments[1], scope, accesses, visited, "message");
        }
        return;
      }
    }
    // Forwarding into a project helper: logContent(message).
    const functions = this.#resolveFunctionDeclarations(
      node.expression,
      this.#baseCtx(node),
    );
    let followed = false;
    for (const fn of functions) {
      if (fn.body === undefined) continue;
      const mapping = new Map<number, "message" | "reaction" | "collection">();
      fn.parameters.forEach((_parameter, index) => {
        const argument = node.arguments[index];
        if (argument === undefined) return;
        if (this.#isMessageExpression(argument, scope, visited)) {
          mapping.set(index, "message");
        } else if (
          ts.isIdentifier(this.#unwrap(argument)) &&
          scope.reaction.has((this.#unwrap(argument) as ts.Identifier).text)
        ) {
          mapping.set(index, "reaction");
        } else if (this.#isCollectionExpression(argument, scope, visited)) {
          mapping.set(index, "collection");
        }
      });
      const captures = [...scope.message, ...scope.reaction, ...scope.collection]
        .some((name) => this.#functionCaptures(fn, name));
      if (mapping.size === 0 && !captures) continue;
      followed = true;
      this.#scanFunctionValue(fn, scope, accesses, visited, mapping);
    }
    // Scan callee receiver and arguments for direct gated reads and
    // callbacks passed to unknown functions (setTimeout(() => ...)).
    if (
      ts.isPropertyAccessExpression(callee) ||
      ts.isElementAccessExpression(callee)
    ) {
      this.#scanMessageBody(callee.expression, scope, accesses, visited);
    }
    for (const argument of node.arguments) {
      const unwrapped = this.#unwrap(argument);
      if (
        ts.isArrowFunction(unwrapped) ||
        ts.isFunctionExpression(unwrapped)
      ) {
        if (!followed) {
          this.#scanCallbackArgument(argument, scope, accesses, visited, undefined);
        }
      } else {
        this.#scanMessageBody(argument, scope, accesses, visited);
      }
    }
  }

  #scanCallbackArgument(
    argument: ts.Expression,
    scope: MessageScope,
    accesses: { node: ts.Node; field: string }[],
    visited: Set<string>,
    paramKind: "message" | undefined,
  ): void {
    const unwrapped = this.#unwrap(argument);
    if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
      const mapping = new Map<number, "message" | "reaction" | "collection">();
      if (paramKind !== undefined) mapping.set(0, paramKind);
      this.#scanFunctionValue(unwrapped, scope, accesses, visited, mapping);
      return;
    }
    for (const fn of this.#resolveHandlerFunctions(argument, new Set())) {
      const mapping = new Map<number, "message" | "reaction" | "collection">();
      if (paramKind !== undefined) mapping.set(0, paramKind);
      this.#scanFunctionValue(fn, scope, accesses, visited, mapping);
    }
  }

  #scanFunctionValue(
    fn: FunctionLike,
    outerScope: MessageScope,
    accesses: { node: ts.Node; field: string }[],
    visited: Set<string>,
    mapping: Map<number, "message" | "reaction" | "collection">,
  ): void {
    if (fn.body === undefined) return;
    const key = `fn:${this.#nodeKey(fn)}:${[...mapping.entries()].map(([i, k]) => `${i}:${k}`).join(",")}:${[...outerScope.message].sort().join(",")}`;
    if (visited.has(key)) return;
    const nextVisited = new Set(visited);
    nextVisited.add(key);
    const scope = this.#cloneScope(outerScope);
    fn.parameters.forEach((parameter, index) => {
      const bound = new Set<string>();
      this.#boundNames(parameter.name, bound);
      for (const name of bound) {
        scope.message.delete(name);
        scope.reaction.delete(name);
        scope.collection.delete(name);
        scope.guarded.delete(name);
      }
      const kind = mapping.get(index);
      if (kind !== undefined) {
        this.#bindTrackedParameter(parameter, kind, scope, accesses);
      }
      if (parameter.initializer !== undefined) {
        this.#scanMessageBody(parameter.initializer, outerScope, accesses, nextVisited);
      }
    });
    this.#scanMessageBody(fn.body, scope, accesses, nextVisited);
  }

  #applyMessageBinding(
    statement: ts.Statement,
    scope: MessageScope,
    accesses: { node: ts.Node; field: string }[],
    visited: Set<string>,
  ): void {
    const declarations: ts.VariableDeclaration[] = [];
    if (ts.isVariableStatement(statement)) {
      declarations.push(...statement.declarationList.declarations);
    }
    for (const declaration of declarations) {
      const declaredNames = new Set<string>();
      this.#boundNames(declaration.name, declaredNames);
      for (const name of declaredNames) scope.bound.add(name);
      const initializer =
        declaration.initializer === undefined
          ? undefined
          : this.#unwrap(declaration.initializer);
      if (ts.isIdentifier(declaration.name)) {
        const name = declaration.name.text;
        scope.message.delete(name);
        scope.reaction.delete(name);
        scope.collection.delete(name);
        scope.guarded.delete(name);
        if (initializer !== undefined) {
          if (this.#isMessageExpression(initializer, scope, visited)) {
            scope.message.add(name);
            if (this.#isGuardedExpression(initializer, scope)) {
              scope.guarded.add(name);
            }
          } else if (
            ts.isIdentifier(initializer) &&
            scope.reaction.has(initializer.text)
          ) {
            scope.reaction.add(name);
          } else if (
            this.#isCollectionExpression(initializer, scope, visited)
          ) {
            scope.collection.add(name);
          }
        }
      } else if (ts.isObjectBindingPattern(declaration.name)) {
        const fromMessage =
          initializer !== undefined &&
          this.#isMessageExpression(initializer, scope, visited);
        const fromReaction =
          initializer !== undefined &&
          ts.isIdentifier(initializer) &&
          scope.reaction.has(initializer.text);
        for (const element of declaration.name.elements) {
          const field = this.#bindingFieldName(element);
          if (
            fromMessage &&
            field !== undefined &&
            MESSAGE_CONTENT_FIELDS.includes(field) &&
            initializer !== undefined &&
            !this.#isGuardedExpression(initializer, scope)
          ) {
            accesses.push({ node: element, field });
          }
          if (
            fromReaction &&
            field === "message" &&
            ts.isIdentifier(element.name)
          ) {
            scope.message.add(element.name.text);
          }
        }
        const bound = new Set<string>();
        this.#boundNames(declaration.name, bound);
        for (const name of bound) {
          if (!scope.message.has(name) || !fromReaction) {
            // Destructured names shadow outer tracked names, except the
            // reaction.message binding added just above.
            if (!(fromReaction && scope.message.has(name))) {
              scope.message.delete(name);
            }
          }
          scope.reaction.delete(name);
          scope.collection.delete(name);
        }
      } else {
        const bound = new Set<string>();
        this.#boundNames(declaration.name, bound);
        for (const name of bound) {
          scope.message.delete(name);
          scope.reaction.delete(name);
          scope.collection.delete(name);
        }
        // const [m] = [message]
        if (
          ts.isArrayBindingPattern(declaration.name) &&
          initializer !== undefined &&
          ts.isArrayLiteralExpression(initializer)
        ) {
          declaration.name.elements.forEach((element, index) => {
            const value = initializer.elements[index];
            if (
              ts.isBindingElement(element) &&
              ts.isIdentifier(element.name) &&
              value !== undefined &&
              this.#isMessageExpression(value, scope, visited)
            ) {
              scope.message.add(element.name.text);
            }
          });
        }
      }
    }
    if (ts.isFunctionDeclaration(statement) && statement.name !== undefined) {
      scope.message.delete(statement.name.text);
      scope.reaction.delete(statement.name.text);
      scope.collection.delete(statement.name.text);
    }
    if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
      scope.message.delete(statement.name.text);
      scope.reaction.delete(statement.name.text);
      scope.collection.delete(statement.name.text);
    }
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(statement.expression.left)
    ) {
      const name = statement.expression.left.text;
      const right = this.#unwrap(statement.expression.right);
      const wasMessage = scope.message.has(name);
      if (this.#isMessageExpression(right, scope, visited)) {
        scope.message.add(name);
      } else if (wasMessage) {
        // Assignment in a straight-line statement kills the alias;
        // conditional assignments are handled by block scoping only
        // approximately (the name stays tracked inside the branch).
        scope.message.delete(name);
        scope.guarded.delete(name);
      }
    }
  }

  #resolveHandlerFunctions(
    handler: ts.Expression,
    visited: Set<string>,
  ): FunctionLike[] {
    const unwrapped = this.#unwrap(handler);
    if (ts.isConditionalExpression(unwrapped)) {
      return [
        ...this.#resolveHandlerFunctions(unwrapped.whenTrue, visited),
        ...this.#resolveHandlerFunctions(unwrapped.whenFalse, visited),
      ];
    }
    if (
      ts.isBinaryExpression(unwrapped) &&
      (unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return [
        ...this.#resolveHandlerFunctions(unwrapped.left, visited),
        ...this.#resolveHandlerFunctions(unwrapped.right, visited),
      ];
    }
    return this.#resolveFunctionDeclarations(handler, this.#baseCtx(handler));
  }

  // ------------------------------------------------------------------
  // Flow classification
  // ------------------------------------------------------------------

  #enclosingFunction(node: ts.Node): FunctionLike | undefined {
    let current: ts.Node | undefined = node.parent;
    while (current !== undefined) {
      if (
        ts.isArrowFunction(current) ||
        ts.isFunctionExpression(current) ||
        ts.isFunctionDeclaration(current) ||
        ts.isMethodDeclaration(current) ||
        ts.isGetAccessorDeclaration(current) ||
        ts.isSetAccessorDeclaration(current) ||
        ts.isConstructorDeclaration(current)
      ) {
        return current;
      }
      current = current.parent;
    }
    return undefined;
  }

  #isConditionalAncestor(node: ts.Node): boolean {
    let current: ts.Node = node;
    let parent: ts.Node | undefined = node.parent;
    while (parent !== undefined) {
      if (
        ts.isArrowFunction(parent) ||
        ts.isFunctionExpression(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isGetAccessorDeclaration(parent) ||
        ts.isSetAccessorDeclaration(parent) ||
        ts.isConstructorDeclaration(parent) ||
        ts.isSourceFile(parent)
      ) {
        return false;
      }
      if (ts.isIfStatement(parent)) return true;
      if (
        (ts.isForStatement(parent) ||
          ts.isForInStatement(parent) ||
          ts.isForOfStatement(parent) ||
          ts.isWhileStatement(parent) ||
          ts.isDoStatement(parent)) &&
        current !== (parent as ts.ForStatement).initializer
      ) {
        return true;
      }
      if (ts.isConditionalExpression(parent) && current !== parent.condition) {
        return true;
      }
      if (
        ts.isBinaryExpression(parent) &&
        (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
          parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken) &&
        current === parent.right
      ) {
        return true;
      }
      if (
        ts.isCaseClause(parent) ||
        ts.isDefaultClause(parent) ||
        ts.isCatchClause(parent) ||
        ts.isTryStatement(parent)
      ) {
        return true;
      }
      current = parent;
      parent = parent.parent;
    }
    return false;
  }

  #isDeadCode(node: ts.Node): boolean {
    let current: ts.Node = node;
    let parent: ts.Node | undefined = node.parent;
    while (parent !== undefined) {
      if (ts.isBlock(parent) || ts.isSourceFile(parent)) {
        const index = parent.statements.findIndex(
          (statement) => statement === current,
        );
        if (index > 0) {
          for (let i = 0; i < index; i += 1) {
            const prior = parent.statements[i] as ts.Statement;
            if (ts.isReturnStatement(prior) || ts.isThrowStatement(prior)) {
              return true;
            }
          }
        }
      }
      if (ts.isIfStatement(parent)) {
        const condition = this.#unwrap(parent.expression);
        const literal =
          condition.kind === ts.SyntaxKind.TrueKeyword
            ? true
            : condition.kind === ts.SyntaxKind.FalseKeyword
              ? false
              : undefined;
        if (literal === false && current === parent.thenStatement) return true;
        if (literal === true && current === parent.elseStatement) return true;
      }
      if (
        ts.isWhileStatement(parent) &&
        this.#unwrap(parent.expression).kind === ts.SyntaxKind.FalseKeyword &&
        current === parent.statement
      ) {
        return true;
      }
      if (
        ts.isConditionalExpression(parent) &&
        ((this.#unwrap(parent.condition).kind === ts.SyntaxKind.FalseKeyword &&
          current === parent.whenTrue) ||
          (this.#unwrap(parent.condition).kind === ts.SyntaxKind.TrueKeyword &&
            current === parent.whenFalse))
      ) {
        return true;
      }
      if (
        ts.isArrowFunction(parent) ||
        ts.isFunctionExpression(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isMethodDeclaration(parent) ||
        ts.isConstructorDeclaration(parent)
      ) {
        break;
      }
      current = parent;
      parent = parent.parent;
    }
    return false;
  }

  /**
   * Classify an assignment/mutation relative to a use point.
   * `declarationFile` is the file of the mutated binding, used to treat
   * top-level initialization in an imported module as happening before
   * the importing module's top-level use.
   */
  #flowKind(
    event: ts.Node,
    use: ts.Node,
    declarationFile?: string,
  ): FlowKind {
    if (this.#isDeadCode(event)) return "dead";
    const eventFile = event.getSourceFile().fileName;
    const useFile = use.getSourceFile().fileName;
    const eventFn = this.#enclosingFunction(event);
    const useFn = this.#enclosingFunction(use);
    if (eventFile === useFile && eventFn === useFn) {
      if (event.pos >= use.pos) return "after";
      return this.#isConditionalAncestor(event)
        ? "conditional"
        : "straightline";
    }
    if (eventFn !== undefined) {
      // A non-hoisted function value created after the use cannot have
      // run before it (callbacks registered after construction, etc.).
      const hoisted = ts.isFunctionDeclaration(eventFn);
      if (
        !hoisted &&
        eventFile === useFile &&
        eventFn.pos > use.pos &&
        !(use.pos >= eventFn.pos && use.pos <= eventFn.end)
      ) {
        return "after";
      }
      return "other";
    }
    if (eventFile !== useFile) {
      // Top-level code in the binding's own module runs during import,
      // before the importing module's code.
      if (declarationFile !== undefined && eventFile === declarationFile) {
        return this.#isConditionalAncestor(event)
          ? "conditional"
          : "straightline";
      }
      return "other";
    }
    // Top-level event, use inside a function in the same file: the
    // function may be called before or after the top-level statement.
    return "other";
  }

  /** Assignments (`=`, `|=`, ...) whose left side is this declaration. */
  #assignmentsTo(
    declaration: ts.Declaration,
  ): { node: ts.BinaryExpression; right: ts.Expression }[] {
    const results: { node: ts.BinaryExpression; right: ts.Expression }[] = [];
    for (const node of this.#allAssignments()) {
      const left = node.left;
      if (
        ts.isIdentifier(left) &&
        this.#resolveDeclaration(left) === declaration
      ) {
        results.push({ node, right: node.right });
      } else if (
        (ts.isObjectLiteralExpression(left) ||
          ts.isArrayLiteralExpression(left)) &&
        this.#patternBindsDeclaration(left, declaration)
      ) {
        results.push({ node, right: node.right });
      }
    }
    return results;
  }

  #patternBindsDeclaration(
    pattern: ts.ObjectLiteralExpression | ts.ArrayLiteralExpression,
    declaration: ts.Declaration,
  ): boolean {
    let found = false;
    const visit = (node: ts.Node): void => {
      if (found) return;
      if (
        ts.isIdentifier(node) &&
        this.#resolveDeclaration(node) === declaration
      ) {
        found = true;
        return;
      }
      node.forEachChild(visit);
    };
    visit(pattern);
    return found;
  }

  /**
   * Mutation calls on a binding: `intents.push(...)`, `bits.add(...)`,
   * plus property/index writes (`intents.length = 1`, `a[1] = ...`),
   * `delete`, and `Object.assign(binding, ...)`.
   */
  #mutationsOf(declaration: ts.Declaration): MutationEvent[] {
    const events: MutationEvent[] = [];
    for (const call of this.#allCalls()) {
      const callee = this.#unwrap(call.expression);
      if (
        ts.isPropertyAccessExpression(callee) ||
        ts.isElementAccessExpression(callee)
      ) {
        const method = this.#memberName(callee) ?? "";
        const receiver = this.#unwrap(callee.expression);
        if (
          MUTATION_METHODS.has(method) &&
          ts.isIdentifier(receiver) &&
          this.#resolveDeclaration(receiver) === declaration
        ) {
          events.push({ node: call, method, args: [...call.arguments] });
          continue;
        }
        if (
          method === "assign" &&
          ts.isIdentifier(receiver) &&
          receiver.text === "Object" &&
          call.arguments[0] !== undefined &&
          ts.isIdentifier(this.#unwrap(call.arguments[0])) &&
          this.#resolveDeclaration(
            this.#unwrap(call.arguments[0]) as ts.Identifier,
          ) === declaration
        ) {
          events.push({ node: call, method: "objectAssign", args: [...call.arguments.slice(1)] });
        }
      }
    }
    for (const node of this.#allAssignments()) {
      const left = this.#unwrap(node.left as ts.Expression);
      if (
        (ts.isPropertyAccessExpression(left) ||
          ts.isElementAccessExpression(left)) &&
        ts.isIdentifier(this.#unwrap(left.expression)) &&
        this.#resolveDeclaration(
          this.#unwrap(left.expression) as ts.Identifier,
        ) === declaration &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        events.push({
          node,
          method: "propertyAssign",
          property: this.#memberName(left),
          args: [node.right],
        });
      }
    }
    for (const node of this.#allDeletes()) {
      const target = this.#unwrap(node.expression);
      if (
        (ts.isPropertyAccessExpression(target) ||
          ts.isElementAccessExpression(target)) &&
        ts.isIdentifier(this.#unwrap(target.expression)) &&
        this.#resolveDeclaration(
          this.#unwrap(target.expression) as ts.Identifier,
        ) === declaration
      ) {
        events.push({
          node,
          method: "deleteProperty",
          property: this.#memberName(target),
          args: [],
        });
      }
    }
    return events.sort(
      (a, b) =>
        a.node.getSourceFile().fileName.localeCompare(
          b.node.getSourceFile().fileName,
        ) || a.node.pos - b.node.pos,
    );
  }

  /**
   * Property mutations through an owner binding: `opts.intents = [...]`,
   * `opts.intents.push(...)`, `delete opts.intents`,
   * `Object.assign(opts, {...})`.
   */
  #propertyMutationsOf(
    declaration: ts.Declaration,
    property: string,
  ): MutationEvent[] {
    const events: MutationEvent[] = [];
    for (const mutation of this.#mutationsOf(declaration)) {
      if (
        (mutation.method === "propertyAssign" ||
          mutation.method === "deleteProperty") &&
        mutation.property === property
      ) {
        events.push(mutation);
      } else if (mutation.method === "objectAssign") {
        events.push(mutation);
      }
    }
    for (const call of this.#allCalls()) {
      const callee = this.#unwrap(call.expression);
      if (
        (!ts.isPropertyAccessExpression(callee) &&
          !ts.isElementAccessExpression(callee)) ||
        !MUTATION_METHODS.has(this.#memberName(callee) ?? "")
      ) {
        continue;
      }
      const receiver = this.#unwrap(callee.expression);
      if (
        (ts.isPropertyAccessExpression(receiver) ||
          ts.isElementAccessExpression(receiver)) &&
        this.#memberName(receiver) === property &&
        ts.isIdentifier(this.#unwrap(receiver.expression)) &&
        this.#resolveDeclaration(
          this.#unwrap(receiver.expression) as ts.Identifier,
        ) === declaration
      ) {
        events.push({
          node: call,
          method: this.#memberName(callee) as string,
          property,
          args: [...call.arguments],
          viaProperty: true,
        });
      }
    }
    return events.sort(
      (a, b) =>
        a.node.getSourceFile().fileName.localeCompare(
          b.node.getSourceFile().fileName,
        ) || a.node.pos - b.node.pos,
    );
  }

  // ------------------------------------------------------------------
  // Symbol and discord.js import resolution
  // ------------------------------------------------------------------

  #resolveDeclaration(
    identifier: ts.Identifier,
  ): ts.Declaration | undefined {
    const key = this.#nodeKey(identifier);
    if (this.#declarationCache.has(key)) {
      return this.#declarationCache.get(key);
    }
    const result = this.#resolveDeclarationUncached(identifier);
    this.#declarationCache.set(key, result);
    return result;
  }

  #resolveDeclarationUncached(
    identifier: ts.Identifier,
  ): ts.Declaration | undefined {
    let symbol: ts.Symbol | undefined;
    try {
      symbol = this.#checker.getSymbolAtLocation(identifier);
    } catch {
      return undefined;
    }
    if (symbol === undefined) return undefined;
    const pick = (
      declarations: readonly ts.Declaration[] | undefined,
    ): ts.Declaration | undefined => {
      if (declarations === undefined || declarations.length === 0) {
        return undefined;
      }
      return (
        declarations.find(
          (d) =>
            ts.isVariableDeclaration(d) ||
            ts.isClassDeclaration(d) ||
            ts.isEnumDeclaration(d) ||
            (ts.isFunctionDeclaration(d) && d.body !== undefined) ||
            ts.isParameter(d) ||
            ts.isBindingElement(d) ||
            ts.isPropertyDeclaration(d) ||
            ts.isMethodDeclaration(d) ||
            ts.isGetAccessorDeclaration(d) ||
            ts.isEnumMember(d),
        ) ?? declarations[0]
      );
    };
    if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      try {
        const aliased = this.#checker.getAliasedSymbol(symbol);
        const declaration = pick(aliased.declarations);
        if (declaration !== undefined) return declaration;
      } catch {
        // fall through to the import specifier itself
      }
      return pick(symbol.declarations);
    }
    const declaration = pick(symbol.declarations);
    if (
      declaration !== undefined &&
      ts.isShorthandPropertyAssignment(declaration)
    ) {
      const valueSymbol =
        this.#checker.getShorthandAssignmentValueSymbol(declaration);
      if (valueSymbol !== undefined) {
        if ((valueSymbol.flags & ts.SymbolFlags.Alias) !== 0) {
          try {
            const aliased = pick(
              this.#checker.getAliasedSymbol(valueSymbol).declarations,
            );
            if (aliased !== undefined) return aliased;
          } catch {
            // ignore
          }
        }
        return pick(valueSymbol.declarations) ?? declaration;
      }
    }
    return declaration;
  }


  /**
   * Lexical declaration lookup without the type checker. Used to
   * avoid checker recursion on self-referential local bindings and as
   * a fallback when the checker throws.
   */
  #syntacticDeclaration(
    identifier: ts.Identifier,
  ): ts.Declaration | undefined {
    const name = identifier.text;
    const parent = identifier.parent;
    if (
      (ts.isVariableDeclaration(parent) ||
        ts.isFunctionDeclaration(parent) ||
        ts.isClassDeclaration(parent) ||
        ts.isEnumDeclaration(parent) ||
        ts.isParameter(parent) ||
        ts.isImportSpecifier(parent) ||
        ts.isNamespaceImport(parent) ||
        ts.isBindingElement(parent)) &&
      parent.name === identifier
    ) {
      return parent;
    }
    if (ts.isImportClause(parent) && parent.name === identifier) {
      return parent;
    }
    const bindingElementFor = (
      bindingName: ts.BindingName,
    ): ts.Declaration | undefined => {
      if (ts.isIdentifier(bindingName)) {
        return bindingName.text === name ? undefined : undefined;
      }
      for (const element of bindingName.elements) {
        if (ts.isBindingElement(element)) {
          if (ts.isIdentifier(element.name) && element.name.text === name) {
            return element;
          }
          const nested = bindingElementFor(element.name);
          if (nested !== undefined) return nested;
        }
      }
      return undefined;
    };
    const searchStatements = (
      statements: readonly ts.Statement[],
    ): ts.Declaration | undefined => {
      for (const statement of statements) {
        if (ts.isImportDeclaration(statement) && statement.importClause) {
          const clause = statement.importClause;
          if (clause.name?.text === name) return clause;
          const bindings = clause.namedBindings;
          if (bindings !== undefined) {
            if (ts.isNamespaceImport(bindings) && bindings.name.text === name) {
              return bindings;
            }
            if (ts.isNamedImports(bindings)) {
              for (const element of bindings.elements) {
                if (element.name.text === name) return element;
              }
            }
          }
        }
        if (ts.isVariableStatement(statement)) {
          for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name)) {
              if (declaration.name.text === name) return declaration;
            } else {
              const element = bindingElementFor(declaration.name);
              if (element !== undefined) return element;
            }
          }
        }
        if (
          (ts.isFunctionDeclaration(statement) ||
            ts.isClassDeclaration(statement) ||
            ts.isEnumDeclaration(statement)) &&
          statement.name?.text === name
        ) {
          return statement;
        }
      }
      return undefined;
    };
    let current: ts.Node | undefined = identifier.parent;
    while (current !== undefined) {
      if (
        ts.isArrowFunction(current) ||
        ts.isFunctionExpression(current) ||
        ts.isFunctionDeclaration(current) ||
        ts.isMethodDeclaration(current) ||
        ts.isGetAccessorDeclaration(current) ||
        ts.isSetAccessorDeclaration(current) ||
        ts.isConstructorDeclaration(current)
      ) {
        for (const parameter of current.parameters) {
          if (ts.isIdentifier(parameter.name)) {
            if (parameter.name.text === name) return parameter;
          } else {
            const element = bindingElementFor(parameter.name);
            if (element !== undefined) return element;
          }
        }
        if (
          (ts.isFunctionExpression(current) ||
            ts.isClassExpression(current as ts.Node)) &&
          (current as ts.FunctionExpression).name?.text === name
        ) {
          return current as ts.FunctionExpression;
        }
      }
      if (ts.isClassExpression(current) && current.name?.text === name) {
        return current;
      }
      if (
        (ts.isForStatement(current) ||
          ts.isForInStatement(current) ||
          ts.isForOfStatement(current)) &&
        current.initializer !== undefined &&
        ts.isVariableDeclarationList(current.initializer)
      ) {
        for (const declaration of current.initializer.declarations) {
          if (ts.isIdentifier(declaration.name)) {
            if (declaration.name.text === name) return declaration;
          } else {
            const element = bindingElementFor(declaration.name);
            if (element !== undefined) return element;
          }
        }
      }
      if (
        ts.isCatchClause(current) &&
        current.variableDeclaration !== undefined
      ) {
        const declaration = current.variableDeclaration;
        if (ts.isIdentifier(declaration.name)) {
          if (declaration.name.text === name) return declaration;
        } else {
          const element = bindingElementFor(declaration.name);
          if (element !== undefined) return element;
        }
      }
      if (
        ts.isBlock(current) ||
        ts.isSourceFile(current) ||
        ts.isModuleBlock(current) ||
        ts.isCaseBlock(current)
      ) {
        const statements = ts.isCaseBlock(current)
          ? current.clauses.flatMap((clause) => [...clause.statements])
          : current.statements;
        const found = searchStatements(statements);
        if (found !== undefined) return found;
      }
      current = current.parent;
    }
    return undefined;
  }

  #isDiscordRequire(expression: ts.Expression): boolean {
    const unwrapped = this.#unwrap(expression);
    return (
      ts.isCallExpression(unwrapped) &&
      ts.isIdentifier(unwrapped.expression) &&
      unwrapped.expression.text === "require" &&
      unwrapped.arguments.length === 1 &&
      ts.isStringLiteral(unwrapped.arguments[0] as ts.Expression) &&
      (unwrapped.arguments[0] as ts.StringLiteral).text === "discord.js"
    );
  }

  /** Resolve a relative module specifier to a project source file. */
  #resolveModuleFile(
    fromFile: string,
    specifier: string,
  ): ts.SourceFile | undefined {
    if (!specifier.startsWith(".")) return undefined;
    const dir = fromFile.slice(0, Math.max(fromFile.lastIndexOf("/"), fromFile.lastIndexOf("\\")));
    const joined = `${dir}/${specifier}`.replace(/\\/g, "/");
    const normalized: string[] = [];
    for (const part of joined.split("/")) {
      if (part === "." || part === "") {
        if (normalized.length === 0 && joined.startsWith("/")) normalized.push("");
        continue;
      }
      if (part === "..") normalized.pop();
      else normalized.push(part);
    }
    const base = normalized.join("/");
    const candidates = new Set<string>([base]);
    const swapped = base
      .replace(/\.js$/, ".ts")
      .replace(/\.mjs$/, ".mts")
      .replace(/\.cjs$/, ".cts")
      .replace(/\.jsx$/, ".tsx");
    candidates.add(swapped);
    for (const ext of [".ts", ".tsx", ".mts", ".js", ".mjs", ".cjs"]) {
      candidates.add(`${base}${ext}`);
      candidates.add(`${base}/index${ext}`);
    }
    return this.#project.sourceFiles.find((file) =>
      candidates.has(file.fileName.replace(/\\/g, "/")),
    );
  }

  /**
   * If `exportedName` exported from `sourceFile` ultimately comes from
   * discord.js, return the original discord.js export name (or
   * "namespace"). Follows barrel re-exports syntactically so it works
   * even when discord.js types are not installed in the target project.
   */
  #discordExportFromFile(
    sourceFile: ts.SourceFile,
    exportedName: string,
    visited: Set<string>,
  ): string | undefined {
    const key = `${sourceFile.fileName}:${exportedName}`;
    if (visited.has(key)) return undefined;
    visited.add(key);
    for (const statement of sourceFile.statements) {
      if (ts.isExportDeclaration(statement)) {
        const moduleSpecifier =
          statement.moduleSpecifier !== undefined &&
          ts.isStringLiteral(statement.moduleSpecifier)
            ? statement.moduleSpecifier.text
            : undefined;
        if (statement.exportClause === undefined) {
          // export * from "..."
          if (moduleSpecifier === "discord.js") {
            if (KNOWN_DISCORD_EXPORTS.has(exportedName)) return exportedName;
          } else if (moduleSpecifier !== undefined) {
            const target = this.#resolveModuleFile(
              sourceFile.fileName,
              moduleSpecifier,
            );
            if (target !== undefined) {
              const found = this.#discordExportFromFile(
                target,
                exportedName,
                visited,
              );
              if (found !== undefined) return found;
            }
          }
          continue;
        }
        if (ts.isNamespaceExport(statement.exportClause)) {
          if (statement.exportClause.name.text === exportedName) {
            if (moduleSpecifier === "discord.js") return "namespace";
            if (moduleSpecifier !== undefined) {
              const target = this.#resolveModuleFile(
                sourceFile.fileName,
                moduleSpecifier,
              );
              if (
                target !== undefined &&
                this.#fileReexportsDiscord(target, new Set(visited))
              ) {
                return "namespace";
              }
            }
          }
          continue;
        }
        for (const element of statement.exportClause.elements) {
          if (element.name.text !== exportedName) continue;
          const original = (element.propertyName ?? element.name).text;
          if (moduleSpecifier === "discord.js") return original;
          if (moduleSpecifier !== undefined) {
            const target = this.#resolveModuleFile(
              sourceFile.fileName,
              moduleSpecifier,
            );
            if (target !== undefined) {
              return this.#discordExportFromFile(target, original, visited);
            }
            return undefined;
          }
          // export { Client as MyClient } — local binding.
          const local = this.#findLocalBinding(sourceFile, original);
          if (local !== undefined) {
            return this.#discordNameOfDeclaration(local, visited);
          }
          return undefined;
        }
        continue;
      }
      // export const MyClient = Client; / export class ... / export default
      const modifiers = ts.canHaveModifiers(statement)
        ? ts.getModifiers(statement)
        : undefined;
      const isExported = modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.ExportKeyword,
      );
      const isDefault = modifiers?.some(
        (m) => m.kind === ts.SyntaxKind.DefaultKeyword,
      );
      if (!isExported && !isDefault) continue;
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === exportedName &&
            declaration.initializer !== undefined
          ) {
            return this.#discordNameOfExpression(
              declaration.initializer,
              visited,
            );
          }
        }
      }
      if (
        (ts.isClassDeclaration(statement) ||
          ts.isFunctionDeclaration(statement)) &&
        isDefault &&
        exportedName === "default" &&
        statement.name !== undefined
      ) {
        const local = this.#findLocalBinding(sourceFile, statement.name.text);
        if (local !== undefined) {
          return this.#discordNameOfDeclaration(local, visited);
        }
      }
    }
    if (exportedName === "default") {
      for (const statement of sourceFile.statements) {
        if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
          return this.#discordNameOfExpression(statement.expression, visited);
        }
      }
    }
    return undefined;
  }

  #fileReexportsDiscord(
    sourceFile: ts.SourceFile,
    visited: Set<string>,
  ): boolean {
    return [...KNOWN_DISCORD_EXPORTS].some(
      (name) =>
        this.#discordExportFromFile(sourceFile, name, new Set(visited)) !==
        undefined,
    );
  }

  #findLocalBinding(
    sourceFile: ts.SourceFile,
    name: string,
  ): ts.Identifier | undefined {
    for (const statement of sourceFile.statements) {
      if (ts.isImportDeclaration(statement) && statement.importClause) {
        const clause = statement.importClause;
        if (clause.name?.text === name) return clause.name;
        const bindings = clause.namedBindings;
        if (bindings !== undefined) {
          if (ts.isNamespaceImport(bindings) && bindings.name.text === name) {
            return bindings.name;
          }
          if (ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              if (element.name.text === name) return element.name;
            }
          }
        }
      }
      if (ts.isVariableStatement(statement)) {
        for (const declaration of statement.declarationList.declarations) {
          if (ts.isIdentifier(declaration.name) && declaration.name.text === name) {
            return declaration.name;
          }
        }
      }
      if (
        (ts.isClassDeclaration(statement) ||
          ts.isFunctionDeclaration(statement) ||
          ts.isEnumDeclaration(statement)) &&
        statement.name?.text === name
      ) {
        return statement.name;
      }
    }
    return undefined;
  }

  #discordNameOfDeclaration(
    identifier: ts.Identifier,
    visited: Set<string>,
  ): string | undefined {
    return this.#discordImportName(identifier, visited);
  }

  #discordNameOfExpression(
    expression: ts.Expression,
    visited: Set<string>,
  ): string | undefined {
    const expr = this.#unwrap(expression);
    if (ts.isIdentifier(expr)) return this.#discordImportName(expr, visited);
    if (this.#isDiscordRequire(expr)) return "namespace";
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      return this.#discordMemberName(expr, visited);
    }
    return undefined;
  }

  /**
   * If `identifier` is bound to a discord.js export (directly, through
   * a barrel re-export, a require, or a plain alias assignment), return
   * the original export name, or "namespace" for the whole module.
   * A local class that merely happens to be named Client returns
   * undefined. Reassigned aliases are resolved by flow at the use site.
   */
  #discordImportName(
    identifier: ts.Identifier,
    visited: Set<string> = new Set(),
  ): string | undefined {
    const cacheKey = this.#nodeKey(identifier);
    if (visited.size === 0 && this.#discordNameCache.has(cacheKey)) {
      return this.#discordNameCache.get(cacheKey);
    }
    const result = this.#discordImportNameUncached(identifier, visited);
    if (visited.size === 0) this.#discordNameCache.set(cacheKey, result);
    return result;
  }

  #discordImportNameUncached(
    identifier: ts.Identifier,
    visited: Set<string>,
  ): string | undefined {
    const key = `discord:${this.#nodeKey(identifier)}`;
    if (visited.has(key)) return undefined;
    visited.add(key);
    let declaration = this.#syntacticDeclaration(identifier);
    if (declaration !== undefined) {
      // Local bindings that cannot be a discord.js alias need no
      // checker query (which can recurse on self-referential types).
      if (
        ts.isFunctionDeclaration(declaration) ||
        ts.isClassDeclaration(declaration) ||
        ts.isEnumDeclaration(declaration) ||
        ts.isParameter(declaration)
      ) {
        return undefined;
      }
      if (ts.isVariableDeclaration(declaration)) {
        const initializer =
          declaration.initializer === undefined
            ? undefined
            : this.#unwrap(declaration.initializer);
        const couldBeAlias =
          initializer !== undefined &&
          (ts.isIdentifier(initializer) ||
            ts.isPropertyAccessExpression(initializer) ||
            ts.isElementAccessExpression(initializer) ||
            this.#isDiscordRequire(initializer));
        if (!couldBeAlias) {
          const reassignedToAlias = this.#assignmentsTo(declaration).some(
            (assigned) => {
              const right = this.#unwrap(assigned.right);
              return (
                ts.isIdentifier(right) ||
                ts.isPropertyAccessExpression(right) ||
                ts.isElementAccessExpression(right)
              );
            },
          );
          if (!reassignedToAlias) return undefined;
        }
      }
    } else {
      let symbol: ts.Symbol | undefined;
      try {
        symbol = this.#checker.getSymbolAtLocation(identifier);
      } catch {
        return undefined;
      }
      declaration = symbol?.declarations?.[0];
    }
    if (declaration === undefined) return undefined;
    if (ts.isImportSpecifier(declaration)) {
      const importDeclaration = declaration.parent.parent.parent;
      if (
        ts.isImportDeclaration(importDeclaration) &&
        ts.isStringLiteral(importDeclaration.moduleSpecifier)
      ) {
        const specifier = importDeclaration.moduleSpecifier.text;
        const exported = (declaration.propertyName ?? declaration.name).text;
        if (specifier === "discord.js") return exported;
        const target = this.#resolveModuleFile(
          identifier.getSourceFile().fileName,
          specifier,
        );
        if (target !== undefined) {
          return this.#discordExportFromFile(target, exported, visited);
        }
      }
      return undefined;
    }
    if (ts.isNamespaceImport(declaration)) {
      const importDeclaration = declaration.parent.parent;
      if (
        ts.isImportDeclaration(importDeclaration) &&
        ts.isStringLiteral(importDeclaration.moduleSpecifier)
      ) {
        const specifier = importDeclaration.moduleSpecifier.text;
        if (specifier === "discord.js") return "namespace";
        const target = this.#resolveModuleFile(
          identifier.getSourceFile().fileName,
          specifier,
        );
        if (
          target !== undefined &&
          this.#fileReexportsDiscord(target, visited)
        ) {
          return "namespace";
        }
      }
      return undefined;
    }
    if (
      ts.isImportClause(declaration) &&
      declaration.name !== undefined &&
      declaration.name.text === identifier.text
    ) {
      const importDeclaration = declaration.parent;
      if (
        ts.isImportDeclaration(importDeclaration) &&
        ts.isStringLiteral(importDeclaration.moduleSpecifier)
      ) {
        const specifier = importDeclaration.moduleSpecifier.text;
        if (specifier === "discord.js") return "namespace";
        const target = this.#resolveModuleFile(
          identifier.getSourceFile().fileName,
          specifier,
        );
        if (target !== undefined) {
          return this.#discordExportFromFile(target, "default", visited);
        }
      }
      return undefined;
    }
    if (ts.isBindingElement(declaration)) {
      const variable = declaration.parent.parent;
      if (
        ts.isVariableDeclaration(variable) &&
        variable.initializer !== undefined
      ) {
        const property = (declaration.propertyName ?? declaration.name).getText();
        const initializer = this.#unwrap(variable.initializer);
        if (this.#isDiscordRequire(initializer)) return property;
        if (
          ts.isIdentifier(initializer) &&
          this.#discordImportName(initializer, visited) === "namespace"
        ) {
          return property;
        }
      }
      return undefined;
    }
    if (ts.isVariableDeclaration(declaration)) {
      // Flow: a straight-line reassignment before this use wins;
      // conditional/other reassignments make the alias unresolvable.
      let value: string | undefined;
      let uncertain = false;
      if (declaration.initializer !== undefined) {
        value = this.#discordNameOfExpression(declaration.initializer, visited);
      }
      for (const assigned of this.#assignmentsTo(declaration)) {
        if (
          assigned.node.operatorToken.kind !== ts.SyntaxKind.EqualsToken
        ) {
          uncertain = true;
          continue;
        }
        const flow = this.#flowKind(
          assigned.node,
          identifier,
          declaration.getSourceFile().fileName,
        );
        if (flow === "straightline") {
          value = this.#discordNameOfExpression(assigned.right, visited);
          uncertain = false;
        } else if (flow === "conditional" || flow === "other") {
          uncertain = true;
        }
      }
      return uncertain ? undefined : value;
    }
    return undefined;
  }

  /**
   * `Discord.Client`, `require("discord.js").Client`, or a member of a
   * barrel namespace: return the discord.js export name.
   */
  #discordMemberName(
    expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    visited: Set<string> = new Set(),
  ): string | undefined {
    const member = this.#memberName(expression);
    if (member === undefined) return undefined;
    const owner = this.#unwrap(expression.expression);
    if (this.#isDiscordRequire(owner)) return member;
    if (ts.isIdentifier(owner)) {
      if (this.#discordImportName(owner, visited) === "namespace") {
        return member;
      }
    }
    return undefined;
  }

  #isDiscordNamespaceMember(
    expression: ts.Expression,
    member: string,
  ): boolean {
    const expr = this.#unwrap(expression);
    return (
      (ts.isPropertyAccessExpression(expr) ||
        ts.isElementAccessExpression(expr)) &&
      this.#discordMemberName(expr) === member
    );
  }

  // ------------------------------------------------------------------
  // Function / class resolution and parameter binding
  // ------------------------------------------------------------------

  #resolveFunctionDeclarations(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): FunctionLike[] {
    const key = this.#nodeKey(this.#unwrap(expression));
    const cached = this.#functionCache.get(key);
    if (cached !== undefined && ctx.env.size === 0) return cached;
    const result = this.#resolveFunctionDeclarationsUncached(expression, ctx);
    if (ctx.env.size === 0) this.#functionCache.set(key, result);
    return result;
  }

  #resolveFunctionDeclarationsUncached(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): FunctionLike[] {
    const expr = this.#unwrap(expression);
    if (ts.isArrowFunction(expr) || ts.isFunctionExpression(expr)) {
      return [expr];
    }
    if (ts.isConditionalExpression(expr)) {
      return [
        ...this.#resolveFunctionDeclarations(expr.whenTrue, ctx),
        ...this.#resolveFunctionDeclarations(expr.whenFalse, ctx),
      ];
    }
    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return [
        ...this.#resolveFunctionDeclarations(expr.left, ctx),
        ...this.#resolveFunctionDeclarations(expr.right, ctx),
      ];
    }
    if (ts.isCallExpression(expr)) {
      // fn.bind(thisArg) / obj.method.bind(obj)
      const callee = this.#unwrap(expr.expression);
      if (
        (ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
        this.#memberName(callee) === "bind"
      ) {
        return this.#resolveFunctionDeclarations(callee.expression, ctx);
      }
      return [];
    }
    if (ts.isIdentifier(expr)) {
      const declaration = this.#resolveDeclaration(expr);
      if (declaration === undefined) return [];
      const envValue = ctx.env.get(this.#nodeKey(declaration));
      if (envValue?.expr !== undefined) {
        return this.#resolveFunctionDeclarations(
          envValue.expr,
          this.#ctx(ctx, { env: envValue.env }),
        );
      }
      return this.#functionFromDeclaration(declaration, ctx, new Set());
    }
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      const declaration = this.#resolvePropertyDeclaration(expr, ctx);
      if (declaration !== undefined) {
        return this.#functionFromDeclaration(declaration, ctx, new Set());
      }
    }
    return [];
  }

  #functionFromDeclaration(
    declaration: ts.Declaration,
    ctx: EvalCtx,
    visited: Set<string>,
  ): FunctionLike[] {
    const key = this.#nodeKey(declaration);
    if (visited.has(key)) return [];
    visited.add(key);
    if (
      ts.isFunctionDeclaration(declaration) ||
      ts.isMethodDeclaration(declaration) ||
      ts.isGetAccessorDeclaration(declaration) ||
      ts.isSetAccessorDeclaration(declaration)
    ) {
      return [declaration];
    }
    if (
      (ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration)) &&
      declaration.initializer !== undefined
    ) {
      return this.#resolveFunctionDeclarations(declaration.initializer, ctx);
    }
    if (ts.isShorthandPropertyAssignment(declaration)) {
      return this.#resolveFunctionDeclarations(declaration.name, ctx);
    }
    if (ts.isBindingElement(declaration)) {
      const variable = declaration.parent.parent;
      if (
        ts.isVariableDeclaration(variable) &&
        variable.initializer !== undefined
      ) {
        const property = this.#bindingFieldName(declaration);
        if (property !== undefined) {
          const values = this.#propertyValues(
            variable.initializer,
            property,
            ctx,
          );
          return values.values.flatMap((value) =>
            this.#resolveFunctionDeclarations(
              value.expr,
              this.#ctx(ctx, { env: value.env }),
            ),
          );
        }
      }
      return [];
    }
    if (ts.isParameter(declaration)) {
      // Function passed in: follow call sites.
      const functions: FunctionLike[] = [];
      for (const argument of this.#parameterCallsiteArguments(
        declaration,
        ctx,
      )) {
        if (argument.expr !== undefined) {
          functions.push(
            ...this.#resolveFunctionDeclarations(
              argument.expr,
              this.#ctx(ctx, { env: argument.env }),
            ),
          );
        }
      }
      return functions;
    }
    if (ts.isImportSpecifier(declaration) || ts.isExportSpecifier(declaration)) {
      const resolved = ts.isIdentifier(declaration.name)
        ? this.#resolveDeclaration(declaration.name)
        : undefined;
      if (resolved !== undefined && resolved !== declaration) {
        return this.#functionFromDeclaration(resolved, ctx, visited);
      }
    }
    return [];
  }

  /** Declaration behind `obj.method` / `this.method` / `Class.method`. */
  #resolvePropertyDeclaration(
    expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    ctx: EvalCtx,
  ): ts.Declaration | undefined {
    const memberName = this.#memberName(expression);
    if (memberName === undefined) return undefined;
    const owner = this.#unwrap(expression.expression);
    if (owner.kind === ts.SyntaxKind.ThisKeyword) {
      const classNode = this.#enclosingClass(expression);
      if (classNode !== undefined) {
        return this.#findClassMember(classNode, memberName, new Set());
      }
      return undefined;
    }
    if (ts.isObjectLiteralExpression(owner)) {
      return owner.properties.find(
        (property) =>
          property.name !== undefined &&
          this.#propertyNameText(property.name) === memberName,
      );
    }
    if (ts.isIdentifier(owner)) {
      const declaration = this.#resolveDeclaration(owner);
      if (declaration !== undefined) {
        const found = this.#findMemberDeclaration(
          declaration,
          memberName,
          ctx,
          new Set(),
        );
        if (found !== undefined) return found;
      }
    }
    if (ts.isNewExpression(owner)) {
      const classNode = this.#classFromConstruction(owner, ctx);
      if (classNode !== undefined) {
        return this.#findClassMember(classNode, memberName, new Set());
      }
    }
    // Checker fallback for project declarations.
    const nameNode = ts.isPropertyAccessExpression(expression)
      ? expression.name
      : expression.argumentExpression;
    let symbol: ts.Symbol | undefined;
    try {
      symbol = this.#checker.getSymbolAtLocation(nameNode);
    } catch {
      return undefined;
    }
    return symbol?.declarations?.find(
      (candidate) =>
        !candidate.getSourceFile().fileName.includes("node_modules"),
    );
  }

  #findClassMember(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
    memberName: string,
    visited: Set<string>,
  ): ts.Declaration | undefined {
    const key = `${this.#nodeKey(classNode)}:${memberName}`;
    if (visited.has(key)) return undefined;
    visited.add(key);
    const own = classNode.members.find(
      (member) =>
        member.name !== undefined &&
        this.#propertyNameText(member.name) === memberName,
    );
    if (own !== undefined) return own;
    const base = this.#baseClassNode(classNode);
    if (base !== undefined && base !== "direct") {
      return this.#findClassMember(base, memberName, visited);
    }
    return undefined;
  }

  #findMemberDeclaration(
    declaration: ts.Declaration,
    memberName: string,
    ctx: EvalCtx,
    visited: Set<string>,
  ): ts.Declaration | undefined {
    const key = `${this.#nodeKey(declaration)}:${memberName}`;
    if (visited.has(key)) return undefined;
    visited.add(key);
    if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) {
      return this.#findClassMember(declaration, memberName, visited);
    }
    if (
      (ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration)) &&
      declaration.initializer !== undefined
    ) {
      const initializer = this.#unwrap(declaration.initializer);
      if (ts.isObjectLiteralExpression(initializer)) {
        return initializer.properties.find(
          (property) =>
            property.name !== undefined &&
            this.#propertyNameText(property.name) === memberName,
        );
      }
      if (ts.isClassExpression(initializer)) {
        return this.#findClassMember(initializer, memberName, visited);
      }
      if (ts.isNewExpression(initializer)) {
        const classNode = this.#classFromConstruction(initializer, ctx);
        if (classNode !== undefined) {
          return this.#findClassMember(classNode, memberName, visited);
        }
      }
      if (ts.isIdentifier(initializer)) {
        const nested = this.#resolveDeclaration(initializer);
        if (nested !== undefined) {
          return this.#findMemberDeclaration(nested, memberName, ctx, visited);
        }
      }
    }
    if (ts.isParameter(declaration) && declaration.type !== undefined) {
      const classNode = this.#classFromTypeNode(declaration.type);
      if (classNode !== undefined) {
        return this.#findClassMember(classNode, memberName, visited);
      }
    }
    return undefined;
  }

  #classFromTypeNode(
    type: ts.TypeNode,
  ): ts.ClassDeclaration | ts.ClassExpression | undefined {
    if (!ts.isTypeReferenceNode(type)) return undefined;
    const typeName = type.typeName;
    if (ts.isIdentifier(typeName)) {
      const declaration = this.#resolveDeclaration(typeName);
      if (declaration !== undefined) {
        return this.#classFromDeclaration(declaration, new Set());
      }
    }
    return undefined;
  }

  #classFromDeclaration(
    declaration: ts.Declaration,
    visited: Set<string>,
  ): ts.ClassDeclaration | ts.ClassExpression | undefined {
    const key = this.#nodeKey(declaration);
    if (visited.has(key)) return undefined;
    visited.add(key);
    if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) {
      return declaration;
    }
    if (ts.isVariableDeclaration(declaration) && declaration.initializer !== undefined) {
      const initializer = this.#unwrap(declaration.initializer);
      if (ts.isClassExpression(initializer)) return initializer;
      if (ts.isIdentifier(initializer)) {
        const nested = this.#resolveDeclaration(initializer);
        if (nested !== undefined) {
          return this.#classFromDeclaration(nested, visited);
        }
      }
    }
    if (ts.isImportSpecifier(declaration)) {
      const resolved = this.#resolveDeclaration(declaration.name);
      if (resolved !== undefined && resolved !== declaration) {
        return this.#classFromDeclaration(resolved, visited);
      }
    }
    return undefined;
  }

  #classFromConstruction(
    node: ts.NewExpression,
    ctx: EvalCtx,
  ): ts.ClassDeclaration | ts.ClassExpression | undefined {
    const callee = this.#unwrap(node.expression);
    if (ts.isClassExpression(callee)) return callee;
    if (ts.isIdentifier(callee)) {
      const envValue = ctx.env.get(
        this.#nodeKey(this.#resolveDeclaration(callee) ?? callee),
      );
      if (envValue?.expr !== undefined) {
        const target = this.#unwrap(envValue.expr);
        if (ts.isIdentifier(target)) {
          const declaration = this.#resolveDeclaration(target);
          if (declaration !== undefined) {
            return this.#classFromDeclaration(declaration, new Set());
          }
        }
      }
      const declaration = this.#resolveDeclaration(callee);
      if (declaration !== undefined) {
        return this.#classFromDeclaration(declaration, new Set());
      }
    }
    if (
      ts.isPropertyAccessExpression(callee) ||
      ts.isElementAccessExpression(callee)
    ) {
      const declaration = this.#resolvePropertyDeclaration(callee, ctx);
      if (declaration !== undefined) {
        return this.#classFromDeclaration(declaration, new Set());
      }
    }
    return undefined;
  }

  #enclosingClass(
    node: ts.Node,
  ): ts.ClassDeclaration | ts.ClassExpression | undefined {
    let current: ts.Node | undefined = node.parent;
    while (current !== undefined) {
      if (ts.isClassDeclaration(current) || ts.isClassExpression(current)) {
        return current;
      }
      current = current.parent;
    }
    return undefined;
  }

  #functionReturnExpressions(fn: FunctionLike): ts.Expression[] {
    if (fn.body === undefined) return [];
    if (!ts.isBlock(fn.body)) return [fn.body];
    const returns: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (
        node !== fn.body &&
        (ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isClassExpression(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isGetAccessorDeclaration(node) ||
          ts.isConstructorDeclaration(node))
      ) {
        return;
      }
      if (ts.isReturnStatement(node) && node.expression !== undefined) {
        returns.push(node.expression);
      }
      node.forEachChild(visit);
    };
    visit(fn.body);
    return returns;
  }

  #functionHasBareReturnOrFallthrough(fn: FunctionLike): boolean {
    if (fn.body === undefined || !ts.isBlock(fn.body)) return false;
    let bare = false;
    const visit = (node: ts.Node): void => {
      if (
        node !== fn.body &&
        (ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isClassExpression(node))
      ) {
        return;
      }
      if (ts.isReturnStatement(node) && node.expression === undefined) {
        bare = true;
      }
      node.forEachChild(visit);
    };
    visit(fn.body);
    const last = fn.body.statements[fn.body.statements.length - 1];
    const endsWithReturn =
      last !== undefined &&
      (ts.isReturnStatement(last) || ts.isThrowStatement(last));
    return bare || !endsWithReturn;
  }

  /**
   * Argument expression for parameter `index`, expanding spread
   * arguments and rest-parameter forwarding (`super(...args)`).
   */
  #argumentAt(
    args: readonly ts.Expression[],
    index: number,
    ctx: EvalCtx,
  ): BindingValue | undefined {
    let position = 0;
    for (const argument of args) {
      const unwrapped = this.#unwrap(argument);
      if (ts.isSpreadElement(unwrapped)) {
        const spread = this.#unwrap(unwrapped.expression);
        if (ts.isArrayLiteralExpression(spread)) {
          for (const element of spread.elements) {
            if (position === index) {
              return { expr: element, env: ctx.env, useNode: element };
            }
            position += 1;
          }
          continue;
        }
        if (ts.isIdentifier(spread)) {
          const declaration = this.#resolveDeclaration(spread);
          const envValue =
            declaration !== undefined
              ? ctx.env.get(this.#nodeKey(declaration))
              : undefined;
          if (envValue?.rest !== undefined) {
            for (const element of envValue.rest) {
              if (position === index) {
                return { expr: element, env: envValue.env, useNode: element };
              }
              position += 1;
            }
            continue;
          }
        }
        return undefined; // unknown spread: positions unknowable
      }
      if (position === index) {
        return { expr: argument, env: ctx.env, useNode: argument };
      }
      position += 1;
    }
    return undefined;
  }

  #restArguments(
    args: readonly ts.Expression[],
    fromIndex: number,
    ctx: EvalCtx,
  ): BindingValue {
    const rest: ts.Expression[] = [];
    let position = 0;
    for (const argument of args) {
      const unwrapped = this.#unwrap(argument);
      if (ts.isSpreadElement(unwrapped)) {
        const spread = this.#unwrap(unwrapped.expression);
        if (ts.isArrayLiteralExpression(spread)) {
          for (const element of spread.elements) {
            if (position >= fromIndex) rest.push(element);
            position += 1;
          }
          continue;
        }
        if (ts.isIdentifier(spread)) {
          const declaration = this.#resolveDeclaration(spread);
          const envValue =
            declaration !== undefined
              ? ctx.env.get(this.#nodeKey(declaration))
              : undefined;
          if (envValue?.rest !== undefined) {
            envValue.rest.forEach((element, offset) => {
              if (position + offset >= fromIndex) rest.push(element);
            });
            position += envValue.rest.length;
            continue;
          }
        }
        return { rest: [], env: ctx.env, useNode: argument, missing: true };
      }
      if (position >= fromIndex) rest.push(argument);
      position += 1;
    }
    return { rest, env: ctx.env, useNode: args[0] ?? ctx.bindingUse };
  }

  /** Bind a function's parameters to call/construction arguments. */
  #bindParameters(
    fn: FunctionLike,
    args: readonly ts.Expression[],
    ctx: EvalCtx,
    callNode: ts.Node,
  ): Env {
    const env: Env = new Map();
    fn.parameters.forEach((parameter, index) => {
      const key = this.#nodeKey(parameter);
      if (parameter.dotDotDotToken !== undefined) {
        env.set(key, this.#restArguments(args, index, ctx));
        return;
      }
      const argument = this.#argumentAt(args, index, ctx);
      const argumentExpr =
        argument?.expr !== undefined ? this.#unwrap(argument.expr) : undefined;
      const isUndefined =
        argumentExpr !== undefined &&
        ts.isIdentifier(argumentExpr) &&
        argumentExpr.text === "undefined";
      if (
        (argument === undefined || isUndefined) &&
        parameter.initializer !== undefined
      ) {
        env.set(key, {
          expr: parameter.initializer,
          env,
          useNode: parameter.initializer,
        });
      } else if (argument !== undefined) {
        env.set(key, argument);
      } else {
        env.set(key, { env: ctx.env, useNode: callNode, missing: true });
      }
    });
    return env;
  }

  /**
   * Call-site argument values for a parameter: function calls, method
   * calls, and constructor instantiations (for constructor parameters,
   * including parameter properties). Empty when no call site resolves.
   */
  #parameterCallsiteArguments(
    parameter: ts.ParameterDeclaration,
    ctx: EvalCtx,
  ): (BindingValue & { callNode: ts.Node; conditional: boolean })[] {
    // Re-entrancy guard: following a parameter's call sites resolves
    // candidate callees, which can reach the same parameter again
    // (e.g. a recursive call or a callback passed back into the same
    // function). Break the cycle instead of recursing to stack overflow.
    const guardKey = this.#nodeKey(parameter);
    if (this.#activeParameterCallsites.has(guardKey)) return [];
    this.#activeParameterCallsites.add(guardKey);
    try {
      return this.#parameterCallsiteArgumentsUncached(parameter, ctx);
    } finally {
      this.#activeParameterCallsites.delete(guardKey);
    }
  }

  #parameterCallsiteArgumentsUncached(
    parameter: ts.ParameterDeclaration,
    ctx: EvalCtx,
  ): (BindingValue & { callNode: ts.Node; conditional: boolean })[] {
    const fn = parameter.parent;
    const index = fn.parameters.indexOf(parameter);
    const results: (BindingValue & {
      callNode: ts.Node;
      conditional: boolean;
    })[] = [];
    const seen = new Set<string>();
    const push = (
      args: readonly ts.Expression[],
      callNode: ts.Node,
      callCtx: EvalCtx,
    ): void => {
      if (this.#isDeadCode(callNode)) return;
      const selfArgument = this.#argumentAt(args, index, callCtx);
      if (
        selfArgument?.expr !== undefined &&
        ts.isIdentifier(this.#unwrap(selfArgument.expr)) &&
        this.#resolveDeclaration(
          this.#unwrap(selfArgument.expr) as ts.Identifier,
        ) === parameter &&
        callCtx.env.get(this.#nodeKey(parameter)) === undefined
      ) {
        return;
      }
      const dedupe = this.#nodeKey(callNode);
      if (seen.has(dedupe)) return;
      seen.add(dedupe);
      const conditional = this.#isConditionalAncestor(callNode);
      if (parameter.dotDotDotToken !== undefined) {
        results.push({
          ...this.#restArguments(args, index, callCtx),
          callNode,
          conditional,
        });
        return;
      }
      const argument = this.#argumentAt(args, index, callCtx);
      const argumentExpr =
        argument?.expr !== undefined ? this.#unwrap(argument.expr) : undefined;
      const isUndefined =
        argumentExpr !== undefined &&
        ts.isIdentifier(argumentExpr) &&
        argumentExpr.text === "undefined";
      if (
        (argument === undefined || isUndefined) &&
        parameter.initializer !== undefined
      ) {
        results.push({
          expr: parameter.initializer,
          env: new Map(),
          useNode: parameter.initializer,
          callNode,
          conditional,
        });
      } else if (argument !== undefined) {
        results.push({ ...argument, callNode, conditional });
      } else {
        results.push({
          env: callCtx.env,
          useNode: callNode,
          missing: true,
          callNode,
          conditional,
        });
      }
    };
    if (ts.isConstructorDeclaration(fn)) {
      const classNode = this.#enclosingClass(fn);
      if (classNode !== undefined) {
        for (const instantiation of this.#instantiationsOf(classNode, ctx)) {
          push(
            instantiation.node.arguments ?? [],
            instantiation.node,
            this.#ctx(ctx, { env: instantiation.env }),
          );
        }
        // Subclass constructions that forward to this constructor.
        for (const subclass of this.#subclassesOf(classNode)) {
          for (const instantiation of this.#instantiationsOf(subclass, ctx)) {
            const forwarded = this.#superCallArguments(
              subclass,
              instantiation.node,
              this.#ctx(ctx, { env: instantiation.env }),
            );
            if (forwarded !== undefined) {
              push(forwarded.args, instantiation.node, forwarded.ctx);
            }
          }
        }
      }
      return results;
    }
    for (const call of this.#allCalls()) {
      const functions = this.#resolveFunctionDeclarations(
        call.expression,
        this.#baseCtx(call),
      );
      if (functions.some((candidate) => candidate === fn)) {
        push(call.arguments, call, this.#baseCtx(call));
      }
    }
    return results;
  }

  #instantiationsOf(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
    ctx: EvalCtx,
  ): { node: ts.NewExpression; env: Env }[] {
    const results: { node: ts.NewExpression; env: Env }[] = [];
    for (const node of this.#allNews()) {
      if (this.#classFromConstruction(node, this.#baseCtx(node)) === classNode) {
        results.push({ node, env: ctx.env });
      }
    }
    return results;
  }

  #subclassesOf(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
  ): (ts.ClassDeclaration | ts.ClassExpression)[] {
    const results: (ts.ClassDeclaration | ts.ClassExpression)[] = [];
    for (const sourceFile of this.#project.sourceFiles) {
      const stack: ts.Node[] = [sourceFile];
      while (stack.length > 0) {
        const node = stack.pop() as ts.Node;
        if (
          (ts.isClassDeclaration(node) || ts.isClassExpression(node)) &&
          node !== classNode &&
          this.#baseClassNode(node) === classNode
        ) {
          results.push(node);
        }
        node.forEachChild((child) => {
          stack.push(child);
        });
      }
    }
    return results;
  }

  /**
   * Arguments a subclass constructor forwards via `super(...)` for a
   * given instantiation, with the subclass parameters bound.
   */
  #superCallArguments(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
    construction: ts.NewExpression,
    ctx: EvalCtx,
  ): { args: readonly ts.Expression[]; ctx: EvalCtx } | undefined {
    const ctor = classNode.members.find(ts.isConstructorDeclaration);
    if (ctor === undefined || ctor.body === undefined) {
      return { args: construction.arguments ?? [], ctx };
    }
    const superCalls = this.#superCallsOf(ctor);
    const first = superCalls[0];
    if (first === undefined) return undefined;
    const env = this.#bindParameters(
      ctor,
      construction.arguments ?? [],
      ctx,
      construction,
    );
    return {
      args: first.arguments,
      ctx: this.#ctx(ctx, {
        env,
        bindingUse: first,
        mutationUse: first,
      }),
    };
  }

  #superCallsOf(ctor: ts.ConstructorDeclaration): ts.CallExpression[] {
    const superCalls: ts.CallExpression[] = [];
    if (ctor.body === undefined) return superCalls;
    const visit = (node: ts.Node): void => {
      if (
        node !== ctor.body &&
        (ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isClassExpression(node) ||
          ts.isMethodDeclaration(node) ||
          ts.isConstructorDeclaration(node))
      ) {
        return;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.SuperKeyword
      ) {
        superCalls.push(node);
      }
      node.forEachChild(visit);
    };
    visit(ctor.body);
    return superCalls;
  }

  /** Base class of a class node: "direct" for discord.js Client. */
  #baseClassNode(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
  ): "direct" | ts.ClassDeclaration | ts.ClassExpression | undefined {
    for (const clause of classNode.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
      for (const type of clause.types) {
        const base = this.#unwrap(type.expression);
        if (
          ts.isIdentifier(base) &&
          this.#discordImportName(base) === "Client"
        ) {
          return "direct";
        }
        if (
          (ts.isPropertyAccessExpression(base) ||
            ts.isElementAccessExpression(base)) &&
          this.#discordMemberName(base) === "Client"
        ) {
          return "direct";
        }
        if (ts.isIdentifier(base)) {
          const declaration = this.#resolveDeclaration(base);
          if (declaration !== undefined) {
            const baseClass = this.#classFromDeclaration(
              declaration,
              new Set(),
            );
            if (baseClass !== undefined) return baseClass;
          }
        }
        if (ts.isClassExpression(base)) return base;
      }
    }
    return undefined;
  }

  #isClientSubclass(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
    visited: Set<string> = new Set(),
  ): boolean {
    const key = this.#nodeKey(classNode);
    if (visited.has(key)) return false;
    visited.add(key);
    const base = this.#baseClassNode(classNode);
    if (base === "direct") return true;
    if (base !== undefined) return this.#isClientSubclass(base, visited);
    return false;
  }

  #clientClassKind(
    node: ts.NewExpression,
    ctx: EvalCtx,
  ): "direct" | ts.ClassDeclaration | ts.ClassExpression | undefined {
    const callee = this.#unwrap(node.expression);
    if (ts.isIdentifier(callee)) {
      if (this.#discordImportName(callee) === "Client") return "direct";
      const classNode = this.#classFromConstruction(node, ctx);
      if (classNode !== undefined && this.#isClientSubclass(classNode)) {
        return classNode;
      }
      return undefined;
    }
    if (
      (ts.isPropertyAccessExpression(callee) ||
        ts.isElementAccessExpression(callee)) &&
      this.#discordMemberName(callee) === "Client"
    ) {
      return "direct";
    }
    if (ts.isClassExpression(callee) && this.#isClientSubclass(callee)) {
      return callee;
    }
    return undefined;
  }

  /** Is this type annotation a discord.js Client (or subclass) type? */
  #isClientType(type: ts.TypeNode | undefined): boolean {
    if (type === undefined) return false;
    if (ts.isUnionTypeNode(type)) {
      return type.types.some((inner) => this.#isClientType(inner));
    }
    if (ts.isTypeReferenceNode(type)) {
      const typeName = type.typeName;
      if (ts.isIdentifier(typeName)) {
        if (this.#discordImportName(typeName) === "Client") return true;
        const declaration = this.#resolveDeclaration(typeName);
        if (declaration !== undefined) {
          const classNode = this.#classFromDeclaration(
            declaration,
            new Set(),
          );
          if (classNode !== undefined && this.#isClientSubclass(classNode)) {
            return true;
          }
          // Generic constraint: <T extends Client>
          if (
            ts.isTypeParameterDeclaration(declaration) &&
            declaration.constraint !== undefined
          ) {
            return this.#isClientType(declaration.constraint);
          }
        }
        return false;
      }
      // Discord.Client
      const right = typeName.right.text;
      const left = typeName.left;
      if (
        right === "Client" &&
        ts.isIdentifier(left) &&
        this.#discordImportName(left) === "namespace"
      ) {
        return true;
      }
      return false;
    }
    if (ts.isTypeOperatorNode(type)) return this.#isClientType(type.type);
    return false;
  }

  /** Checker-based: expression's type is a discord.js Client. */
  #expressionHasClientType(expression: ts.Expression): boolean {
    try {
      const type = this.#checker.getTypeAtLocation(expression);
      const check = (candidate: ts.Type): boolean => {
        const symbol = candidate.getSymbol();
        if (symbol !== undefined) {
          const declarations = symbol.getDeclarations() ?? [];
          for (const declaration of declarations) {
            const file = declaration.getSourceFile().fileName.replace(/\\/g, "/");
            if (
              file.includes("node_modules/discord.js/") &&
              (symbol.getName() === "Client" ||
                ts.isClassDeclaration(declaration))
            ) {
              // A discord.js class whose base chain reaches Client, or
              // Client itself. Other discord classes (Message etc.)
              // must not count: verify via base types when available.
              if (symbol.getName() === "Client") return true;
            }
            if (
              (ts.isClassDeclaration(declaration) ||
                ts.isClassExpression(declaration)) &&
              !file.includes("node_modules") &&
              this.#isClientSubclass(declaration)
            ) {
              return true;
            }
          }
        }
        const bases = candidate.getBaseTypes?.() ?? [];
        return bases.some((base) => check(base));
      };
      if (type.isUnion()) return type.types.some((inner) => check(inner));
      return check(type);
    } catch {
      return false;
    }
  }

  // ------------------------------------------------------------------
  // Client context resolution
  // ------------------------------------------------------------------

  #cloneContext(context: ClientContext): ClientContext {
    return {
      ...context,
      alts: context.alts.map((alt) => ({
        ...alt,
        transforms: [...alt.transforms],
      })),
      transforms: [...context.transforms],
    };
  }

  #unknownContext(key: string, locationNode: ts.Node): ClientContext {
    return {
      key,
      locationNode,
      alts: [],
      unknownClient: true,
      transforms: [],
    };
  }

  /**
   * Resolve a receiver expression to client contexts. Each context is
   * one execution context (a construction, a factory call, one call
   * site of a parameter, one instantiation for injection); branch
   * alternatives inside a context live in `alts`. An empty result means
   * the receiver is not recognizably a discord.js Client at all.
   */
  #resolveClientContexts(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): ClientContext[] {
    const expr = this.#unwrap(expression);
    if (ts.isNewExpression(expr)) {
      if (this.#clientClassKind(expr, ctx) !== undefined) {
        return [
          {
            key: `new:${this.#nodeKey(expr)}`,
            locationNode: expr,
            alts: [
              {
                construction: expr,
                env: ctx.env,
                originKey: `new:${this.#nodeKey(expr)}`,
                transforms: [],
              },
            ],
            unknownClient: false,
            transforms: [],
          },
        ];
      }
      return [];
    }
    if (ts.isAwaitExpression(expr)) {
      return this.#resolveClientContexts(expr.expression, ctx);
    }
    if (ts.isConditionalExpression(expr)) {
      return this.#mergeBranchContexts(
        [
          ...this.#resolveClientContexts(expr.whenTrue, ctx),
          ...this.#resolveClientContexts(expr.whenFalse, ctx),
        ],
        `cond:${this.#nodeKey(expr)}`,
        expr,
        this.#expressionHasClientType(expr),
      );
    }
    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return this.#mergeBranchContexts(
        [
          ...this.#resolveClientContexts(expr.left, ctx),
          ...this.#resolveClientContexts(expr.right, ctx),
        ],
        `cond:${this.#nodeKey(expr)}`,
        expr,
        this.#expressionHasClientType(expr),
      );
    }
    if (
      ts.isBinaryExpression(expr) &&
      expr.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      return this.#resolveClientContexts(expr.right, ctx);
    }
    if (ts.isCallExpression(expr)) {
      return this.#resolveClientCall(expr, ctx);
    }
    if (ts.isIdentifier(expr)) {
      return this.#resolveClientIdentifier(expr, ctx);
    }
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      return this.#resolveClientProperty(expr, ctx);
    }
    if (expr.kind === ts.SyntaxKind.ThisKeyword) {
      return [];
    }
    return [];
  }

  /** Branch alternatives collapse into a single context. */
  #mergeBranchContexts(
    contexts: ClientContext[],
    key: string,
    locationNode: ts.Node,
    typedClient: boolean,
  ): ClientContext[] {
    if (contexts.length === 0) {
      return typedClient ? [this.#unknownContext(key, locationNode)] : [];
    }
    const alts: ClientAlt[] = [];
    let unknownClient = false;
    const transforms: OptionsTransform[] = [];
    for (const context of contexts) {
      alts.push(...context.alts);
      unknownClient = unknownClient || context.unknownClient;
      transforms.push(...context.transforms);
    }
    return [
      {
        key,
        locationNode: contexts[0]?.locationNode ?? locationNode,
        alts,
        unknownClient,
        transforms,
      },
    ];
  }

  #resolveClientCall(
    call: ts.CallExpression,
    ctx: EvalCtx,
  ): ClientContext[] {
    const callee = this.#unwrap(call.expression);
    // Chained registration: client.on(...).once(...)
    if (
      (ts.isPropertyAccessExpression(callee) ||
        ts.isElementAccessExpression(callee)) &&
      LISTENER_METHODS.has(this.#memberName(callee) ?? "")
    ) {
      return this.#resolveClientContexts(callee.expression, ctx);
    }
    const functions = this.#resolveFunctionDeclarations(call.expression, ctx);
    if (functions.length === 0) {
      // Unresolved call returning a Client-typed value: unknown.
      if (this.#expressionHasClientType(call)) {
        return [
          this.#unknownContext(`call:${this.#nodeKey(call)}`, call),
        ];
      }
      return [];
    }
    const contexts: ClientContext[] = [];
    for (const fn of functions) {
      const visitKey = `factory:${this.#nodeKey(fn)}:${this.#nodeKey(call)}`;
      if (ctx.visited.has(visitKey)) {
        contexts.push(this.#unknownContext(visitKey, call));
        continue;
      }
      if (fn.body === undefined) {
        // Declared factory: unknown if it claims to return a Client.
        if (
          this.#isClientType(fn.type) ||
          this.#expressionHasClientType(call)
        ) {
          contexts.push(
            this.#unknownContext(`call:${this.#nodeKey(call)}`, call),
          );
        }
        continue;
      }
      const env = this.#bindParameters(fn, call.arguments, ctx, call);
      const returns = this.#functionReturnExpressions(fn);
      const branchContexts: ClientContext[] = [];
      const nextCtx = this.#ctx(ctx, {
        env,
        visited: new Set([...ctx.visited, visitKey]),
      });
      for (const returned of returns) {
        branchContexts.push(
          ...this.#resolveClientContexts(
            returned,
            this.#ctx(nextCtx, {
              bindingUse: returned,
              mutationUse: returned,
            }),
          ),
        );
      }
      if (
        returns.length === 0 ||
        this.#functionHasBareReturnOrFallthrough(fn)
      ) {
        if (this.#isClientType(fn.type)) {
          branchContexts.push(
            this.#unknownContext(`call:${this.#nodeKey(call)}`, call),
          );
        }
      }
      if (branchContexts.length === 0) {
        if (this.#expressionHasClientType(call)) {
          contexts.push(
            this.#unknownContext(`call:${this.#nodeKey(call)}`, call),
          );
        }
        continue;
      }
      // Each factory call is its own context; return branches are
      // alternatives within it. Re-key by the call so two calls with
      // different arguments never share a cached config.
      const merged = this.#mergeBranchContexts(
        branchContexts,
        `call:${this.#nodeKey(call)}:${this.#nodeKey(fn)}`,
        call,
        false,
      );
      for (const context of merged) {
        context.alts = context.alts.map((alt) => ({
          ...alt,
          originKey: alt.originKey.startsWith("call:")
            ? alt.originKey
            : `call:${this.#nodeKey(call)}`,
        }));
        contexts.push(context);
      }
    }
    return contexts;
  }

  #resolveClientIdentifier(
    identifier: ts.Identifier,
    ctx: EvalCtx,
  ): ClientContext[] {
    const declaration = this.#resolveDeclaration(identifier);
    if (declaration === undefined) {
      return this.#expressionHasClientType(identifier)
        ? [this.#unknownContext(`id:${this.#nodeKey(identifier)}`, identifier)]
        : [];
    }
    const visitKey = `client-id:${this.#nodeKey(declaration)}:${this.#nodeKey(ctx.bindingUse)}`;
    if (ctx.visited.has(visitKey)) {
      return [this.#unknownContext(visitKey, identifier)];
    }
    const nextCtx = this.#ctx(ctx, {
      visited: new Set([...ctx.visited, visitKey]),
    });
    let contexts: ClientContext[] = [];
    let typedClient = false;
    const envValue = ctx.env.get(this.#nodeKey(declaration));
    if (ts.isParameter(declaration)) {
      typedClient = this.#isClientType(declaration.type);
      if (envValue !== undefined) {
        contexts = this.#contextsFromBindingValue(envValue, nextCtx, identifier);
      } else {
        contexts = this.#parameterClientContexts(declaration, nextCtx, identifier);
      }
    } else if (ts.isBindingElement(declaration)) {
      contexts = this.#destructuredClientContexts(declaration, nextCtx, identifier);
      typedClient = contexts.length > 0;
    } else if (ts.isVariableDeclaration(declaration)) {
      typedClient = this.#isClientType(declaration.type);
      if (envValue !== undefined) {
        contexts = this.#contextsFromBindingValue(envValue, nextCtx, identifier);
      } else if (declaration.initializer !== undefined) {
        contexts = this.#resolveClientContexts(
          declaration.initializer,
          this.#ctx(nextCtx, {
            bindingUse: declaration.initializer,
            mutationUse: ctx.mutationUse,
          }),
        );
      }
    } else if (ts.isImportSpecifier(declaration)) {
      // Imported client constant from another module.
      const resolved = this.#resolveDeclaration(declaration.name);
      if (
        resolved !== undefined &&
        resolved !== declaration &&
        ts.isVariableDeclaration(resolved) &&
        resolved.initializer !== undefined
      ) {
        contexts = this.#resolveClientContexts(
          resolved.initializer,
          this.#ctx(nextCtx, { bindingUse: resolved.initializer }),
        );
        typedClient = this.#isClientType(resolved.type);
      }
    }
    if (contexts.length === 0 && typedClient) {
      contexts = [
        this.#unknownContext(
          `decl:${this.#nodeKey(declaration)}`,
          identifier,
        ),
      ];
    }
    if (contexts.length === 0) {
      return this.#expressionHasClientType(identifier)
        ? [
            this.#unknownContext(
              `decl:${this.#nodeKey(declaration)}`,
              identifier,
            ),
          ]
        : [];
    }
    // Reassignments of the binding before the use point.
    if (
      ts.isVariableDeclaration(declaration) ||
      ts.isParameter(declaration)
    ) {
      contexts = this.#applyClientAssignments(
        contexts,
        declaration,
        identifier,
        nextCtx,
      );
    }
    // `identifier.options.intents = ...` in the same function.
    const transforms = this.#optionsTransformsForOwner(
      identifier,
      declaration,
      ctx,
    );
    if (transforms.length > 0) {
      contexts = contexts.map((context) => {
        const clone = this.#cloneContext(context);
        for (const transform of transforms) {
          clone.transforms.push({
            ...transform,
            originKey: clone.alts[0]?.originKey ?? transform.originKey,
          });
        }
        return clone;
      });
    }
    return contexts;
  }

  #contextsFromBindingValue(
    value: BindingValue,
    ctx: EvalCtx,
    useNode: ts.Node,
  ): ClientContext[] {
    if (value.missing) {
      return [this.#unknownContext(`missing:${this.#nodeKey(useNode)}`, useNode)];
    }
    if (value.rest !== undefined) {
      const first = value.rest[0];
      if (first === undefined) {
        return [this.#unknownContext(`missing:${this.#nodeKey(useNode)}`, useNode)];
      }
      return this.#resolveClientContexts(
        first,
        this.#ctx(ctx, { env: value.env, bindingUse: first, mutationUse: first }),
      );
    }
    if (value.expr !== undefined) {
      return this.#resolveClientContexts(
        value.expr,
        this.#ctx(ctx, {
          env: value.env,
          bindingUse: value.expr,
          mutationUse: value.expr,
        }),
      );
    }
    return [this.#unknownContext(`missing:${this.#nodeKey(useNode)}`, useNode)];
  }

  #parameterClientContexts(
    parameter: ts.ParameterDeclaration,
    ctx: EvalCtx,
    identifier: ts.Identifier,
  ): ClientContext[] {
    const callsites = this.#parameterCallsiteArguments(parameter, ctx);
    const contexts: ClientContext[] = [];
    for (const callsite of callsites) {
      const resolved = this.#contextsFromBindingValue(
        callsite,
        ctx,
        identifier,
      );
      for (const context of resolved) {
        const clone = this.#cloneContext(context);
        clone.key = `param:${this.#nodeKey(parameter)}@${this.#nodeKey(callsite.callNode)}:${context.key}`;
        if (callsite.conditional) clone.unknownClient = true;
        contexts.push(clone);
      }
    }
    if (contexts.length === 0) {
      if (
        this.#isClientType(parameter.type) ||
        this.#expressionHasClientType(identifier)
      ) {
        return [
          this.#unknownContext(
            `param:${this.#nodeKey(parameter)}`,
            identifier,
          ),
        ];
      }
      return [];
    }
    return contexts;
  }

  #destructuredClientContexts(
    declaration: ts.BindingElement,
    ctx: EvalCtx,
    identifier: ts.Identifier,
  ): ClientContext[] {
    const property = this.#bindingFieldName(declaration);
    const parent = declaration.parent.parent;
    if (property === undefined) return [];
    if (ts.isVariableDeclaration(parent) && parent.initializer !== undefined) {
      return this.#resolveClientPropertyOf(
        parent.initializer,
        property,
        this.#ctx(ctx, { bindingUse: parent.initializer }),
        identifier,
      );
    }
    if (ts.isParameter(parent)) {
      const envValue = ctx.env.get(this.#nodeKey(parent));
      if (envValue?.expr !== undefined) {
        return this.#resolveClientPropertyOf(
          envValue.expr,
          property,
          this.#ctx(ctx, { env: envValue.env, bindingUse: envValue.expr }),
          identifier,
        );
      }
      const contexts: ClientContext[] = [];
      for (const callsite of this.#parameterCallsiteArguments(parent, ctx)) {
        if (callsite.expr !== undefined) {
          contexts.push(
            ...this.#resolveClientPropertyOf(
              callsite.expr,
              property,
              this.#ctx(ctx, { env: callsite.env, bindingUse: callsite.expr }),
              identifier,
            ),
          );
        }
      }
      if (contexts.length === 0 && this.#isClientType(parent.type)) {
        return [this.#unknownContext(`param:${this.#nodeKey(parent)}`, identifier)];
      }
      return contexts;
    }
    return [];
  }

  #applyClientAssignments(
    contexts: ClientContext[],
    declaration: ts.Declaration,
    identifier: ts.Identifier,
    ctx: EvalCtx,
  ): ClientContext[] {
    let current = contexts;
    const declarationFile = declaration.getSourceFile().fileName;
    const events = this.#assignmentsTo(declaration)
      .map((assigned) => ({
        ...assigned,
        flow: this.#flowKind(assigned.node, ctx.bindingUse, declarationFile),
      }))
      .filter((event) => event.flow !== "after" && event.flow !== "dead")
      .sort((a, b) => a.node.pos - b.node.pos);
    for (const event of events) {
      if (event.node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
        current = current.map((context) => ({
          ...this.#cloneContext(context),
          unknownClient: true,
        }));
        continue;
      }
      // Self-assignment `b = b` keeps the current value.
      const right = this.#unwrap(event.right);
      if (
        ts.isIdentifier(right) &&
        this.#resolveDeclaration(right) === declaration
      ) {
        continue;
      }
      const assignedContexts = this.#resolveClientContexts(
        event.right,
        this.#ctx(ctx, {
          bindingUse: event.right,
          mutationUse: event.right,
        }),
      );
      if (event.flow === "straightline") {
        current =
          assignedContexts.length > 0
            ? assignedContexts
            : [
                this.#unknownContext(
                  `assign:${this.#nodeKey(event.node)}`,
                  event.node,
                ),
              ];
      } else {
        // Conditional / other-function assignment: branch alternative.
        current = current.map((context) => {
          const clone = this.#cloneContext(context);
          for (const assigned of assignedContexts) {
            clone.alts.push(...assigned.alts);
            clone.unknownClient =
              clone.unknownClient || assigned.unknownClient;
          }
          if (assignedContexts.length === 0) clone.unknownClient = true;
          clone.key = `${clone.key}|maybe:${this.#nodeKey(event.node)}`;
          return clone;
        });
      }
    }
    void identifier;
    return current;
  }

  #resolveClientProperty(
    expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    ctx: EvalCtx,
  ): ClientContext[] {
    const memberName = this.#memberName(expression);
    if (memberName === undefined) {
      // clients[0] with a numeric index, or dynamic member.
      if (ts.isElementAccessExpression(expression)) {
        const index = this.#unwrap(expression.argumentExpression);
        if (ts.isNumericLiteral(index)) {
          return this.#resolveClientArrayElement(
            expression.expression,
            Number(index.text),
            ctx,
            expression,
          );
        }
      }
      return this.#expressionHasClientType(expression)
        ? [this.#unknownContext(`prop:${this.#nodeKey(expression)}`, expression)]
        : [];
    }
    const contexts = this.#resolveClientPropertyOf(
      expression.expression,
      memberName,
      ctx,
      expression,
    );
    if (contexts.length > 0) {
      const transforms = this.#optionsTransformsForPropertyOwner(
        expression,
        ctx,
      );
      if (transforms.length > 0) {
        return contexts.map((context) => {
          const clone = this.#cloneContext(context);
          for (const transform of transforms) {
            clone.transforms.push({
              ...transform,
              originKey: clone.alts[0]?.originKey ?? transform.originKey,
            });
          }
          return clone;
        });
      }
      return contexts;
    }
    return this.#expressionHasClientType(expression)
      ? [this.#unknownContext(`prop:${this.#nodeKey(expression)}`, expression)]
      : [];
  }

  #resolveClientArrayElement(
    owner: ts.Expression,
    index: number,
    ctx: EvalCtx,
    useNode: ts.Node,
  ): ClientContext[] {
    const expr = this.#unwrap(owner);
    if (ts.isArrayLiteralExpression(expr)) {
      const element = expr.elements[index];
      if (element !== undefined && !ts.isSpreadElement(element)) {
        return this.#resolveClientContexts(element, ctx);
      }
      return [this.#unknownContext(`elem:${this.#nodeKey(useNode)}`, useNode)];
    }
    if (ts.isIdentifier(expr)) {
      const declaration = this.#resolveDeclaration(expr);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        const contexts = this.#resolveClientArrayElement(
          declaration.initializer,
          index,
          this.#ctx(ctx, { bindingUse: declaration.initializer }),
          useNode,
        );
        // Index assignments / pushes before the use make it uncertain.
        const mutations = this.#mutationsOf(declaration).filter((mutation) => {
          const flow = this.#flowKind(
            mutation.node,
            ctx.mutationUse,
            declaration.getSourceFile().fileName,
          );
          return flow !== "after" && flow !== "dead";
        });
        if (mutations.length > 0) {
          return contexts.map((context) => ({
            ...this.#cloneContext(context),
            unknownClient: true,
          }));
        }
        return contexts;
      }
    }
    return this.#expressionHasClientType(useNode as ts.Expression)
      ? [this.#unknownContext(`elem:${this.#nodeKey(useNode)}`, useNode)]
      : [];
  }

  /**
   * Client held in a property: `bot.client`, `this.client`, object
   * literal properties, class property initializers, and constructor
   * injection (`constructor(private client: Client)`,
   * `this.client = client`) tied to instantiation arguments.
   */
  #resolveClientPropertyOf(
    owner: ts.Expression,
    property: string,
    ctx: EvalCtx,
    useNode: ts.Node,
  ): ClientContext[] {
    const expr = this.#unwrap(owner);
    if (expr.kind === ts.SyntaxKind.ThisKeyword) {
      const classNode = this.#enclosingClass(useNode);
      if (classNode === undefined) return [];
      return this.#classPropertyClientContexts(
        classNode,
        property,
        undefined,
        ctx,
        useNode,
      );
    }
    if (ts.isObjectLiteralExpression(expr)) {
      const values = this.#objectLiteralPropertyValues(expr, property, ctx);
      if (values === undefined) return [];
      return values.flatMap((value) =>
        value.getter !== undefined
          ? this.#getterClientContexts(value.getter, ctx, useNode)
          : this.#resolveClientContexts(
              value.expr,
              this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
            ),
      );
    }
    if (ts.isNewExpression(expr)) {
      const classNode = this.#classFromConstruction(expr, ctx);
      if (classNode !== undefined) {
        return this.#classPropertyClientContexts(
          classNode,
          property,
          { node: expr, env: ctx.env },
          ctx,
          useNode,
        );
      }
      return [];
    }
    if (ts.isIdentifier(expr)) {
      const declaration = this.#resolveDeclaration(expr);
      if (declaration === undefined) return [];
      const visitKey = `client-prop:${this.#nodeKey(declaration)}:${property}:${this.#nodeKey(ctx.bindingUse)}`;
      if (ctx.visited.has(visitKey)) {
        return [this.#unknownContext(visitKey, useNode)];
      }
      const nextCtx = this.#ctx(ctx, {
        visited: new Set([...ctx.visited, visitKey]),
      });
      const envValue = ctx.env.get(this.#nodeKey(declaration));
      if (envValue?.expr !== undefined) {
        return this.#resolveClientPropertyOf(
          envValue.expr,
          property,
          this.#ctx(nextCtx, { env: envValue.env, bindingUse: envValue.expr }),
          useNode,
        );
      }
      if (ts.isParameter(declaration)) {
        const contexts: ClientContext[] = [];
        for (const callsite of this.#parameterCallsiteArguments(
          declaration,
          nextCtx,
        )) {
          if (callsite.expr !== undefined) {
            contexts.push(
              ...this.#resolveClientPropertyOf(
                callsite.expr,
                property,
                this.#ctx(nextCtx, {
                  env: callsite.env,
                  bindingUse: callsite.expr,
                }),
                useNode,
              ),
            );
          }
        }
        if (contexts.length > 0) return contexts;
        // Typed parameter: class type with a Client property, or an
        // object type `{ client: Client }`.
        if (this.#parameterPropertyIsClient(declaration, property)) {
          return [
            this.#unknownContext(
              `param:${this.#nodeKey(declaration)}.${property}`,
              useNode,
            ),
          ];
        }
        return [];
      }
      if (ts.isVariableDeclaration(declaration)) {
        let contexts: ClientContext[] = [];
        if (declaration.initializer !== undefined) {
          contexts = this.#resolveClientPropertyOf(
            declaration.initializer,
            property,
            this.#ctx(nextCtx, { bindingUse: declaration.initializer }),
            useNode,
          );
        }
        // bot.client = ... assignments and bot = ... reassignments.
        contexts = this.#applyPropertyClientAssignments(
          contexts,
          declaration,
          property,
          nextCtx,
          useNode,
        );
        if (contexts.length > 0) return contexts;
        if (this.#isClientType(declaration.type)) return [];
        return [];
      }
      if (ts.isBindingElement(declaration)) {
        const ownerContexts = this.#destructuredClientContexts(
          declaration,
          nextCtx,
          expr,
        );
        void ownerContexts;
        return [];
      }
      return [];
    }
    if (ts.isCallExpression(expr)) {
      // makeBot().client — follow factory returns.
      const functions = this.#resolveFunctionDeclarations(expr.expression, ctx);
      const contexts: ClientContext[] = [];
      for (const fn of functions) {
        if (fn.body === undefined) continue;
        const env = this.#bindParameters(fn, expr.arguments, ctx, expr);
        for (const returned of this.#functionReturnExpressions(fn)) {
          contexts.push(
            ...this.#resolveClientPropertyOf(
              returned,
              property,
              this.#ctx(ctx, { env, bindingUse: returned, mutationUse: returned }),
              useNode,
            ),
          );
        }
      }
      return contexts;
    }
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      const innerProperty = this.#memberName(expr);
      if (innerProperty !== undefined) {
        // bot.inner.client: resolve inner object values first.
        const values = this.#propertyValues(expr.expression, innerProperty, ctx);
        return values.values.flatMap((value) =>
          this.#resolveClientPropertyOf(
            value.expr,
            property,
            this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
            useNode,
          ),
        );
      }
    }
    if (ts.isConditionalExpression(expr)) {
      return this.#mergeBranchContexts(
        [
          ...this.#resolveClientPropertyOf(expr.whenTrue, property, ctx, useNode),
          ...this.#resolveClientPropertyOf(expr.whenFalse, property, ctx, useNode),
        ],
        `cond:${this.#nodeKey(expr)}.${property}`,
        useNode,
        false,
      );
    }
    return [];
  }

  #parameterPropertyIsClient(
    parameter: ts.ParameterDeclaration,
    property: string,
  ): boolean {
    const type = parameter.type;
    if (type === undefined) return false;
    if (ts.isTypeLiteralNode(type)) {
      for (const member of type.members) {
        if (
          ts.isPropertySignature(member) &&
          member.name !== undefined &&
          this.#propertyNameText(member.name) === property &&
          this.#isClientType(member.type)
        ) {
          return true;
        }
      }
      return false;
    }
    const classNode = this.#classFromTypeNode(type);
    if (classNode !== undefined) {
      const member = this.#findClassMember(classNode, property, new Set());
      if (member !== undefined) {
        if (ts.isPropertyDeclaration(member)) {
          return this.#isClientType(member.type);
        }
        if (ts.isParameter(member)) return this.#isClientType(member.type);
      }
      const ctor = classNode.members.find(ts.isConstructorDeclaration);
      const paramProperty = ctor?.parameters.find(
        (candidate) =>
          ts.isIdentifier(candidate.name) &&
          candidate.name.text === property &&
          candidate.modifiers !== undefined &&
          candidate.modifiers.length > 0,
      );
      if (paramProperty !== undefined) {
        return this.#isClientType(paramProperty.type);
      }
    }
    return false;
  }

  #applyPropertyClientAssignments(
    contexts: ClientContext[],
    declaration: ts.Declaration,
    property: string,
    ctx: EvalCtx,
    useNode: ts.Node,
  ): ClientContext[] {
    let current = contexts;
    const declarationFile = declaration.getSourceFile().fileName;
    // Whole-object reassignments.
    for (const assigned of this.#assignmentsTo(declaration)) {
      const flow = this.#flowKind(assigned.node, ctx.bindingUse, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      if (assigned.node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
      const assignedContexts = this.#resolveClientPropertyOf(
        assigned.right,
        property,
        this.#ctx(ctx, { bindingUse: assigned.right }),
        useNode,
      );
      if (flow === "straightline") {
        if (assignedContexts.length > 0) current = assignedContexts;
      } else {
        current = current.map((context) => {
          const clone = this.#cloneContext(context);
          for (const assignedContext of assignedContexts) {
            clone.alts.push(...assignedContext.alts);
            clone.unknownClient =
              clone.unknownClient || assignedContext.unknownClient;
          }
          if (assignedContexts.length === 0) clone.unknownClient = true;
          return clone;
        });
      }
    }
    // bot.client = ...
    for (const mutation of this.#propertyMutationsOf(declaration, property)) {
      const flow = this.#flowKind(mutation.node, ctx.mutationUse, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      if (mutation.method === "propertyAssign" && mutation.args[0] !== undefined) {
        const assignedContexts = this.#resolveClientContexts(
          mutation.args[0],
          this.#ctx(ctx, { bindingUse: mutation.args[0] }),
        );
        if (flow === "straightline") {
          if (assignedContexts.length > 0) current = assignedContexts;
          else {
            current = [
              this.#unknownContext(
                `prop-assign:${this.#nodeKey(mutation.node)}`,
                useNode,
              ),
            ];
          }
        } else {
          current = current.map((context) => {
            const clone = this.#cloneContext(context);
            for (const assignedContext of assignedContexts) {
              clone.alts.push(...assignedContext.alts);
              clone.unknownClient =
                clone.unknownClient || assignedContext.unknownClient;
            }
            if (assignedContexts.length === 0) clone.unknownClient = true;
            return clone;
          });
        }
      } else if (
        mutation.method === "deleteProperty" ||
        mutation.method === "objectAssign"
      ) {
        current = current.map((context) => ({
          ...this.#cloneContext(context),
          unknownClient: true,
        }));
      }
    }
    return current;
  }

  #getterClientContexts(
    getter: ts.GetAccessorDeclaration,
    ctx: EvalCtx,
    useNode: ts.Node,
  ): ClientContext[] {
    const visitKey = `getter-client:${this.#nodeKey(getter)}`;
    if (ctx.visited.has(visitKey)) {
      return [this.#unknownContext(visitKey, useNode)];
    }
    ctx = this.#ctx(ctx, { visited: new Set([...ctx.visited, visitKey]) });
    const contexts: ClientContext[] = [];
    for (const returned of this.#functionReturnExpressions(getter)) {
      contexts.push(
        ...this.#resolveClientContexts(
          returned,
          this.#ctx(ctx, { bindingUse: returned, mutationUse: returned }),
        ),
      );
    }
    if (contexts.length === 0) {
      return [this.#unknownContext(`getter:${this.#nodeKey(getter)}`, useNode)];
    }
    return this.#mergeBranchContexts(
      contexts,
      `getter:${this.#nodeKey(getter)}`,
      useNode,
      false,
    );
  }

  /**
   * Client contexts for `this.<property>` / `instance.<property>` of a
   * class, following property initializers, parameter properties, and
   * constructor assignments, tied to instantiation arguments when an
   * instantiation is known.
   */
  #classPropertyClientContexts(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
    property: string,
    instantiation: { node: ts.NewExpression; env: Env } | undefined,
    ctx: EvalCtx,
    useNode: ts.Node,
  ): ClientContext[] {
    const visitKey = `class-prop:${this.#nodeKey(classNode)}:${property}:${instantiation !== undefined ? this.#nodeKey(instantiation.node) : "any"}`;
    if (ctx.visited.has(visitKey)) {
      return [this.#unknownContext(visitKey, useNode)];
    }
    const nextCtx = this.#ctx(ctx, {
      visited: new Set([...ctx.visited, visitKey]),
    });
    const ctor = classNode.members.find(ts.isConstructorDeclaration);
    // Parameter property: constructor(private client: Client)
    const paramProperty = ctor?.parameters.find(
      (parameter) =>
        ts.isIdentifier(parameter.name) &&
        parameter.name.text === property &&
        parameter.modifiers !== undefined &&
        parameter.modifiers.length > 0,
    );
    if (paramProperty !== undefined && ctor !== undefined) {
      if (instantiation !== undefined) {
        const env = this.#bindParameters(
          ctor,
          instantiation.node.arguments ?? [],
          this.#ctx(nextCtx, { env: instantiation.env }),
          instantiation.node,
        );
        const value = env.get(this.#nodeKey(paramProperty));
        if (value !== undefined) {
          return this.#contextsFromBindingValue(value, nextCtx, useNode);
        }
      }
      const contexts: ClientContext[] = [];
      for (const callsite of this.#parameterCallsiteArguments(
        paramProperty,
        nextCtx,
      )) {
        const resolved = this.#contextsFromBindingValue(
          callsite,
          nextCtx,
          useNode,
        );
        for (const context of resolved) {
          const clone = this.#cloneContext(context);
          clone.key = `inject:${this.#nodeKey(classNode)}.${property}@${this.#nodeKey(callsite.callNode)}:${context.key}`;
          if (callsite.conditional) clone.unknownClient = true;
          contexts.push(clone);
        }
      }
      if (contexts.length > 0) return contexts;
      return this.#isClientType(paramProperty.type)
        ? [
            this.#unknownContext(
              `inject:${this.#nodeKey(classNode)}.${property}`,
              useNode,
            ),
          ]
        : [];
    }
    // Property declaration with initializer / getter.
    const member = classNode.members.find(
      (candidate) =>
        candidate.name !== undefined &&
        this.#propertyNameText(candidate.name) === property &&
        (ts.isPropertyDeclaration(candidate) ||
          ts.isGetAccessorDeclaration(candidate)),
    );
    let contexts: ClientContext[] = [];
    let typedClient = false;
    if (member !== undefined && ts.isGetAccessorDeclaration(member)) {
      contexts = this.#getterClientContexts(member, nextCtx, useNode);
    } else if (member !== undefined && ts.isPropertyDeclaration(member)) {
      typedClient = this.#isClientType(member.type);
      if (member.initializer !== undefined) {
        contexts = this.#resolveClientContexts(
          member.initializer,
          this.#ctx(nextCtx, { bindingUse: member.initializer }),
        );
      }
    }
    // Constructor assignment: this.client = client / new Client(...)
    const ctorAssignments = this.#thisPropertyAssignments(classNode, property)
      .filter((assignment) => assignment.inConstructor);
    if (ctor !== undefined && ctorAssignments.length > 0) {
      const assignmentContexts: ClientContext[] = [];
      if (instantiation !== undefined) {
        const env = this.#bindParameters(
          ctor,
          instantiation.node.arguments ?? [],
          this.#ctx(nextCtx, { env: instantiation.env }),
          instantiation.node,
        );
        for (const assignment of ctorAssignments) {
          assignmentContexts.push(
            ...this.#resolveClientContexts(
              assignment.right,
              this.#ctx(nextCtx, {
                env,
                bindingUse: assignment.right,
                mutationUse: assignment.right,
              }),
            ),
          );
        }
        if (assignmentContexts.length > 0) {
          contexts = this.#mergeBranchContexts(
            assignmentContexts,
            `inject:${this.#nodeKey(classNode)}.${property}@${this.#nodeKey(instantiation.node)}`,
            useNode,
            false,
          );
        }
      } else {
        // Tie constructor parameters to instantiation arguments.
        const instantiations = this.#instantiationsOf(classNode, nextCtx);
        const subclassInstantiations = this.#subclassesOf(classNode).flatMap(
          (subclass) =>
            this.#instantiationsOf(subclass, nextCtx).map((entry) => ({
              subclass,
              entry,
            })),
        );
        if (instantiations.length === 0 && subclassInstantiations.length === 0) {
          // Evaluate with parameter fallback (no call sites -> unknown
          // for Client-typed parameters).
          for (const assignment of ctorAssignments) {
            assignmentContexts.push(
              ...this.#resolveClientContexts(
                assignment.right,
                this.#ctx(nextCtx, { bindingUse: assignment.right }),
              ),
            );
          }
          if (assignmentContexts.length > 0) contexts = assignmentContexts;
        } else {
          for (const entry of instantiations) {
            const env = this.#bindParameters(
              ctor,
              entry.node.arguments ?? [],
              this.#ctx(nextCtx, { env: entry.env }),
              entry.node,
            );
            for (const assignment of ctorAssignments) {
              const resolved = this.#resolveClientContexts(
                assignment.right,
                this.#ctx(nextCtx, {
                  env,
                  bindingUse: assignment.right,
                  mutationUse: assignment.right,
                }),
              );
              for (const context of resolved) {
                const clone = this.#cloneContext(context);
                clone.key = `inject:${this.#nodeKey(classNode)}.${property}@${this.#nodeKey(entry.node)}:${context.key}`;
                if (this.#isConditionalAncestor(entry.node)) {
                  clone.unknownClient = true;
                }
                assignmentContexts.push(clone);
              }
            }
          }
          for (const { subclass, entry } of subclassInstantiations) {
            const forwarded = this.#superCallArguments(
              subclass,
              entry.node,
              this.#ctx(nextCtx, { env: entry.env }),
            );
            if (forwarded === undefined) continue;
            const env = this.#bindParameters(
              ctor,
              forwarded.args,
              forwarded.ctx,
              entry.node,
            );
            for (const assignment of ctorAssignments) {
              assignmentContexts.push(
                ...this.#resolveClientContexts(
                  assignment.right,
                  this.#ctx(nextCtx, {
                    env,
                    bindingUse: assignment.right,
                    mutationUse: assignment.right,
                  }),
                ),
              );
            }
          }
          if (assignmentContexts.length > 0) contexts = assignmentContexts;
        }
      }
    }
    // Assignments in other methods: branch alternatives.
    const methodAssignments = this.#thisPropertyAssignments(
      classNode,
      property,
    ).filter((assignment) => !assignment.inConstructor);
    for (const assignment of methodAssignments) {
      const assigned = this.#resolveClientContexts(
        assignment.right,
        this.#ctx(nextCtx, { bindingUse: assignment.right }),
      );
      if (contexts.length === 0) {
        contexts = assigned.map((context) => ({
          ...this.#cloneContext(context),
          unknownClient: true,
        }));
      } else {
        contexts = contexts.map((context) => {
          const clone = this.#cloneContext(context);
          for (const assignedContext of assigned) {
            clone.alts.push(...assignedContext.alts);
            clone.unknownClient =
              clone.unknownClient || assignedContext.unknownClient;
          }
          if (assigned.length === 0) clone.unknownClient = true;
          return clone;
        });
      }
    }
    if (contexts.length > 0) return contexts;
    // Inherited property.
    const base = this.#baseClassNode(classNode);
    if (base !== undefined && base !== "direct") {
      const forwarded =
        instantiation !== undefined
          ? this.#superCallArguments(
              classNode,
              instantiation.node,
              this.#ctx(nextCtx, { env: instantiation.env }),
            )
          : undefined;
      return this.#classPropertyClientContexts(
        base,
        property,
        forwarded !== undefined && instantiation !== undefined
          ? {
              node: {
                ...instantiation.node,
                arguments: ts.factory.createNodeArray([...forwarded.args]),
              } as ts.NewExpression,
              env: forwarded.ctx.env,
            }
          : undefined,
        nextCtx,
        useNode,
      );
    }
    if (typedClient) {
      return [
        this.#unknownContext(
          `class-prop:${this.#nodeKey(classNode)}.${property}`,
          useNode,
        ),
      ];
    }
    return [];
  }

  #thisPropertyAssignments(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
    property: string,
  ): { node: ts.BinaryExpression; right: ts.Expression; inConstructor: boolean }[] {
    const results: {
      node: ts.BinaryExpression;
      right: ts.Expression;
      inConstructor: boolean;
    }[] = [];
    for (const node of this.#allAssignments()) {
      if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) continue;
      const left = this.#unwrap(node.left as ts.Expression);
      if (
        (!ts.isPropertyAccessExpression(left) &&
          !ts.isElementAccessExpression(left)) ||
        this.#memberName(left) !== property ||
        this.#unwrap(left.expression).kind !== ts.SyntaxKind.ThisKeyword
      ) {
        continue;
      }
      if (this.#enclosingClass(node) !== classNode) continue;
      const enclosing = this.#enclosingFunction(node);
      results.push({
        node,
        right: node.right,
        inConstructor:
          enclosing !== undefined && ts.isConstructorDeclaration(enclosing),
      });
    }
    return results;
  }

  // ------------------------------------------------------------------
  // client.options.intents assignments
  // ------------------------------------------------------------------

  #isOptionsIntentsAssignment(
    node: ts.BinaryExpression,
  ): ts.Expression | undefined {
    if (node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) return undefined;
    const left = this.#unwrap(node.left as ts.Expression);
    if (
      (!ts.isPropertyAccessExpression(left) &&
        !ts.isElementAccessExpression(left)) ||
      this.#memberName(left) !== "intents"
    ) {
      return undefined;
    }
    const options = this.#unwrap(left.expression);
    if (
      (!ts.isPropertyAccessExpression(options) &&
        !ts.isElementAccessExpression(options)) ||
      this.#memberName(options) !== "options"
    ) {
      return undefined;
    }
    return options.expression;
  }

  /** Assignment after a straight-line login (with no later login) is
   * ineffective for the current gateway session. */
  #optionsAssignmentAfterLogin(
    assignment: ts.BinaryExpression,
    owner: ts.Expression,
  ): boolean {
    const ownerRoot = this.#rootIdentifierText(owner);
    if (ownerRoot === undefined) return false;
    const assignmentFn = this.#enclosingFunction(assignment);
    let loginBefore = false;
    let loginAfter = false;
    for (const call of this.#allCalls()) {
      const callee = this.#unwrap(call.expression);
      if (
        (!ts.isPropertyAccessExpression(callee) &&
          !ts.isElementAccessExpression(callee)) ||
        this.#memberName(callee) !== "login"
      ) {
        continue;
      }
      if (call.getSourceFile() !== assignment.getSourceFile()) continue;
      if (this.#enclosingFunction(call) !== assignmentFn) continue;
      if (this.#rootIdentifierText(callee.expression) !== ownerRoot) continue;
      if (call.pos < assignment.pos) loginBefore = true;
      if (call.pos > assignment.pos) loginAfter = true;
    }
    return loginBefore && !loginAfter;
  }

  #rootIdentifierText(expression: ts.Expression): string | undefined {
    const expr = this.#unwrap(expression);
    if (ts.isIdentifier(expr)) {
      const declaration = this.#resolveDeclaration(expr);
      return declaration !== undefined
        ? `decl:${this.#nodeKey(declaration)}`
        : `id:${expr.text}`;
    }
    if (expr.kind === ts.SyntaxKind.ThisKeyword) return "this";
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      const root = this.#rootIdentifierText(expr.expression);
      const member = this.#memberName(expr);
      return root !== undefined && member !== undefined
        ? `${root}.${member}`
        : undefined;
    }
    return undefined;
  }

  /**
   * `identifier.options.intents = ...` assignments in the same
   * function as the registration use (definite when straight-line).
   * Discarded `.add/.remove` calls are never collected: the frozen
   * bitfield makes them no-ops.
   */
  #optionsTransformsForOwner(
    identifier: ts.Identifier,
    declaration: ts.Declaration,
    ctx: EvalCtx,
  ): OptionsTransform[] {
    const transforms: OptionsTransform[] = [];
    for (const node of this.#allAssignments()) {
      const owner = this.#isOptionsIntentsAssignment(node);
      if (owner === undefined) continue;
      const ownerExpr = this.#unwrap(owner);
      if (
        !ts.isIdentifier(ownerExpr) ||
        this.#resolveDeclaration(ownerExpr) !== declaration
      ) {
        continue;
      }
      if (this.#isDeadCode(node)) continue;
      if (this.#optionsAssignmentAfterLogin(node, owner)) continue;
      const sameFunction =
        this.#enclosingFunction(node) ===
          this.#enclosingFunction(ctx.bindingUse) &&
        node.getSourceFile() === ctx.bindingUse.getSourceFile();
      if (!sameFunction) continue;
      transforms.push({
        node,
        rhs: node.right,
        env: ctx.env,
        conditional: this.#isConditionalAncestor(node),
        originKey: `decl:${this.#nodeKey(declaration)}`,
      });
    }
    void identifier;
    return transforms;
  }

  #optionsTransformsForPropertyOwner(
    expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
    ctx: EvalCtx,
  ): OptionsTransform[] {
    const ownerText = this.#rootIdentifierText(expression);
    if (ownerText === undefined) return [];
    const transforms: OptionsTransform[] = [];
    for (const node of this.#allAssignments()) {
      const owner = this.#isOptionsIntentsAssignment(node);
      if (owner === undefined) continue;
      if (this.#rootIdentifierText(owner) !== ownerText) continue;
      if (this.#isDeadCode(node)) continue;
      if (this.#optionsAssignmentAfterLogin(node, owner)) continue;
      const sameFunction =
        this.#enclosingFunction(node) ===
          this.#enclosingFunction(ctx.bindingUse) &&
        node.getSourceFile() === ctx.bindingUse.getSourceFile();
      if (!sameFunction) continue;
      transforms.push({
        node,
        rhs: node.right,
        env: ctx.env,
        conditional: this.#isConditionalAncestor(node),
        originKey: ownerText,
      });
    }
    return transforms;
  }

  /**
   * All `x.options.intents = ...` assignments with the client
   * instance(s) they target, for matching against a config's origin.
   * Assignments in other functions are conditional alternatives;
   * straight-line top-level / same-function-as-construction /
   * subclass-constructor assignments are definite.
   */
  #optionsTransformsGlobal(): {
    transform: OptionsTransform;
    originKeys: Set<string>;
    constructionKeys: Set<string>;
  }[] {
    if (this.#globalOptionsTransforms !== undefined) {
      return this.#globalOptionsTransforms;
    }
    const entries: {
      transform: OptionsTransform;
      originKeys: Set<string>;
      constructionKeys: Set<string>;
    }[] = [];
    // Set early to break recursion through owner resolution.
    this.#globalOptionsTransforms = entries;
    for (const node of this.#allAssignments()) {
      const owner = this.#isOptionsIntentsAssignment(node);
      if (owner === undefined) continue;
      if (this.#isDeadCode(node)) continue;
      if (this.#optionsAssignmentAfterLogin(node, owner)) continue;
      const ownerExpr = this.#unwrap(owner);
      const contexts =
        ownerExpr.kind === ts.SyntaxKind.ThisKeyword
          ? []
          : this.#resolveClientContexts(owner, this.#baseCtx(node));
      const originKeys = new Set<string>();
      const constructionKeys = new Set<string>();
      for (const context of contexts) {
        for (const alt of context.alts) {
          originKeys.add(alt.originKey);
          constructionKeys.add(this.#nodeKey(alt.construction));
        }
      }
      if (ownerExpr.kind === ts.SyntaxKind.ThisKeyword) {
        const classNode = this.#enclosingClass(node);
        if (classNode !== undefined) {
          // Match subclass constructions of this class by construction
          // node through the config-side same-function check; record
          // the class so extractSubclassIntents can pick it up.
          originKeys.add(`this:${this.#nodeKey(classNode)}`);
        }
      }
      if (originKeys.size === 0 && constructionKeys.size === 0) continue;
      const enclosing = this.#enclosingFunction(node);
      const definiteContext =
        enclosing === undefined ||
        ts.isConstructorDeclaration(enclosing) ||
        contexts.some((context) =>
          context.alts.some(
            (alt) =>
              this.#enclosingFunction(alt.construction) === enclosing,
          ),
        );
      entries.push({
        transform: {
          node,
          rhs: node.right,
          env: new Map(),
          conditional:
            this.#isConditionalAncestor(node) || !definiteContext,
          originKey: [...originKeys][0] ?? "",
        },
        originKeys,
        constructionKeys,
      });
    }
    return entries;
  }

  // ------------------------------------------------------------------
  // Intents extraction from a construction
  // ------------------------------------------------------------------

  #extractAltIntents(alt: ClientAlt): IntentValue {
    const ctx: EvalCtx = {
      env: alt.env,
      bindingUse: alt.construction,
      mutationUse: alt.construction,
      visited: new Set(),
    };
    const kind = this.#clientClassKind(alt.construction, ctx);
    if (kind !== undefined && kind !== "direct") {
      return this.#extractSubclassIntents(
        kind,
        alt.construction.arguments ?? [],
        alt.construction,
        ctx,
        alt.originKey,
      );
    }
    const optionsArgument = this.#argumentAt(
      alt.construction.arguments ?? [],
      0,
      ctx,
    );
    if (optionsArgument === undefined) {
      return [poss()];
    }
    if (optionsArgument.expr === undefined) return unknownIntentValue();
    return this.#intentsFromOptions(
      optionsArgument.expr,
      this.#ctx(ctx, { env: optionsArgument.env }),
    );
  }

  #extractSubclassIntents(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
    args: readonly ts.Expression[],
    construction: ts.Node,
    ctx: EvalCtx,
    originKey: string,
  ): IntentValue {
    const visitKey = `subclass:${this.#nodeKey(classNode)}:${args.map((a) => this.#nodeKey(a)).join(",")}`;
    if (ctx.visited.has(visitKey)) return unknownIntentValue();
    const nextCtx = this.#ctx(ctx, {
      visited: new Set([...ctx.visited, visitKey]),
    });
    const base = this.#baseClassNode(classNode);
    const ctor = classNode.members.find(ts.isConstructorDeclaration);
    let possibilities: IntentValue;
    if (ctor === undefined || ctor.body === undefined) {
      // Default derived constructor forwards arguments.
      if (base !== undefined && base !== "direct") {
        possibilities = this.#extractSubclassIntents(
          base,
          args,
          construction,
          nextCtx,
          originKey,
        );
      } else {
        const optionsArgument = this.#argumentAt(args, 0, nextCtx);
        possibilities =
          optionsArgument?.expr !== undefined
            ? this.#intentsFromOptions(
                optionsArgument.expr,
                this.#ctx(nextCtx, { env: optionsArgument.env }),
              )
            : optionsArgument === undefined
              ? [poss()]
              : unknownIntentValue();
      }
    } else {
      const superCalls = this.#superCallsOf(ctor);
      if (superCalls.length === 0) return unknownIntentValue();
      const env = this.#bindParameters(ctor, args, nextCtx, construction);
      possibilities = [];
      for (const superCall of superCalls) {
        const superCtx = this.#ctx(nextCtx, {
          env,
          bindingUse: superCall,
          mutationUse: superCall,
        });
        let part: IntentValue;
        if (base !== undefined && base !== "direct") {
          part = this.#extractSubclassIntents(
            base,
            superCall.arguments,
            superCall,
            superCtx,
            originKey,
          );
        } else {
          const optionsArgument = this.#argumentAt(
            superCall.arguments,
            0,
            superCtx,
          );
          part =
            optionsArgument?.expr !== undefined
              ? this.#intentsFromOptions(
                  optionsArgument.expr,
                  this.#ctx(superCtx, { env: optionsArgument.env }),
                )
              : optionsArgument === undefined
                ? [poss()]
                : unknownIntentValue();
        }
        // Conditional super() branches are alternative possibilities,
        // never just the last branch.
        possibilities = unionPossibilities(possibilities, part);
      }
      // this.options.intents = ... after super() in the constructor.
      for (const node of this.#allAssignments()) {
        const owner = this.#isOptionsIntentsAssignment(node);
        if (owner === undefined) continue;
        if (this.#unwrap(owner).kind !== ts.SyntaxKind.ThisKeyword) continue;
        if (this.#enclosingFunction(node) !== ctor) continue;
        if (this.#isDeadCode(node)) continue;
        const afterSuper = superCalls.some((call) => node.pos > call.pos);
        if (!afterSuper) continue;
        possibilities = this.#applyOptionsTransform(possibilities, {
          node,
          rhs: node.right,
          env,
          conditional: this.#isConditionalAncestor(node),
          originKey,
        });
      }
    }
    return possibilities;
  }

  // ------------------------------------------------------------------
  // Options object evaluation
  // ------------------------------------------------------------------

  /**
   * Options state possibilities: `intents: null` means the object
   * definitely has no intents property (relevant for spreads, where a
   * missing property must not overwrite an earlier explicit intents).
   */
  #optionsStates(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): OptionsState[] {
    const expr = this.#unwrap(expression);
    if (ts.isObjectLiteralExpression(expr)) {
      return this.#objectLiteralOptionsStates(expr, ctx);
    }
    if (ts.isIdentifier(expr)) {
      return this.#identifierOptionsStates(expr, ctx);
    }
    if (ts.isConditionalExpression(expr)) {
      return [
        ...this.#optionsStates(expr.whenTrue, ctx),
        ...this.#optionsStates(expr.whenFalse, ctx),
      ];
    }
    if (
      ts.isBinaryExpression(expr) &&
      (expr.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        expr.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        expr.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return [
        ...this.#optionsStates(expr.left, ctx),
        ...this.#optionsStates(expr.right, ctx),
      ];
    }
    if (ts.isCallExpression(expr)) {
      // Object.assign(target, ...sources)
      const callee = this.#unwrap(expr.expression);
      if (
        (ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
        this.#memberName(callee) === "assign" &&
        ts.isIdentifier(this.#unwrap(callee.expression)) &&
        (this.#unwrap(callee.expression) as ts.Identifier).text === "Object"
      ) {
        let states: OptionsState[] = [{ intents: null, pendingUnknown: false }];
        for (const argument of expr.arguments) {
          states = this.#mergeOptionsStates(
            states,
            this.#optionsStates(argument, ctx),
          );
        }
        return states;
      }
      const functions = this.#resolveFunctionDeclarations(expr.expression, ctx);
      if (functions.length > 0) {
        const states: OptionsState[] = [];
        for (const fn of functions) {
          if (fn.body === undefined) {
            states.push({ intents: unknownIntentValue(), pendingUnknown: false });
            continue;
          }
          const visitKey = `options-fn:${this.#nodeKey(fn)}:${this.#nodeKey(expr)}`;
          if (ctx.visited.has(visitKey)) {
            states.push({ intents: unknownIntentValue(), pendingUnknown: false });
            continue;
          }
          const env = this.#bindParameters(fn, expr.arguments, ctx, expr);
          const nextCtx = this.#ctx(ctx, {
            env,
            visited: new Set([...ctx.visited, visitKey]),
          });
          const returns = this.#functionReturnExpressions(fn);
          if (returns.length === 0) {
            states.push({ intents: unknownIntentValue(), pendingUnknown: false });
          }
          for (const returned of returns) {
            states.push(
              ...this.#optionsStates(
                returned,
                this.#ctx(nextCtx, {
                  bindingUse: returned,
                  mutationUse: returned,
                }),
              ),
            );
          }
        }
        return states;
      }
      return [{ intents: unknownIntentValue(), pendingUnknown: false }];
    }
    if (ts.isNewExpression(expr)) {
      const classNode = this.#classFromConstruction(expr, ctx);
      if (classNode !== undefined) {
        const member = this.#findClassMember(classNode, "intents", new Set());
        if (member !== undefined) {
          if (ts.isGetAccessorDeclaration(member)) {
            const values = this.#functionReturnExpressions(member).map(
              (returned) =>
                this.#resolveIntentsExpression(
                  returned,
                  this.#ctx(ctx, {
                    bindingUse: returned,
                    mutationUse: returned,
                  }),
                ),
            );
            return values.length > 0
              ? values.map((intents) => ({ intents, pendingUnknown: false }))
              : [{ intents: unknownIntentValue(), pendingUnknown: false }];
          }
          if (
            ts.isPropertyDeclaration(member) &&
            member.initializer !== undefined
          ) {
            return [
              {
                intents: this.#resolveIntentsExpression(member.initializer, ctx),
                pendingUnknown: false,
              },
            ];
          }
        }
        return [{ intents: null, pendingUnknown: false }];
      }
      return [{ intents: unknownIntentValue(), pendingUnknown: false }];
    }
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      const visitKey = `options-prop:${this.#nodeKey(expr)}`;
      if (ctx.visited.has(visitKey)) {
        return [{ intents: unknownIntentValue(), pendingUnknown: false }];
      }
      ctx = this.#ctx(ctx, {
        visited: new Set([...ctx.visited, visitKey]),
      });
      const memberName = this.#memberName(expr);
      if (memberName !== undefined) {
        const values = this.#propertyValues(expr.expression, memberName, ctx);
        if (values.values.length > 0) {
          const states = values.values.flatMap((value) =>
            value.getter !== undefined
              ? this.#getterOptionsStates(value.getter, ctx)
              : this.#optionsStates(
                  value.expr,
                  this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
                ),
          );
          if (values.unknown) {
            states.push({ intents: unknownIntentValue(), pendingUnknown: false });
          }
          return states;
        }
      }
      return [{ intents: unknownIntentValue(), pendingUnknown: false }];
    }
    return [{ intents: unknownIntentValue(), pendingUnknown: false }];
  }

  #getterOptionsStates(
    getter: ts.GetAccessorDeclaration,
    ctx: EvalCtx,
  ): OptionsState[] {
    const visitKey = `getter-options:${this.#nodeKey(getter)}`;
    if (ctx.visited.has(visitKey)) {
      return [{ intents: unknownIntentValue(), pendingUnknown: false }];
    }
    ctx = this.#ctx(ctx, { visited: new Set([...ctx.visited, visitKey]) });
    const states: OptionsState[] = [];
    for (const returned of this.#functionReturnExpressions(getter)) {
      states.push(
        ...this.#optionsStates(
          returned,
          this.#ctx(ctx, { bindingUse: returned, mutationUse: returned }),
        ),
      );
    }
    if (states.length === 0) {
      states.push({ intents: unknownIntentValue(), pendingUnknown: false });
    }
    return states;
  }

  #mergeOptionsStates(
    current: OptionsState[],
    spread: OptionsState[],
  ): OptionsState[] {
    const out: OptionsState[] = [];
    for (const left of current) {
      for (const right of spread) {
        out.push({
          intents: right.intents ?? left.intents,
          pendingUnknown:
            right.intents !== null
              ? right.pendingUnknown
              : left.pendingUnknown || right.pendingUnknown,
        });
      }
    }
    return this.#dedupeOptionsStates(out);
  }

  #dedupeOptionsStates(states: OptionsState[]): OptionsState[] {
    const seen = new Map<string, OptionsState>();
    for (const state of states) {
      const key = `${state.intents === null ? "null" : dedupePossibilities(state.intents).map((p) => `${[...p.known].sort().join(",")}|${p.unknown ? 1 : 0}|${p.mayRemove ? 1 : 0}`).join(";")}|${state.pendingUnknown ? 1 : 0}`;
      if (!seen.has(key)) seen.set(key, state);
    }
    const result = [...seen.values()];
    return result.length > 0
      ? result.slice(0, 16)
      : [{ intents: unknownIntentValue(), pendingUnknown: false }];
  }

  #objectLiteralOptionsStates(
    object: ts.ObjectLiteralExpression,
    ctx: EvalCtx,
  ): OptionsState[] {
    let states: OptionsState[] = [{ intents: null, pendingUnknown: false }];
    for (const property of object.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spreadExpr = this.#unwrap(property.expression);
        // A spread identifier that was reassigned or whose properties
        // were mutated is unknown (it may revoke an earlier intents).
        if (
          ts.isIdentifier(spreadExpr) &&
          this.#bindingWasReassignedOrMutated(spreadExpr, ctx)
        ) {
          states = states.map((state) => ({
            intents: state.intents,
            pendingUnknown: true,
          }));
          continue;
        }
        const spreadStates = this.#optionsStates(property.expression, ctx);
        states = this.#mergeOptionsStates(states, spreadStates);
        continue;
      }
      const name =
        property.name === undefined
          ? undefined
          : this.#propertyNameText(property.name) ??
            this.#computedPropertyName(property.name, ctx);
      if (name !== "intents") {
        if (name === undefined) {
          // Computed key could be "intents".
          states = states.map((state) => ({
            intents: state.intents,
            pendingUnknown: true,
          }));
        }
        continue;
      }
      const value = this.#intentsPropertyStates(property, ctx);
      states = states.map(() => value).flatMap((entry) => entry);
      states = this.#dedupeOptionsStates(states);
    }
    return states;
  }

  #computedPropertyName(
    name: ts.PropertyName,
    ctx: EvalCtx,
  ): string | undefined {
    if (!ts.isComputedPropertyName(name)) return undefined;
    const event = this.#evaluateStringExpression(name.expression, ctx);
    return event.values.size === 1 && !event.unknown
      ? [...event.values][0]
      : undefined;
  }

  #intentsPropertyStates(
    property: ts.ObjectLiteralElementLike,
    ctx: EvalCtx,
  ): OptionsState[] {
    if (ts.isPropertyAssignment(property)) {
      return [
        {
          intents: this.#resolveIntentsExpression(property.initializer, ctx),
          pendingUnknown: false,
        },
      ];
    }
    if (ts.isShorthandPropertyAssignment(property)) {
      return [
        {
          intents: this.#resolveIntentsExpression(property.name, ctx),
          pendingUnknown: false,
        },
      ];
    }
    if (ts.isGetAccessorDeclaration(property)) {
      // Multi-return / branching getters: every return is a
      // possibility, not just the last one.
      const visitKey = `getter-intents:${this.#nodeKey(property)}`;
      if (ctx.visited.has(visitKey)) {
        return [{ intents: unknownIntentValue(), pendingUnknown: false }];
      }
      ctx = this.#ctx(ctx, {
        visited: new Set([...ctx.visited, visitKey]),
      });
      const returns = this.#functionReturnExpressions(property);
      if (returns.length === 0) {
        return [{ intents: unknownIntentValue(), pendingUnknown: false }];
      }
      const values = returns.map((returned) =>
        this.#resolveIntentsExpression(
          returned,
          this.#ctx(ctx, { bindingUse: returned, mutationUse: ctx.mutationUse }),
        ),
      );
      const merged = values.reduce<IntentValue>(
        (acc, value) => unionPossibilities(acc, value),
        [],
      );
      if (this.#functionHasBareReturnOrFallthrough(property)) {
        return [
          { intents: merged, pendingUnknown: false },
          { intents: unknownIntentValue(), pendingUnknown: false },
        ];
      }
      return [{ intents: merged, pendingUnknown: false }];
    }
    return [{ intents: unknownIntentValue(), pendingUnknown: false }];
  }

  #bindingWasReassignedOrMutated(
    identifier: ts.Identifier,
    ctx: EvalCtx,
  ): boolean {
    const declaration = this.#resolveDeclaration(identifier);
    if (declaration === undefined) return true;
    const declarationFile = declaration.getSourceFile().fileName;
    for (const assigned of this.#assignmentsTo(declaration)) {
      const flow = this.#flowKind(assigned.node, ctx.mutationUse, declarationFile);
      if (flow !== "after" && flow !== "dead") return true;
    }
    for (const mutation of this.#mutationsOf(declaration)) {
      const flow = this.#flowKind(mutation.node, ctx.mutationUse, declarationFile);
      if (flow !== "after" && flow !== "dead") return true;
    }
    for (const mutation of this.#propertyMutationsOf(declaration, "intents")) {
      const flow = this.#flowKind(mutation.node, ctx.mutationUse, declarationFile);
      if (flow !== "after" && flow !== "dead") return true;
    }
    return false;
  }

  #identifierOptionsStates(
    identifier: ts.Identifier,
    ctx: EvalCtx,
  ): OptionsState[] {
    const declaration = this.#resolveDeclaration(identifier);
    if (declaration === undefined) {
      return [{ intents: unknownIntentValue(), pendingUnknown: false }];
    }
    const visitKey = `options-id:${this.#nodeKey(declaration)}:${this.#nodeKey(ctx.bindingUse)}`;
    if (ctx.visited.has(visitKey)) {
      return [{ intents: unknownIntentValue(), pendingUnknown: false }];
    }
    const nextCtx = this.#ctx(ctx, {
      visited: new Set([...ctx.visited, visitKey]),
    });
    let states: OptionsState[] | undefined;
    const envValue = ctx.env.get(this.#nodeKey(declaration));
    if (envValue !== undefined) {
      states = this.#optionsStatesFromBindingValue(envValue, nextCtx);
    } else if (ts.isParameter(declaration)) {
      const callsites = this.#parameterCallsiteArguments(declaration, nextCtx);
      if (callsites.length > 0) {
        states = callsites.flatMap((callsite) =>
          this.#optionsStatesFromBindingValue(callsite, nextCtx),
        );
      } else if (declaration.initializer !== undefined) {
        states = this.#optionsStates(declaration.initializer, nextCtx);
      }
    } else if (ts.isBindingElement(declaration)) {
      const property = this.#bindingFieldName(declaration);
      const parent = declaration.parent.parent;
      if (property !== undefined && ts.isVariableDeclaration(parent) && parent.initializer !== undefined) {
        const values = this.#propertyValues(parent.initializer, property, nextCtx);
        states = values.values.flatMap((value) =>
          this.#optionsStates(
            value.expr,
            this.#ctx(nextCtx, { env: value.env, bindingUse: value.expr }),
          ),
        );
      } else if (property !== undefined && ts.isParameter(parent)) {
        const parentEnv = ctx.env.get(this.#nodeKey(parent));
        if (parentEnv?.expr !== undefined) {
          const values = this.#propertyValues(
            parentEnv.expr,
            property,
            this.#ctx(nextCtx, { env: parentEnv.env }),
          );
          states = values.values.flatMap((value) =>
            this.#optionsStates(
              value.expr,
              this.#ctx(nextCtx, { env: value.env, bindingUse: value.expr }),
            ),
          );
        }
      }
    } else if (ts.isVariableDeclaration(declaration)) {
      if (declaration.initializer !== undefined) {
        states = this.#optionsStates(
          declaration.initializer,
          this.#ctx(nextCtx, {
            bindingUse: declaration.initializer,
            mutationUse: ctx.mutationUse,
          }),
        );
      }
    } else if (ts.isImportSpecifier(declaration)) {
      const resolved = this.#resolveDeclaration(declaration.name);
      if (
        resolved !== undefined &&
        resolved !== declaration &&
        ts.isVariableDeclaration(resolved) &&
        resolved.initializer !== undefined
      ) {
        states = this.#optionsStates(
          resolved.initializer,
          this.#ctx(nextCtx, { bindingUse: resolved.initializer }),
        );
      }
    }
    if (states === undefined || states.length === 0) {
      states = [{ intents: unknownIntentValue(), pendingUnknown: false }];
    }
    // Flow events on the binding: reassignments, opts.intents writes,
    // Object.assign / delete (unknown), in chronological order for
    // straight-line events; conditional/other events are alternatives.
    if (
      ts.isVariableDeclaration(declaration) ||
      ts.isParameter(declaration)
    ) {
      states = this.#applyOptionsFlowEvents(states, declaration, nextCtx);
    }
    return this.#dedupeOptionsStates(states);
  }

  #optionsStatesFromBindingValue(
    value: BindingValue,
    ctx: EvalCtx,
  ): OptionsState[] {
    if (value.missing || value.expr === undefined) {
      return [{ intents: unknownIntentValue(), pendingUnknown: false }];
    }
    return this.#optionsStates(
      value.expr,
      this.#ctx(ctx, {
        env: value.env,
        bindingUse: value.expr,
        mutationUse: value.expr,
      }),
    );
  }


  /**
   * Calls passing a binding to a function that may mutate it through
   * its parameter (`addIntent(intents)` where the helper pushes), or
   * to an unresolved/external function. Project helpers that only
   * read the parameter are safe.
   */
  #bindingPassedToMutatingCall(
    declaration: ts.Declaration,
    use: ts.Node,
    property: string | undefined,
  ): { node: ts.CallExpression; flow: FlowKind }[] {
    const results: { node: ts.CallExpression; flow: FlowKind }[] = [];
    const declarationFile = declaration.getSourceFile().fileName;
    for (const call of this.#allCalls()) {
      const argumentIndex = call.arguments.findIndex((argument) => {
        const unwrapped = this.#unwrap(argument);
        const target = ts.isSpreadElement(unwrapped)
          ? this.#unwrap(unwrapped.expression)
          : unwrapped;
        return (
          ts.isIdentifier(target) &&
          this.#resolveDeclaration(target) === declaration
        );
      });
      if (argumentIndex < 0) continue;
      const flow = this.#flowKind(call, use, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      const callee = this.#unwrap(call.expression);
      // Safe, non-mutating callees and the binding's own methods.
      if (
        ts.isPropertyAccessExpression(callee) ||
        ts.isElementAccessExpression(callee)
      ) {
        const receiver = this.#unwrap(callee.expression);
        if (
          ts.isIdentifier(receiver) &&
          (["console", "Array", "Object", "JSON", "Math"].includes(
            receiver.text,
          ) ||
            this.#resolveDeclaration(receiver) === declaration)
        ) {
          continue;
        }
        if (LISTENER_METHODS.has(this.#memberName(callee) ?? "")) continue;
      }
      if (
        ts.isIdentifier(callee) &&
        ["Number", "String", "Boolean", "Array", "Object"].includes(
          callee.text,
        )
      ) {
        continue;
      }
      const functions = this.#resolveFunctionDeclarations(
        call.expression,
        this.#baseCtx(call),
      );
      if (functions.length === 0) {
        results.push({ node: call, flow });
        continue;
      }
      let mayMutate = false;
      for (const fn of functions) {
        if (fn.body === undefined) {
          mayMutate = true;
          continue;
        }
        const parameter = fn.parameters[argumentIndex];
        if (parameter === undefined) continue;
        if (this.#mutationsOf(parameter).length > 0) mayMutate = true;
        if (
          property !== undefined &&
          this.#propertyMutationsOf(parameter, property).length > 0
        ) {
          mayMutate = true;
        }
        // Parameter forwarded to another call inside the helper.
        if (!mayMutate) {
          for (const inner of this.#allCalls()) {
            if (this.#enclosingFunction(inner) !== fn) continue;
            const forwarded = inner.arguments.some((argument) => {
              const target = this.#unwrap(argument);
              return (
                ts.isIdentifier(target) &&
                this.#resolveDeclaration(target) === parameter
              );
            });
            if (forwarded) {
              const innerCallee = this.#unwrap(inner.expression);
              const safe =
                (ts.isPropertyAccessExpression(innerCallee) ||
                  ts.isElementAccessExpression(innerCallee)) &&
                ts.isIdentifier(this.#unwrap(innerCallee.expression)) &&
                ["console", "Array", "Object", "JSON", "Math"].includes(
                  (this.#unwrap(innerCallee.expression) as ts.Identifier).text,
                );
              if (!safe) mayMutate = true;
            }
          }
        }
      }
      if (mayMutate) results.push({ node: call, flow });
    }
    return results;
  }

  #applyOptionsFlowEvents(
    initial: OptionsState[],
    declaration: ts.Declaration,
    ctx: EvalCtx,
  ): OptionsState[] {
    const declarationFile = declaration.getSourceFile().fileName;
    type Event =
      | { kind: "assign"; node: ts.Node; right: ts.Expression; flow: FlowKind }
      | { kind: "mutation"; node: ts.Node; mutation: MutationEvent; flow: FlowKind };
    const events: Event[] = [];
    for (const assigned of this.#assignmentsTo(declaration)) {
      const flow = this.#flowKind(assigned.node, ctx.bindingUse, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      events.push({ kind: "assign", node: assigned.node, right: assigned.right, flow });
    }
    for (const mutation of this.#propertyMutationsOf(declaration, "intents")) {
      const flow = this.#flowKind(mutation.node, ctx.mutationUse, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      events.push({ kind: "mutation", node: mutation.node, mutation, flow });
    }
    for (const helper of this.#bindingPassedToMutatingCall(
      declaration,
      ctx.mutationUse,
      "intents",
    )) {
      events.push({
        kind: "mutation",
        node: helper.node,
        mutation: { node: helper.node, method: "objectAssign", args: [] },
        flow: helper.flow,
      });
    }
    events.sort(
      (a, b) =>
        a.node.getSourceFile().fileName.localeCompare(
          b.node.getSourceFile().fileName,
        ) || a.node.pos - b.node.pos,
    );
    let states = initial;
    const alternatives: OptionsState[] = [];
    for (const event of events) {
      const apply = (base: OptionsState[]): OptionsState[] => {
        if (event.kind === "assign") {
          const assignedNode = event.node as ts.BinaryExpression;
          if (assignedNode.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
            return base.map((state) => ({
              intents: state.intents === null ? unknownIntentValue() : revocableValue(state.intents),
              pendingUnknown: false,
            }));
          }
          const right = this.#unwrap(event.right);
          if (
            ts.isIdentifier(right) &&
            this.#resolveDeclaration(right) === declaration
          ) {
            return base;
          }
          return this.#optionsStates(
            event.right,
            this.#ctx(ctx, { bindingUse: event.right, mutationUse: event.right }),
          );
        }
        const mutation = event.mutation;
        if (mutation.method === "propertyAssign" && mutation.args[0] !== undefined) {
          // opts.intents = [...] is a replace, not a union.
          const assigned = this.#resolveIntentsExpression(
            mutation.args[0],
            this.#ctx(ctx, { bindingUse: mutation.args[0] }),
          );
          return base.map(() => ({ intents: assigned, pendingUnknown: false }));
        }
        if (
          mutation.method === "deleteProperty" ||
          mutation.method === "objectAssign"
        ) {
          return base.map((state) => ({
            intents:
              state.intents === null
                ? unknownIntentValue()
                : revocableValue(state.intents),
            pendingUnknown: false,
          }));
        }
        if (mutation.viaProperty === true) {
          // opts.intents.push/add/remove(...)
          return base.map((state) => ({
            intents: this.#applyIntentsMutation(
              state.intents ?? [poss()],
              mutation,
              ctx,
            ),
            pendingUnknown: state.pendingUnknown,
          }));
        }
        return base;
      };
      if (event.flow === "straightline") {
        states = apply(states);
      } else {
        alternatives.push(...apply(states));
      }
    }
    return this.#dedupeOptionsStates([...states, ...alternatives]);
  }

  #intentsFromOptions(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): IntentValue {
    const states = this.#optionsStates(expression, ctx);
    const possibilities: IntentValue = [];
    for (const state of states) {
      if (state.intents === null) {
        possibilities.push(
          state.pendingUnknown ? poss([], true, true) : poss(),
        );
      } else if (state.pendingUnknown) {
        possibilities.push(...revocableValue(state.intents));
      } else {
        possibilities.push(...state.intents);
      }
    }
    return dedupePossibilities(possibilities);
  }

  // ------------------------------------------------------------------
  // Property values of an object expression
  // ------------------------------------------------------------------

  #objectLiteralPropertyValues(
    object: ts.ObjectLiteralExpression,
    property: string,
    ctx: EvalCtx,
  ): PropertyValue[] | undefined {
    let values: PropertyValue[] | undefined;
    let unknownSpread = false;
    for (const element of object.properties) {
      if (ts.isSpreadAssignment(element)) {
        const spreadValues = this.#propertyValues(
          element.expression,
          property,
          ctx,
        );
        if (spreadValues.values.length > 0) {
          values = spreadValues.values;
          unknownSpread = spreadValues.unknown;
        } else if (spreadValues.unknown) {
          unknownSpread = true;
        }
        continue;
      }
      const name =
        element.name === undefined
          ? undefined
          : this.#propertyNameText(element.name) ??
            this.#computedPropertyName(element.name, ctx);
      if (name !== property) continue;
      if (ts.isPropertyAssignment(element)) {
        values = [{ expr: element.initializer, env: ctx.env }];
      } else if (ts.isShorthandPropertyAssignment(element)) {
        values = [{ expr: element.name, env: ctx.env }];
      } else if (ts.isGetAccessorDeclaration(element)) {
        values = [{ expr: element.name as unknown as ts.Expression, env: ctx.env, getter: element }];
      } else if (ts.isMethodDeclaration(element)) {
        values = [{ expr: element.name as unknown as ts.Expression, env: ctx.env, method: element }];
      }
      unknownSpread = false;
    }
    if (values === undefined) return undefined;
    if (unknownSpread) {
      values = [...values, { expr: object, env: ctx.env, unknown: true }];
    }
    return values;
  }

  #propertyValues(
    owner: ts.Expression,
    property: string,
    ctx: EvalCtx,
  ): { values: PropertyValue[]; unknown: boolean } {
    const expr = this.#unwrap(owner);
    if (ts.isObjectLiteralExpression(expr)) {
      const values = this.#objectLiteralPropertyValues(expr, property, ctx);
      return values === undefined
        ? { values: [], unknown: false }
        : {
            values: values.filter((value) => value.unknown !== true),
            unknown: values.some((value) => value.unknown === true),
          };
    }
    if (expr.kind === ts.SyntaxKind.ThisKeyword) {
      const classNode = this.#enclosingClass(owner);
      if (classNode !== undefined) {
        const member = this.#findClassMember(classNode, property, new Set());
        if (member !== undefined) {
          if (ts.isGetAccessorDeclaration(member)) {
            return {
              values: [{ expr: owner, env: ctx.env, getter: member }],
              unknown: false,
            };
          }
          if (
            ts.isPropertyDeclaration(member) &&
            member.initializer !== undefined
          ) {
            return {
              values: [{ expr: member.initializer, env: ctx.env }],
              unknown: false,
            };
          }
          if (ts.isMethodDeclaration(member)) {
            return {
              values: [{ expr: owner, env: ctx.env, method: member }],
              unknown: false,
            };
          }
        }
        const assignments = this.#thisPropertyAssignments(classNode, property);
        if (assignments.length > 0) {
          return {
            values: assignments.map((assignment) => ({
              expr: assignment.right,
              env: ctx.env,
            })),
            unknown: assignments.some((a) => !a.inConstructor),
          };
        }
      }
      return { values: [], unknown: true };
    }
    if (ts.isNewExpression(expr)) {
      const classNode = this.#classFromConstruction(expr, ctx);
      if (classNode !== undefined) {
        const member = this.#findClassMember(classNode, property, new Set());
        if (member !== undefined) {
          if (ts.isGetAccessorDeclaration(member)) {
            return {
              values: [{ expr: owner, env: ctx.env, getter: member }],
              unknown: false,
            };
          }
          if (
            ts.isPropertyDeclaration(member) &&
            member.initializer !== undefined
          ) {
            return {
              values: [{ expr: member.initializer, env: ctx.env }],
              unknown: false,
            };
          }
          if (ts.isMethodDeclaration(member)) {
            return {
              values: [{ expr: owner, env: ctx.env, method: member }],
              unknown: false,
            };
          }
        }
        const ctor = classNode.members.find(ts.isConstructorDeclaration);
        const paramProperty = ctor?.parameters.find(
          (parameter) =>
            ts.isIdentifier(parameter.name) &&
            parameter.name.text === property &&
            parameter.modifiers !== undefined &&
            parameter.modifiers.length > 0,
        );
        if (paramProperty !== undefined && ctor !== undefined) {
          const env = this.#bindParameters(ctor, expr.arguments ?? [], ctx, expr);
          const value = env.get(this.#nodeKey(paramProperty));
          if (value?.expr !== undefined) {
            return { values: [{ expr: value.expr, env: value.env }], unknown: false };
          }
          return { values: [], unknown: true };
        }
        const assignments = this.#thisPropertyAssignments(classNode, property)
          .filter((assignment) => assignment.inConstructor);
        if (assignments.length > 0 && ctor !== undefined) {
          const env = this.#bindParameters(ctor, expr.arguments ?? [], ctx, expr);
          return {
            values: assignments.map((assignment) => ({
              expr: assignment.right,
              env,
            })),
            unknown: false,
          };
        }
        return { values: [], unknown: false };
      }
      return { values: [], unknown: true };
    }
    if (ts.isIdentifier(expr)) {
      const declaration = this.#resolveDeclaration(expr);
      if (declaration === undefined) return { values: [], unknown: true };
      const visitKey = `prop:${this.#nodeKey(declaration)}:${property}:${this.#nodeKey(ctx.bindingUse)}`;
      if (ctx.visited.has(visitKey)) return { values: [], unknown: true };
      const nextCtx = this.#ctx(ctx, {
        visited: new Set([...ctx.visited, visitKey]),
      });
      const envValue = ctx.env.get(this.#nodeKey(declaration));
      let result: { values: PropertyValue[]; unknown: boolean } = {
        values: [],
        unknown: true,
      };
      if (envValue?.expr !== undefined) {
        result = this.#propertyValues(
          envValue.expr,
          property,
          this.#ctx(nextCtx, { env: envValue.env, bindingUse: envValue.expr }),
        );
      } else if (ts.isParameter(declaration)) {
        const callsites = this.#parameterCallsiteArguments(declaration, nextCtx);
        if (callsites.length > 0) {
          const values: PropertyValue[] = [];
          let unknown = false;
          for (const callsite of callsites) {
            if (callsite.expr === undefined) {
              unknown = true;
              continue;
            }
            const part = this.#propertyValues(
              callsite.expr,
              property,
              this.#ctx(nextCtx, { env: callsite.env, bindingUse: callsite.expr }),
            );
            values.push(...part.values);
            unknown = unknown || part.unknown;
          }
          result = { values, unknown };
        }
      } else if (ts.isVariableDeclaration(declaration)) {
        if (declaration.initializer !== undefined) {
          result = this.#propertyValues(
            declaration.initializer,
            property,
            this.#ctx(nextCtx, { bindingUse: declaration.initializer }),
          );
        }
      } else if (ts.isImportSpecifier(declaration)) {
        const resolved = this.#resolveDeclaration(declaration.name);
        if (
          resolved !== undefined &&
          resolved !== declaration &&
          ts.isVariableDeclaration(resolved) &&
          resolved.initializer !== undefined
        ) {
          result = this.#propertyValues(
            resolved.initializer,
            property,
            this.#ctx(nextCtx, { bindingUse: resolved.initializer }),
          );
        }
      } else if (ts.isEnumDeclaration(declaration)) {
        const member = declaration.members.find(
          (candidate) =>
            this.#propertyNameText(candidate.name) === property,
        );
        if (member?.initializer !== undefined) {
          return {
            values: [{ expr: member.initializer, env: ctx.env }],
            unknown: false,
          };
        }
        return { values: [], unknown: true };
      }
      // Flow: owner reassignment and owner.<property> writes.
      if (
        ts.isVariableDeclaration(declaration) ||
        ts.isParameter(declaration)
      ) {
        result = this.#applyPropertyValueFlow(result, declaration, property, nextCtx);
      }
      return result;
    }
    if (ts.isCallExpression(expr)) {
      const functions = this.#resolveFunctionDeclarations(expr.expression, ctx);
      const values: PropertyValue[] = [];
      let unknown = functions.length === 0;
      for (const fn of functions) {
        if (fn.body === undefined) {
          unknown = true;
          continue;
        }
        const env = this.#bindParameters(fn, expr.arguments, ctx, expr);
        for (const returned of this.#functionReturnExpressions(fn)) {
          const part = this.#propertyValues(
            returned,
            property,
            this.#ctx(ctx, { env, bindingUse: returned, mutationUse: returned }),
          );
          values.push(...part.values);
          unknown = unknown || part.unknown;
        }
      }
      return { values, unknown };
    }
    if (ts.isConditionalExpression(expr)) {
      const left = this.#propertyValues(expr.whenTrue, property, ctx);
      const right = this.#propertyValues(expr.whenFalse, property, ctx);
      return {
        values: [...left.values, ...right.values],
        unknown: left.unknown || right.unknown,
      };
    }
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      const innerProperty = this.#memberName(expr);
      if (innerProperty !== undefined) {
        const inner = this.#propertyValues(expr.expression, innerProperty, ctx);
        const values: PropertyValue[] = [];
        let unknown = inner.unknown;
        for (const value of inner.values) {
          if (value.getter !== undefined) {
            unknown = true;
            continue;
          }
          const part = this.#propertyValues(
            value.expr,
            property,
            this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
          );
          values.push(...part.values);
          unknown = unknown || part.unknown;
        }
        return { values, unknown };
      }
    }
    return { values: [], unknown: true };
  }

  #applyPropertyValueFlow(
    initial: { values: PropertyValue[]; unknown: boolean },
    declaration: ts.Declaration,
    property: string,
    ctx: EvalCtx,
  ): { values: PropertyValue[]; unknown: boolean } {
    const declarationFile = declaration.getSourceFile().fileName;
    let result = initial;
    const alternatives: PropertyValue[] = [];
    let alternativeUnknown = false;
    type Event =
      | { kind: "assign"; node: ts.Node; right: ts.Expression; flow: FlowKind }
      | { kind: "mutation"; node: ts.Node; mutation: MutationEvent; flow: FlowKind };
    const events: Event[] = [];
    for (const assigned of this.#assignmentsTo(declaration)) {
      const flow = this.#flowKind(assigned.node, ctx.bindingUse, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      events.push({ kind: "assign", node: assigned.node, right: assigned.right, flow });
    }
    for (const mutation of this.#propertyMutationsOf(declaration, property)) {
      const flow = this.#flowKind(mutation.node, ctx.mutationUse, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      events.push({ kind: "mutation", node: mutation.node, mutation, flow });
    }
    events.sort((a, b) => a.node.pos - b.node.pos);
    for (const event of events) {
      const apply = (
        base: { values: PropertyValue[]; unknown: boolean },
      ): { values: PropertyValue[]; unknown: boolean } => {
        if (event.kind === "assign") {
          const right = this.#unwrap(event.right);
          if (
            ts.isIdentifier(right) &&
            this.#resolveDeclaration(right) === declaration
          ) {
            return base;
          }
          return this.#propertyValues(
            event.right,
            property,
            this.#ctx(ctx, { bindingUse: event.right, mutationUse: event.right }),
          );
        }
        const mutation = event.mutation;
        if (mutation.method === "propertyAssign" && mutation.args[0] !== undefined) {
          return {
            values: [{ expr: mutation.args[0], env: ctx.env }],
            unknown: false,
          };
        }
        if (
          mutation.method === "deleteProperty" ||
          mutation.method === "objectAssign"
        ) {
          return { values: base.values, unknown: true };
        }
        // owner.<property>.push(...) etc. is handled by the intents
        // evaluator; for a plain property value it is uncertainty.
        return { values: base.values, unknown: true };
      };
      if (event.flow === "straightline") {
        result = apply(result);
      } else {
        const applied = apply(result);
        alternatives.push(...applied.values);
        alternativeUnknown = alternativeUnknown || applied.unknown;
      }
    }
    if (alternatives.length > 0 || alternativeUnknown) {
      return {
        values: [...result.values, ...alternatives],
        unknown: result.unknown || alternativeUnknown,
      };
    }
    return result;
  }

  // ------------------------------------------------------------------
  // Intents expression evaluation
  // ------------------------------------------------------------------

  #applyIntentsMutation(
    base: IntentValue,
    mutation: MutationEvent,
    ctx: EvalCtx,
  ): IntentValue {
    const method = mutation.method;
    if (method === "push" || method === "unshift" || method === "add") {
      let added: IntentValue = [poss()];
      for (const argument of mutation.args) {
        added = combineAdditive(
          added,
          this.#resolveIntentsExpression(argument, ctx),
        );
      }
      if (mutation.args.length === 0) {
        added = [poss([], true)];
      }
      return applyAdd(base, added);
    }
    if (method === "remove") {
      let removed: IntentValue = [poss()];
      for (const argument of mutation.args) {
        removed = combineAdditive(
          removed,
          this.#resolveIntentsExpression(argument, ctx),
        );
      }
      if (mutation.args.length === 0) removed = [poss([], true)];
      return applyRemove(base, removed);
    }
    if (method === "sort" || method === "reverse" || method === "freeze") {
      return base;
    }
    if (method === "propertyAssign") {
      // intents.length = 1 / intents[0] = ... : may revoke.
      return revocableValue(base);
    }
    // pop/shift/splice/fill/copyWithin/delete/Object.assign: may revoke.
    return revocableValue(base);
  }

  #resolveIntentsExpression(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): IntentValue {
    const expr = this.#unwrap(expression);
    if (ts.isArrayLiteralExpression(expr)) {
      let result: IntentValue = [poss()];
      for (const element of expr.elements) {
        const part = ts.isSpreadElement(element)
          ? this.#resolveIntentsExpression(element.expression, ctx)
          : this.#resolveIntentsExpression(element, ctx);
        result = combineAdditive(result, part);
      }
      return result;
    }
    if (ts.isStringLiteral(expr) || ts.isNoSubstitutionTemplateLiteral(expr)) {
      const intent = intentByName(expr.text);
      if (intent !== undefined) return [poss([intent.name])];
      const numeric = Number(expr.text);
      if (Number.isFinite(numeric) && expr.text.trim() !== "") {
        return [this.#possibilityFromNumber(numeric)];
      }
      return unknownIntentValue();
    }
    const flagName = this.#intentFlagName(expr);
    if (flagName !== undefined) {
      const intent = intentByName(flagName);
      return intent !== undefined
        ? [poss([intent.name])]
        : unknownIntentValue();
    }
    if (ts.isConditionalExpression(expr)) {
      return unionPossibilities(
        this.#resolveIntentsExpression(expr.whenTrue, ctx),
        this.#resolveIntentsExpression(expr.whenFalse, ctx),
      );
    }
    if (ts.isBinaryExpression(expr)) {
      const operator = expr.operatorToken.kind;
      if (operator === ts.SyntaxKind.BarToken) {
        return combineAdditive(
          this.#resolveIntentsExpression(expr.left, ctx),
          this.#resolveIntentsExpression(expr.right, ctx),
        );
      }
      if (operator === ts.SyntaxKind.AmpersandToken) {
        const left = this.#resolveIntentsExpression(expr.left, ctx);
        const right = this.#resolveIntentsExpression(expr.right, ctx);
        const out: IntentValue = [];
        for (const a of left) {
          for (const b of right) {
            out.push(
              poss(
                [...a.known].filter((name) => b.known.has(name)),
                a.unknown || b.unknown,
                a.mayRemove || b.mayRemove,
              ),
            );
          }
        }
        return dedupePossibilities(out);
      }
      const numeric = this.#evaluateNumberExpression(expr, ctx);
      if (!numeric.unknown && numeric.values.size > 0) {
        return dedupePossibilities(
          [...numeric.values].map((value) =>
            this.#possibilityFromNumber(value),
          ),
        );
      }
      return unknownIntentValue();
    }
    if (
      ts.isNumericLiteral(expr) ||
      (ts.isPrefixUnaryExpression(expr) &&
        (expr.operator === ts.SyntaxKind.MinusToken ||
          expr.operator === ts.SyntaxKind.TildeToken))
    ) {
      const numeric = this.#evaluateNumberExpression(expr, ctx);
      if (!numeric.unknown && numeric.values.size > 0) {
        return dedupePossibilities(
          [...numeric.values].map((value) =>
            this.#possibilityFromNumber(value),
          ),
        );
      }
      return unknownIntentValue();
    }
    if (ts.isIdentifier(expr)) {
      return this.#identifierIntents(expr, ctx);
    }
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      const visitKey = `intents-prop:${this.#nodeKey(expr)}`;
      if (ctx.visited.has(visitKey)) return unknownIntentValue();
      ctx = this.#ctx(ctx, {
        visited: new Set([...ctx.visited, visitKey]),
      });
      // client.options.intents in an options-assignment RHS.
      if (
        this.#memberName(expr) === "intents" &&
        ctx.currentOptions !== undefined
      ) {
        const options = this.#unwrap(expr.expression);
        if (
          (ts.isPropertyAccessExpression(options) ||
            ts.isElementAccessExpression(options)) &&
          this.#memberName(options) === "options"
        ) {
          return ctx.currentOptions.possibilities;
        }
      }
      const memberName = this.#memberName(expr);
      if (memberName !== undefined) {
        const values = this.#propertyValues(expr.expression, memberName, ctx);
        if (values.values.length > 0) {
          let result: IntentValue = [];
          for (const value of values.values) {
            if (value.getter !== undefined) {
              const visitKey = `getter-intents:${this.#nodeKey(value.getter)}`;
              if (ctx.visited.has(visitKey)) {
                result = unionPossibilities(result, unknownIntentValue());
              } else {
                for (const returned of this.#functionReturnExpressions(value.getter)) {
                  result = unionPossibilities(
                    result,
                    this.#resolveIntentsExpression(
                      returned,
                      this.#ctx(ctx, {
                        bindingUse: returned,
                        visited: new Set([...ctx.visited, visitKey]),
                      }),
                    ),
                  );
                }
              }
            } else if (value.method !== undefined) {
              result = unionPossibilities(result, unknownIntentValue());
            } else {
              result = unionPossibilities(
                result,
                this.#resolveIntentsExpression(
                  value.expr,
                  this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
                ),
              );
            }
          }
          if (values.unknown) {
            result = unionPossibilities(result, unknownIntentValue());
          }
          return result;
        }
      }
      return unknownIntentValue();
    }
    if (ts.isNewExpression(expr) || ts.isCallExpression(expr)) {
      const callee = this.#unwrap(expr.expression);
      const isIntentsBitField =
        (ts.isIdentifier(callee) &&
          this.#discordImportName(callee) === "IntentsBitField") ||
        ((ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
          this.#discordMemberName(callee) === "IntentsBitField");
      if (isIntentsBitField) {
        let result: IntentValue = [poss()];
        for (const argument of expr.arguments ?? []) {
          result = combineAdditive(
            result,
            this.#resolveIntentsExpression(argument, ctx),
          );
        }
        return result;
      }
      if (ts.isCallExpression(expr)) {
        if (
          ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)
        ) {
          const method = this.#memberName(callee);
          if (method === "add" || method === "remove" || method === "freeze") {
            const base = this.#resolveIntentsExpression(callee.expression, ctx);
            if (method === "freeze") return base;
            let operand: IntentValue = [poss()];
            for (const argument of expr.arguments) {
              operand = combineAdditive(
                operand,
                this.#resolveIntentsExpression(argument, ctx),
              );
            }
            if (expr.arguments.length === 0) operand = [poss([], true)];
            return method === "add"
              ? applyAdd(base, operand)
              : applyRemove(base, operand);
          }
          if (method === "toArray") {
            return this.#resolveIntentsExpression(callee.expression, ctx);
          }
        }
        // Project function returning intents.
        const functions = this.#resolveFunctionDeclarations(expr.expression, ctx);
        if (functions.length > 0) {
          let result: IntentValue = [];
          for (const fn of functions) {
            if (fn.body === undefined) {
              result = unionPossibilities(result, unknownIntentValue());
              continue;
            }
            const visitKey = `intents-fn:${this.#nodeKey(fn)}:${this.#nodeKey(expr)}`;
            if (ctx.visited.has(visitKey)) {
              result = unionPossibilities(result, unknownIntentValue());
              continue;
            }
            const env = this.#bindParameters(fn, expr.arguments, ctx, expr);
            const nextCtx = this.#ctx(ctx, {
              env,
              visited: new Set([...ctx.visited, visitKey]),
            });
            const returns = this.#functionReturnExpressions(fn);
            if (returns.length === 0) {
              result = unionPossibilities(result, unknownIntentValue());
            }
            for (const returned of returns) {
              result = unionPossibilities(
                result,
                this.#resolveIntentsExpression(
                  returned,
                  this.#ctx(nextCtx, {
                    bindingUse: returned,
                    mutationUse: returned,
                  }),
                ),
              );
            }
          }
          return result;
        }
      }
      return unknownIntentValue();
    }
    if (ts.isAwaitExpression(expr)) {
      return this.#resolveIntentsExpression(expr.expression, ctx);
    }
    return unknownIntentValue();
  }

  #possibilityFromNumber(value: number): IntentPossibility {
    const known = new Set<string>();
    for (let bit = 0; bit < 31; bit += 1) {
      if ((value & (1 << bit)) !== 0) {
        const intent = intentByBit(bit);
        if (intent !== undefined) known.add(intent.name);
      }
    }
    return poss(known);
  }

  #identifierIntents(
    identifier: ts.Identifier,
    ctx: EvalCtx,
  ): IntentValue {
    const declaration = this.#resolveDeclaration(identifier);
    if (declaration === undefined) return unknownIntentValue();
    const visitKey = `intents-id:${this.#nodeKey(declaration)}:${this.#nodeKey(ctx.bindingUse)}`;
    if (ctx.visited.has(visitKey)) return unknownIntentValue();
    const nextCtx = this.#ctx(ctx, {
      visited: new Set([...ctx.visited, visitKey]),
    });
    let base: IntentValue | undefined;
    const envValue = ctx.env.get(this.#nodeKey(declaration));
    if (envValue !== undefined) {
      base = this.#intentsFromBindingValue(envValue, nextCtx);
    } else if (ts.isParameter(declaration)) {
      const callsites = this.#parameterCallsiteArguments(declaration, nextCtx);
      if (callsites.length > 0) {
        base = callsites.reduce<IntentValue>(
          (acc, callsite) =>
            unionPossibilities(
              acc,
              this.#intentsFromBindingValue(callsite, nextCtx),
            ),
          [],
        );
      } else if (declaration.initializer !== undefined) {
        base = this.#resolveIntentsExpression(declaration.initializer, nextCtx);
      }
    } else if (ts.isBindingElement(declaration)) {
      base = this.#destructuredIntents(declaration, nextCtx);
    } else if (ts.isVariableDeclaration(declaration)) {
      if (declaration.initializer !== undefined) {
        base = this.#resolveIntentsExpression(
          declaration.initializer,
          this.#ctx(nextCtx, {
            bindingUse: declaration.initializer,
            mutationUse: ctx.mutationUse,
          }),
        );
      }
    } else if (ts.isImportSpecifier(declaration)) {
      const resolved = this.#resolveDeclaration(declaration.name);
      if (
        resolved !== undefined &&
        resolved !== declaration &&
        ts.isVariableDeclaration(resolved) &&
        resolved.initializer !== undefined
      ) {
        base = this.#resolveIntentsExpression(
          resolved.initializer,
          this.#ctx(nextCtx, { bindingUse: resolved.initializer }),
        );
      }
    } else if (ts.isEnumMember(declaration)) {
      if (declaration.initializer !== undefined) {
        base = this.#resolveIntentsExpression(declaration.initializer, nextCtx);
      }
    }
    if (base === undefined) base = unknownIntentValue();
    if (
      ts.isVariableDeclaration(declaration) ||
      ts.isParameter(declaration)
    ) {
      base = this.#applyIntentsFlowEvents(base, declaration, nextCtx);
    }
    return base;
  }

  #intentsFromBindingValue(
    value: BindingValue,
    ctx: EvalCtx,
  ): IntentValue {
    if (value.missing) return unknownIntentValue();
    if (value.rest !== undefined) {
      let result: IntentValue = [poss()];
      for (const element of value.rest) {
        result = combineAdditive(
          result,
          this.#resolveIntentsExpression(
            element,
            this.#ctx(ctx, { env: value.env, bindingUse: element }),
          ),
        );
      }
      return result;
    }
    if (value.expr !== undefined) {
      return this.#resolveIntentsExpression(
        value.expr,
        this.#ctx(ctx, {
          env: value.env,
          bindingUse: value.expr,
          mutationUse: value.expr,
        }),
      );
    }
    return unknownIntentValue();
  }

  #destructuredIntents(
    declaration: ts.BindingElement,
    ctx: EvalCtx,
  ): IntentValue {
    const property = this.#bindingFieldName(declaration);
    const parent = declaration.parent.parent;
    if (property === undefined) return unknownIntentValue();
    // const { Guilds } = GatewayIntentBits / const { GuildMemberAdd } = Events
    if (ts.isVariableDeclaration(parent) && parent.initializer !== undefined) {
      const initializer = this.#unwrap(parent.initializer);
      if (
        ts.isIdentifier(initializer) &&
        this.#discordImportName(initializer) === "GatewayIntentBits"
      ) {
        const intent = intentByName(property);
        return intent !== undefined
          ? [poss([intent.name])]
          : unknownIntentValue();
      }
      const values = this.#propertyValues(parent.initializer, property, ctx);
      if (values.values.length > 0) {
        let result: IntentValue = [];
        for (const value of values.values) {
          result = unionPossibilities(
            result,
            this.#resolveIntentsExpression(
              value.expr,
              this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
            ),
          );
        }
        if (values.unknown) {
          result = unionPossibilities(result, unknownIntentValue());
        }
        return result;
      }
      // const [first] = [GatewayIntentBits.Guilds]
      if (
        ts.isArrayLiteralExpression(initializer) &&
        ts.isArrayBindingPattern(declaration.parent)
      ) {
        const index = declaration.parent.elements.indexOf(declaration);
        const element = initializer.elements[index];
        if (element !== undefined) {
          return this.#resolveIntentsExpression(element, ctx);
        }
      }
    }
    if (ts.isParameter(parent)) {
      const envValue = ctx.env.get(this.#nodeKey(parent));
      const owners: BindingValue[] =
        envValue !== undefined
          ? [envValue]
          : this.#parameterCallsiteArguments(parent, ctx);
      let result: IntentValue = [];
      for (const owner of owners) {
        if (owner.expr === undefined) {
          result = unionPossibilities(result, unknownIntentValue());
          continue;
        }
        const values = this.#propertyValues(
          owner.expr,
          property,
          this.#ctx(ctx, { env: owner.env, bindingUse: owner.expr }),
        );
        if (values.values.length === 0) {
          result = unionPossibilities(result, unknownIntentValue());
        }
        for (const value of values.values) {
          result = unionPossibilities(
            result,
            this.#resolveIntentsExpression(
              value.expr,
              this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
            ),
          );
        }
        if (values.unknown) {
          result = unionPossibilities(result, unknownIntentValue());
        }
      }
      return result.length > 0 ? result : unknownIntentValue();
    }
    return unknownIntentValue();
  }

  /**
   * Reassignments and mutations of an intents binding before the use
   * point. Straight-line events apply in order (last assignment wins);
   * conditional/other-function events become alternative possibilities;
   * events after construction are ignored (discord.js copies).
   */
  #applyIntentsFlowEvents(
    initial: IntentValue,
    declaration: ts.Declaration,
    ctx: EvalCtx,
  ): IntentValue {
    const declarationFile = declaration.getSourceFile().fileName;
    type Event =
      | { kind: "assign"; node: ts.BinaryExpression; right: ts.Expression; flow: FlowKind }
      | { kind: "mutation"; node: ts.Node; mutation: MutationEvent; flow: FlowKind };
    const events: Event[] = [];
    for (const assigned of this.#assignmentsTo(declaration)) {
      const flow = this.#flowKind(assigned.node, ctx.bindingUse, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      events.push({ kind: "assign", node: assigned.node, right: assigned.right, flow });
    }
    for (const mutation of this.#mutationsOf(declaration)) {
      const flow = this.#flowKind(mutation.node, ctx.mutationUse, declarationFile);
      if (flow === "after" || flow === "dead") continue;
      events.push({ kind: "mutation", node: mutation.node, mutation, flow });
    }
    for (const helper of this.#bindingPassedToMutatingCall(
      declaration,
      ctx.mutationUse,
      undefined,
    )) {
      events.push({
        kind: "mutation",
        node: helper.node,
        mutation: { node: helper.node, method: "helperMutation", args: [] },
        flow: helper.flow,
      });
    }
    // Mutations through a plain alias: const alias = intents; alias.push(...)
    for (const alias of this.#aliasesOf(declaration)) {
      for (const mutation of this.#mutationsOf(alias)) {
        const flow = this.#flowKind(mutation.node, ctx.mutationUse, declarationFile);
        if (flow === "after" || flow === "dead") continue;
        events.push({ kind: "mutation", node: mutation.node, mutation, flow });
      }
    }
    events.sort(
      (a, b) =>
        a.node.getSourceFile().fileName.localeCompare(
          b.node.getSourceFile().fileName,
        ) || a.node.pos - b.node.pos,
    );
    let current = initial;
    const alternatives: IntentValue = [];
    for (const event of events) {
      const apply = (base: IntentValue): IntentValue => {
        if (event.kind === "assign") {
          const operator = event.node.operatorToken.kind;
          if (operator === ts.SyntaxKind.EqualsToken) {
            const right = this.#unwrap(event.right);
            if (
              ts.isIdentifier(right) &&
              this.#resolveDeclaration(right) === declaration
            ) {
              return base;
            }
            return this.#resolveIntentsExpression(
              event.right,
              this.#ctx(ctx, {
                bindingUse: event.right,
                mutationUse: event.right,
              }),
            );
          }
          if (operator === ts.SyntaxKind.BarEqualsToken) {
            return applyAdd(
              base,
              this.#resolveIntentsExpression(event.right, ctx),
            );
          }
          if (operator === ts.SyntaxKind.AmpersandEqualsToken) {
            const right = this.#resolveIntentsExpression(event.right, ctx);
            const out: IntentValue = [];
            for (const a of base) {
              for (const b of right) {
                out.push(
                  poss(
                    [...a.known].filter((name) => b.known.has(name)),
                    a.unknown || b.unknown,
                    a.mayRemove || b.mayRemove,
                  ),
                );
              }
            }
            return dedupePossibilities(out);
          }
          return revocableValue(base);
        }
        return this.#applyIntentsMutation(base, event.mutation, ctx);
      };
      if (event.flow === "straightline") {
        current = apply(current);
      } else {
        alternatives.push(...apply(current));
      }
    }
    return unionPossibilities(current, alternatives);
  }

  #aliasesOf(declaration: ts.Declaration): ts.VariableDeclaration[] {
    const aliases: ts.VariableDeclaration[] = [];
    for (const sourceFile of this.#project.sourceFiles) {
      const stack: ts.Node[] = [sourceFile];
      while (stack.length > 0) {
        const node = stack.pop() as ts.Node;
        if (
          ts.isVariableDeclaration(node) &&
          node.initializer !== undefined &&
          ts.isIdentifier(this.#unwrap(node.initializer)) &&
          this.#resolveDeclaration(
            this.#unwrap(node.initializer) as ts.Identifier,
          ) === declaration &&
          this.#assignmentsTo(node).length === 0
        ) {
          aliases.push(node);
        }
        node.forEachChild((child) => {
          stack.push(child);
        });
      }
    }
    return aliases;
  }

  #intentFlagName(expression: ts.Expression): string | undefined {
    const expr = this.#unwrap(expression);
    if (
      !ts.isPropertyAccessExpression(expr) &&
      !ts.isElementAccessExpression(expr)
    ) {
      return undefined;
    }
    const flag = this.#memberName(expr);
    if (flag === undefined) return undefined;
    const owner = this.#unwrap(expr.expression);
    if (
      ts.isIdentifier(owner) &&
      this.#discordImportName(owner) === "GatewayIntentBits"
    ) {
      return flag;
    }
    if (this.#isDiscordNamespaceMember(owner, "GatewayIntentBits")) {
      return flag;
    }
    if (
      (ts.isPropertyAccessExpression(owner) ||
        ts.isElementAccessExpression(owner)) &&
      this.#memberName(owner) === "Flags"
    ) {
      const flagsOwner = this.#unwrap(owner.expression);
      if (
        (ts.isIdentifier(flagsOwner) &&
          this.#discordImportName(flagsOwner) === "IntentsBitField") ||
        this.#isDiscordNamespaceMember(flagsOwner, "IntentsBitField")
      ) {
        return flag;
      }
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // Numeric and string/event evaluation
  // ------------------------------------------------------------------

  #evaluateNumberExpression(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): { values: Set<number>; unknown: boolean } {
    const expr = this.#unwrap(expression);
    if (ts.isNumericLiteral(expr)) {
      const value = Number(expr.text.replace(/_/g, ""));
      return Number.isFinite(value)
        ? { values: new Set([value]), unknown: false }
        : { values: new Set(), unknown: true };
    }
    const flagName = this.#intentFlagName(expr);
    if (flagName !== undefined) {
      const intent = intentByName(flagName);
      return intent !== undefined
        ? { values: new Set([1 << intent.bit]), unknown: false }
        : { values: new Set(), unknown: true };
    }
    if (ts.isPrefixUnaryExpression(expr)) {
      const operand = this.#evaluateNumberExpression(expr.operand, ctx);
      const values = new Set<number>();
      for (const value of operand.values) {
        if (expr.operator === ts.SyntaxKind.MinusToken) values.add(-value);
        else if (expr.operator === ts.SyntaxKind.TildeToken) values.add(~value);
        else if (expr.operator === ts.SyntaxKind.PlusToken) values.add(value);
      }
      return { values, unknown: operand.unknown || values.size === 0 };
    }
    if (ts.isBinaryExpression(expr)) {
      const left = this.#evaluateNumberExpression(expr.left, ctx);
      const right = this.#evaluateNumberExpression(expr.right, ctx);
      const values = new Set<number>();
      for (const a of left.values) {
        for (const b of right.values) {
          switch (expr.operatorToken.kind) {
            case ts.SyntaxKind.BarToken: values.add(a | b); break;
            case ts.SyntaxKind.AmpersandToken: values.add(a & b); break;
            case ts.SyntaxKind.CaretToken: values.add(a ^ b); break;
            case ts.SyntaxKind.LessThanLessThanToken: values.add(a << b); break;
            case ts.SyntaxKind.GreaterThanGreaterThanToken: values.add(a >> b); break;
            case ts.SyntaxKind.PlusToken: values.add(a + b); break;
            case ts.SyntaxKind.MinusToken: values.add(a - b); break;
            case ts.SyntaxKind.AsteriskToken: values.add(a * b); break;
            default: break;
          }
        }
      }
      return {
        values,
        unknown: left.unknown || right.unknown || values.size === 0,
      };
    }
    if (ts.isConditionalExpression(expr)) {
      const left = this.#evaluateNumberExpression(expr.whenTrue, ctx);
      const right = this.#evaluateNumberExpression(expr.whenFalse, ctx);
      return {
        values: new Set([...left.values, ...right.values]),
        unknown: left.unknown || right.unknown,
      };
    }
    if (ts.isIdentifier(expr)) {
      return this.#identifierNumber(expr, ctx);
    }
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      const visitKey = `number-prop:${this.#nodeKey(expr)}`;
      if (ctx.visited.has(visitKey)) {
        return { values: new Set(), unknown: true };
      }
      ctx = this.#ctx(ctx, {
        visited: new Set([...ctx.visited, visitKey]),
      });
      const memberName = this.#memberName(expr);
      if (memberName !== undefined) {
        const values = this.#propertyValues(expr.expression, memberName, ctx);
        const numbers = new Set<number>();
        let unknown = values.unknown || values.values.length === 0;
        for (const value of values.values) {
          const part = this.#evaluateNumberExpression(
            value.expr,
            this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
          );
          for (const number of part.values) numbers.add(number);
          unknown = unknown || part.unknown;
        }
        return { values: numbers, unknown };
      }
    }
    return { values: new Set(), unknown: true };
  }

  #identifierNumber(
    identifier: ts.Identifier,
    ctx: EvalCtx,
  ): { values: Set<number>; unknown: boolean } {
    const declaration = this.#resolveDeclaration(identifier);
    if (declaration === undefined) return { values: new Set(), unknown: true };
    const visitKey = `number-id:${this.#nodeKey(declaration)}:${this.#nodeKey(ctx.bindingUse)}`;
    if (ctx.visited.has(visitKey)) return { values: new Set(), unknown: true };
    const nextCtx = this.#ctx(ctx, {
      visited: new Set([...ctx.visited, visitKey]),
    });
    let result: { values: Set<number>; unknown: boolean } = {
      values: new Set(),
      unknown: true,
    };
    const envValue = ctx.env.get(this.#nodeKey(declaration));
    if (envValue?.expr !== undefined) {
      result = this.#evaluateNumberExpression(
        envValue.expr,
        this.#ctx(nextCtx, { env: envValue.env, bindingUse: envValue.expr }),
      );
    } else if (ts.isParameter(declaration)) {
      const callsites = this.#parameterCallsiteArguments(declaration, nextCtx);
      if (callsites.length > 0) {
        const values = new Set<number>();
        let unknown = false;
        for (const callsite of callsites) {
          if (callsite.expr === undefined) {
            unknown = true;
            continue;
          }
          const part = this.#evaluateNumberExpression(
            callsite.expr,
            this.#ctx(nextCtx, { env: callsite.env, bindingUse: callsite.expr }),
          );
          for (const value of part.values) values.add(value);
          unknown = unknown || part.unknown;
        }
        result = { values, unknown };
      } else if (declaration.initializer !== undefined) {
        result = this.#evaluateNumberExpression(declaration.initializer, nextCtx);
      }
    } else if (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined
    ) {
      result = this.#evaluateNumberExpression(
        declaration.initializer,
        this.#ctx(nextCtx, { bindingUse: declaration.initializer }),
      );
    } else if (
      ts.isEnumMember(declaration) &&
      declaration.initializer !== undefined
    ) {
      result = this.#evaluateNumberExpression(declaration.initializer, nextCtx);
    }
    // Reassignments: last straight-line assignment before the use wins.
    if (
      ts.isVariableDeclaration(declaration) ||
      ts.isParameter(declaration)
    ) {
      const declarationFile = declaration.getSourceFile().fileName;
      const alternatives = new Set<number>();
      let alternativeUnknown = false;
      for (const assigned of this.#assignmentsTo(declaration)) {
        const flow = this.#flowKind(assigned.node, ctx.bindingUse, declarationFile);
        if (flow === "after" || flow === "dead") continue;
        const operator = assigned.node.operatorToken.kind;
        let assignedValue: { values: Set<number>; unknown: boolean };
        if (operator === ts.SyntaxKind.EqualsToken) {
          assignedValue = this.#evaluateNumberExpression(
            assigned.right,
            this.#ctx(nextCtx, { bindingUse: assigned.right }),
          );
        } else {
          const right = this.#evaluateNumberExpression(assigned.right, nextCtx);
          const values = new Set<number>();
          for (const a of result.values) {
            for (const b of right.values) {
              if (operator === ts.SyntaxKind.BarEqualsToken) values.add(a | b);
              else if (operator === ts.SyntaxKind.AmpersandEqualsToken) values.add(a & b);
              else if (operator === ts.SyntaxKind.PlusEqualsToken) values.add(a + b);
              else if (operator === ts.SyntaxKind.MinusEqualsToken) values.add(a - b);
            }
          }
          assignedValue = {
            values,
            unknown: result.unknown || right.unknown || values.size === 0,
          };
        }
        if (flow === "straightline") {
          result = assignedValue;
        } else {
          for (const value of assignedValue.values) alternatives.add(value);
          alternativeUnknown = alternativeUnknown || assignedValue.unknown;
        }
      }
      if (alternatives.size > 0 || alternativeUnknown) {
        result = {
          values: new Set([...result.values, ...alternatives]),
          unknown: result.unknown || alternativeUnknown,
        };
      }
    }
    return result;
  }

  #evaluateStringExpression(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): { values: Set<string>; unknown: boolean } {
    const expr = this.#unwrap(expression);
    if (
      ts.isStringLiteral(expr) ||
      ts.isNoSubstitutionTemplateLiteral(expr)
    ) {
      return { values: new Set([expr.text]), unknown: false };
    }
    if (ts.isTemplateExpression(expr)) {
      let values = new Set([expr.head.text]);
      let unknown = false;
      for (const span of expr.templateSpans) {
        const part = this.#evaluateStringExpression(span.expression, ctx);
        const next = new Set<string>();
        for (const prefix of values) {
          for (const middle of part.values) {
            next.add(prefix + middle + span.literal.text);
          }
        }
        values = next;
        unknown = unknown || part.unknown;
      }
      return { values, unknown: unknown || values.size === 0 };
    }
    if (
      ts.isBinaryExpression(expr) &&
      expr.operatorToken.kind === ts.SyntaxKind.PlusToken
    ) {
      const left = this.#evaluateStringExpression(expr.left, ctx);
      const right = this.#evaluateStringExpression(expr.right, ctx);
      const values = new Set<string>();
      for (const a of left.values) {
        for (const b of right.values) values.add(a + b);
      }
      return {
        values,
        unknown: left.unknown || right.unknown || values.size === 0,
      };
    }
    if (ts.isConditionalExpression(expr)) {
      const left = this.#evaluateStringExpression(expr.whenTrue, ctx);
      const right = this.#evaluateStringExpression(expr.whenFalse, ctx);
      return {
        values: new Set([...left.values, ...right.values]),
        unknown: left.unknown || right.unknown,
      };
    }
    // Events.GuildMemberAdd and aliases/barrels thereof.
    if (
      ts.isPropertyAccessExpression(expr) ||
      ts.isElementAccessExpression(expr)
    ) {
      const visitKey = `string-prop:${this.#nodeKey(expr)}`;
      if (ctx.visited.has(visitKey)) {
        return { values: new Set(), unknown: true };
      }
      ctx = this.#ctx(ctx, {
        visited: new Set([...ctx.visited, visitKey]),
      });
      const member = this.#memberName(expr);
      if (member !== undefined) {
        const owner = this.#unwrap(expr.expression);
        if (
          (ts.isIdentifier(owner) &&
            this.#discordImportName(owner) === "Events") ||
          this.#isDiscordNamespaceMember(owner, "Events")
        ) {
          const event = EVENTS_ENUM[member];
          return event !== undefined
            ? { values: new Set([event]), unknown: false }
            : { values: new Set(), unknown: true };
        }
        // Custom event constants: E.MemberAdd, enum members, imported
        // constant objects.
        const values = this.#propertyValues(expr.expression, member, ctx);
        if (values.values.length > 0) {
          const strings = new Set<string>();
          let unknown = values.unknown;
          for (const value of values.values) {
            if (value.getter !== undefined) {
              const visitKey = `getter-string:${this.#nodeKey(value.getter)}`;
              if (ctx.visited.has(visitKey)) {
                unknown = true;
                continue;
              }
              for (const returned of this.#functionReturnExpressions(value.getter)) {
                const part = this.#evaluateStringExpression(
                  returned,
                  this.#ctx(ctx, {
                    bindingUse: returned,
                    visited: new Set([...ctx.visited, visitKey]),
                  }),
                );
                for (const string of part.values) strings.add(string);
                unknown = unknown || part.unknown;
              }
              continue;
            }
            const part = this.#evaluateStringExpression(
              value.expr,
              this.#ctx(ctx, { env: value.env, bindingUse: value.expr }),
            );
            for (const string of part.values) strings.add(string);
            unknown = unknown || part.unknown;
          }
          return { values: strings, unknown };
        }
      }
      return { values: new Set(), unknown: true };
    }
    if (ts.isIdentifier(expr)) {
      return this.#identifierString(expr, ctx);
    }
    if (ts.isCallExpression(expr)) {
      const functions = this.#resolveFunctionDeclarations(expr.expression, ctx);
      if (functions.length > 0) {
        const values = new Set<string>();
        let unknown = false;
        for (const fn of functions) {
          if (fn.body === undefined) {
            unknown = true;
            continue;
          }
          const env = this.#bindParameters(fn, expr.arguments, ctx, expr);
          for (const returned of this.#functionReturnExpressions(fn)) {
            const part = this.#evaluateStringExpression(
              returned,
              this.#ctx(ctx, { env, bindingUse: returned, mutationUse: returned }),
            );
            for (const value of part.values) values.add(value);
            unknown = unknown || part.unknown;
          }
        }
        return { values, unknown: unknown || values.size === 0 };
      }
    }
    return { values: new Set(), unknown: true };
  }

  #identifierString(
    identifier: ts.Identifier,
    ctx: EvalCtx,
  ): { values: Set<string>; unknown: boolean } {
    const declaration = this.#resolveDeclaration(identifier);
    if (declaration === undefined) return { values: new Set(), unknown: true };
    const visitKey = `string-id:${this.#nodeKey(declaration)}:${this.#nodeKey(ctx.bindingUse)}`;
    if (ctx.visited.has(visitKey)) return { values: new Set(), unknown: true };
    const nextCtx = this.#ctx(ctx, {
      visited: new Set([...ctx.visited, visitKey]),
    });
    let result: { values: Set<string>; unknown: boolean } = {
      values: new Set(),
      unknown: true,
    };
    const envValue = ctx.env.get(this.#nodeKey(declaration));
    if (envValue?.expr !== undefined) {
      result = this.#evaluateStringExpression(
        envValue.expr,
        this.#ctx(nextCtx, { env: envValue.env, bindingUse: envValue.expr }),
      );
    } else if (ts.isParameter(declaration)) {
      const callsites = this.#parameterCallsiteArguments(declaration, nextCtx);
      if (callsites.length > 0) {
        const values = new Set<string>();
        let unknown = false;
        for (const callsite of callsites) {
          if (callsite.expr === undefined) {
            unknown = true;
            continue;
          }
          const part = this.#evaluateStringExpression(
            callsite.expr,
            this.#ctx(nextCtx, { env: callsite.env, bindingUse: callsite.expr }),
          );
          for (const value of part.values) values.add(value);
          unknown = unknown || part.unknown;
        }
        result = { values, unknown };
      } else if (declaration.initializer !== undefined) {
        result = this.#evaluateStringExpression(declaration.initializer, nextCtx);
      }
    } else if (ts.isBindingElement(declaration)) {
      const property = this.#bindingFieldName(declaration);
      const parent = declaration.parent.parent;
      if (property !== undefined && ts.isVariableDeclaration(parent) && parent.initializer !== undefined) {
        const initializer = this.#unwrap(parent.initializer);
        if (
          ts.isIdentifier(initializer) &&
          this.#discordImportName(initializer) === "Events"
        ) {
          const event = EVENTS_ENUM[property];
          result =
            event !== undefined
              ? { values: new Set([event]), unknown: false }
              : { values: new Set(), unknown: true };
        } else {
          const values = this.#propertyValues(parent.initializer, property, nextCtx);
          const strings = new Set<string>();
          let unknown = values.unknown || values.values.length === 0;
          for (const value of values.values) {
            const part = this.#evaluateStringExpression(
              value.expr,
              this.#ctx(nextCtx, { env: value.env, bindingUse: value.expr }),
            );
            for (const string of part.values) strings.add(string);
            unknown = unknown || part.unknown;
          }
          result = { values: strings, unknown };
        }
      } else if (property !== undefined && ts.isParameter(parent)) {
        const parentEnv = ctx.env.get(this.#nodeKey(parent));
        const owners: BindingValue[] =
          parentEnv !== undefined
            ? [parentEnv]
            : this.#parameterCallsiteArguments(parent, nextCtx);
        const strings = new Set<string>();
        let unknown = owners.length === 0;
        for (const owner of owners) {
          if (owner.expr === undefined) {
            unknown = true;
            continue;
          }
          const values = this.#propertyValues(
            owner.expr,
            property,
            this.#ctx(nextCtx, { env: owner.env, bindingUse: owner.expr }),
          );
          for (const value of values.values) {
            const part = this.#evaluateStringExpression(
              value.expr,
              this.#ctx(nextCtx, { env: value.env, bindingUse: value.expr }),
            );
            for (const string of part.values) strings.add(string);
            unknown = unknown || part.unknown;
          }
          unknown = unknown || values.unknown;
        }
        result = { values: strings, unknown };
      }
    } else if (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined
    ) {
      result = this.#evaluateStringExpression(
        declaration.initializer,
        this.#ctx(nextCtx, { bindingUse: declaration.initializer }),
      );
    } else if (ts.isImportSpecifier(declaration)) {
      const resolved = this.#resolveDeclaration(declaration.name);
      if (
        resolved !== undefined &&
        resolved !== declaration &&
        ts.isVariableDeclaration(resolved) &&
        resolved.initializer !== undefined
      ) {
        result = this.#evaluateStringExpression(
          resolved.initializer,
          this.#ctx(nextCtx, { bindingUse: resolved.initializer }),
        );
      }
    } else if (
      ts.isEnumMember(declaration) &&
      declaration.initializer !== undefined
    ) {
      result = this.#evaluateStringExpression(declaration.initializer, nextCtx);
    }
    if (
      ts.isVariableDeclaration(declaration) ||
      ts.isParameter(declaration)
    ) {
      const declarationFile = declaration.getSourceFile().fileName;
      const alternatives = new Set<string>();
      let alternativeUnknown = false;
      for (const assigned of this.#assignmentsTo(declaration)) {
        const flow = this.#flowKind(assigned.node, ctx.bindingUse, declarationFile);
        if (flow === "after" || flow === "dead") continue;
        if (assigned.node.operatorToken.kind !== ts.SyntaxKind.EqualsToken) {
          alternativeUnknown = true;
          continue;
        }
        const assignedValue = this.#evaluateStringExpression(
          assigned.right,
          this.#ctx(nextCtx, { bindingUse: assigned.right }),
        );
        if (flow === "straightline") {
          result = assignedValue;
        } else {
          for (const value of assignedValue.values) alternatives.add(value);
          alternativeUnknown = alternativeUnknown || assignedValue.unknown;
        }
      }
      if (alternatives.size > 0 || alternativeUnknown) {
        result = {
          values: new Set([...result.values, ...alternatives]),
          unknown: result.unknown || alternativeUnknown,
        };
      }
    }
    return result;
  }

  #resolveEventName(
    expression: ts.Expression,
    ctx: EvalCtx,
  ): string | undefined {
    const evaluated = this.#evaluateStringExpression(expression, ctx);
    if (evaluated.unknown || evaluated.values.size !== 1) return undefined;
    return [...evaluated.values][0];
  }

  // ------------------------------------------------------------------
  // Small helpers
  // ------------------------------------------------------------------

  #memberName(
    expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  ): string | undefined {
    if (ts.isPropertyAccessExpression(expression)) {
      return expression.name.text;
    }
    const argument = this.#unwrap(expression.argumentExpression);
    return ts.isStringLiteral(argument) ||
      ts.isNoSubstitutionTemplateLiteral(argument)
      ? argument.text
      : undefined;
  }

  #propertyNameText(name: ts.Node): string | undefined {
    if (
      ts.isIdentifier(name) ||
      ts.isPrivateIdentifier(name) ||
      ts.isStringLiteral(name) ||
      ts.isNumericLiteral(name) ||
      ts.isNoSubstitutionTemplateLiteral(name)
    ) {
      return name.text;
    }
    if (ts.isComputedPropertyName(name)) {
      const inner = this.#unwrap(name.expression);
      if (ts.isStringLiteral(inner)) return inner.text;
    }
    return undefined;
  }

  #unwrap(expression: ts.Expression): ts.Expression {
    let current = expression;
    for (;;) {
      if (
        ts.isParenthesizedExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isTypeAssertionExpression(current) ||
        ts.isNonNullExpression(current)
      ) {
        current = current.expression;
        continue;
      }
      return current;
    }
  }

  #nodeKey(node: ts.Node): string {
    // `pos` is the fullStart (including trivia) and collides between a
    // node and its first child, which would poison caches keyed by it.
    let start = node.pos;
    try {
      start = node.getStart();
    } catch {
      // Synthetic node without a source position.
    }
    return `${node.getSourceFile().fileName}:${node.kind}:${start}:${node.end}`;
  }

  #location(node: ts.Node): SourceLocation {
    const sourceFile = node.getSourceFile();
    const start = sourceFile.getLineAndCharacterOfPosition(node.getStart());
    const end = sourceFile.getLineAndCharacterOfPosition(node.getEnd());
    return {
      path: toRelativePosixPath(this.#project.rootDir, sourceFile.fileName),
      startLine: start.line + 1,
      startColumn: start.character + 1,
      endLine: end.line + 1,
      endColumn: end.character + 1,
    };
  }
}

interface MessageScope {
  message: Set<string>;
  reaction: Set<string>;
  collection: Set<string>;
  guarded: Set<string>;
  bound: Set<string>;
}

interface MutationEvent {
  node: ts.Node;
  method: string;
  property?: string | undefined;
  args: ts.Expression[];
  viaProperty?: boolean;
}

interface OptionsState {
  intents: IntentValue | null;
  pendingUnknown: boolean;
}

interface PropertyValue {
  expr: ts.Expression;
  env: Env;
  getter?: ts.GetAccessorDeclaration;
  method?: ts.MethodDeclaration;
  unknown?: boolean;
}

const MUTATION_METHODS = new Set([
  "push",
  "unshift",
  "add",
  "remove",
  "pop",
  "shift",
  "splice",
  "sort",
  "reverse",
  "fill",
  "copyWithin",
]);
