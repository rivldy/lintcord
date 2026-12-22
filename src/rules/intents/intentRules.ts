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
 * Gateway intent rules (PLANS.md Week 2).
 *
 * The analyzer only reports a missing intent when all three facts were
 * resolved statically: the registration belongs to a specific
 * `new Client(...)` construction, the event name is known, and that
 * client's `intents` option is statically visible. Anything dynamic or
 * unresolved becomes at most an informational INTENT000 note — never a
 * definite error (AGENTS.md section 5).
 */

const LISTENER_METHODS = new Set([
  "on",
  "once",
  "addListener",
  "prependListener",
  "prependOnceListener",
]);

interface ClientConfig {
  construction: ts.NewExpression;
  /** Canonical intent names that are definitely configured. */
  knownIntents: Set<string>;
  /** True when part of the intents configuration could not be resolved. */
  intentsUnknown: boolean;
  /** Requirements that the known intents do not satisfy. */
  unresolvedNeeds: number;
}

interface Registration {
  client: ClientConfig;
  event: string;
  call: ts.CallExpression;
  handler: ts.Expression | undefined;
}

export function runIntentRules(project: LoadedProject): Diagnostic[] {
  const analyzer = new IntentAnalyzer(project);
  return analyzer.run();
}

class IntentAnalyzer {
  readonly #project: LoadedProject;
  readonly #checker: ts.TypeChecker;
  readonly #clients = new Map<ts.NewExpression, ClientConfig>();
  readonly #diagnostics: Diagnostic[] = [];

  constructor(project: LoadedProject) {
    this.#project = project;
    this.#checker = project.checker;
  }

  run(): Diagnostic[] {
    const registrations: Registration[] = [];
    for (const sourceFile of this.#project.sourceFiles) {
      this.#collectRegistrations(sourceFile, registrations);
    }
    for (const registration of registrations) {
      this.#checkRegistration(registration);
    }
    for (const client of this.#clients.values()) {
      if (client.intentsUnknown && client.unresolvedNeeds > 0) {
        this.#diagnostics.push({
          ruleId: "INTENT000",
          category: "configuration",
          severity: "info",
          confidence: "low",
          message:
            "Could not statically verify the Gateway intents of this Client",
          location: this.#location(client.construction),
          evidence:
            "Part of this Client's intents configuration is dynamic or could not be resolved, so lintcord cannot tell whether the registered events have the intents they need.",
          remediation:
            "Declare the intents as a statically visible array of GatewayIntentBits values (or a constant lintcord can follow) to enable missing-intent checks for this Client.",
        });
      }
    }
    return this.#diagnostics;
  }

  // ------------------------------------------------------------------
  // Registration collection
  // ------------------------------------------------------------------

  #collectRegistrations(
    node: ts.Node,
    registrations: Registration[],
  ): void {
    if (ts.isCallExpression(node)) {
      const registration = this.#asRegistration(node);
      if (registration !== undefined) {
        registrations.push(registration);
      }
    }
    node.forEachChild((child) =>
      this.#collectRegistrations(child, registrations),
    );
  }

  #asRegistration(call: ts.CallExpression): Registration | undefined {
    const callee = call.expression;
    if (
      !ts.isPropertyAccessExpression(callee) ||
      !LISTENER_METHODS.has(callee.name.text)
    ) {
      return undefined;
    }
    const eventArgument = call.arguments[0];
    if (eventArgument === undefined) {
      return undefined;
    }
    const event = this.#resolveEventName(eventArgument, new Set());
    if (event === undefined) {
      return undefined;
    }
    const construction = this.#resolveClientConstruction(
      callee.expression,
      new Set(),
    );
    if (construction === undefined) {
      return undefined;
    }
    return {
      client: this.#clientConfig(construction),
      event,
      call,
      handler: call.arguments[1],
    };
  }

  #clientConfig(construction: ts.NewExpression): ClientConfig {
    const existing = this.#clients.get(construction);
    if (existing !== undefined) {
      return existing;
    }
    const resolved = this.#extractIntents(construction);
    const config: ClientConfig = {
      construction,
      knownIntents: resolved.known,
      intentsUnknown: resolved.unknown,
      unresolvedNeeds: 0,
    };
    this.#clients.set(construction, config);
    return config;
  }

  // ------------------------------------------------------------------
  // Rule checks
  // ------------------------------------------------------------------

  #checkRegistration(registration: Registration): void {
    const { client, event, call } = registration;
    const requirement = requirementForEvent(event);
    if (requirement !== undefined) {
      const satisfied = requirement.requiredAnyOf.some((name) =>
        client.knownIntents.has(name),
      );
      if (!satisfied) {
        if (client.intentsUnknown) {
          client.unresolvedNeeds += 1;
        } else {
          this.#diagnostics.push(
            this.#missingIntentDiagnostic(registration, requirement),
          );
        }
      }
    }
    this.#checkMessageContent(registration);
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
        "This is a privileged intent: also enable it in the Discord Developer Portal. lintcord cannot verify that setting from source code.",
      );
    }
    if (requirement.caveat !== undefined) {
      limitations.push(requirement.caveat);
    }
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

  #checkMessageContent(registration: Registration): void {
    const { client, event, handler } = registration;
    const messageParameterIndexes: Record<string, readonly number[]> = {
      messageCreate: [0],
      messageUpdate: [0, 1],
      messageDelete: [0],
    };
    const indexes = messageParameterIndexes[event];
    if (indexes === undefined || handler === undefined) {
      return;
    }
    if (client.knownIntents.has("MessageContent")) {
      return;
    }
    const hasGuildMessages = client.knownIntents.has("GuildMessages");
    const hasDirectMessages = client.knownIntents.has("DirectMessages");
    if (!hasGuildMessages && !hasDirectMessages) {
      // The event itself will not be delivered; INTENT002 already
      // reports that. A second finding here would be noise.
      return;
    }
    if (!hasGuildMessages && hasDirectMessages && !client.intentsUnknown) {
      // DM-only client: message content in DMs with the app is one of
      // Discord's documented exceptions to the MessageContent intent.
      return;
    }
    const accesses = this.#findMessageContentAccesses(handler, indexes);
    if (accesses.length === 0) {
      return;
    }
    if (client.intentsUnknown) {
      client.unresolvedNeeds += 1;
      return;
    }
    const first = (accesses[0] as { node: ts.Node }).node;
    const fields = [...new Set(accesses.map((access) => access.field))];
    this.#diagnostics.push({
      ruleId: "INTENT003",
      category: "intent",
      severity: "warning",
      confidence: "medium",
      message: "Message content fields read without the MessageContent intent",
      location: this.#location(first),
      trigger: event,
      evidence:
        `This ${event} handler reads ${fields.map((field) => `message.${field}`).join(", ")}, ` +
        `which Discord only populates for apps with the privileged MessageContent intent. ` +
        `Reference: ${MESSAGE_CONTENT_DOCS_URL}`,
      remediation:
        "Include GatewayIntentBits.MessageContent in this Client's intents option, and enable the privileged intent in the Discord Developer Portal.",
      limitation:
        "Content is still delivered without the intent for messages the app sent, DMs with the app, and messages that mention the app. If this handler only relies on one of those exceptions, this warning does not apply. lintcord cannot verify the Developer Portal setting from source code.",
    });
  }

  #findMessageContentAccesses(
    handler: ts.Expression,
    parameterIndexes: readonly number[],
  ): { node: ts.Node; field: string }[] {
    const fn = this.#resolveHandlerFunction(handler, new Set());
    if (fn === undefined || fn.body === undefined) {
      return [];
    }
    const messageNames = new Set<string>();
    for (const index of parameterIndexes) {
      const parameter = fn.parameters[index];
      if (parameter !== undefined && ts.isIdentifier(parameter.name)) {
        messageNames.add(parameter.name.text);
      }
    }
    if (messageNames.size === 0) {
      return [];
    }
    const accesses: { node: ts.Node; field: string }[] = [];
    const visit = (node: ts.Node, names: ReadonlySet<string>): void => {
      // A nested function that rebinds a message name shadows it.
      if (
        node !== fn &&
        (ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node) ||
          ts.isFunctionDeclaration(node))
      ) {
        const shadowed = new Set(names);
        for (const parameter of node.parameters) {
          if (ts.isIdentifier(parameter.name)) {
            shadowed.delete(parameter.name.text);
          }
        }
        if (node.body !== undefined) {
          visit(node.body, shadowed);
        }
        return;
      }
      // const alias = message;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer !== undefined &&
        ts.isIdentifier(this.#unwrap(node.initializer)) &&
        names.has((this.#unwrap(node.initializer) as ts.Identifier).text)
      ) {
        const extended = new Set(names);
        extended.add(node.name.text);
        node.forEachChild((child) => visit(child, extended));
        return;
      }
      // const { content } = message;
      if (
        ts.isVariableDeclaration(node) &&
        ts.isObjectBindingPattern(node.name) &&
        node.initializer !== undefined &&
        ts.isIdentifier(this.#unwrap(node.initializer)) &&
        names.has((this.#unwrap(node.initializer) as ts.Identifier).text)
      ) {
        for (const element of node.name.elements) {
          const field = (element.propertyName ?? element.name).getText();
          if (MESSAGE_CONTENT_FIELDS.includes(field)) {
            accesses.push({ node: element, field });
          }
        }
        return;
      }
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(this.#unwrap(node.expression)) &&
        names.has((this.#unwrap(node.expression) as ts.Identifier).text) &&
        MESSAGE_CONTENT_FIELDS.includes(node.name.text)
      ) {
        accesses.push({ node, field: node.name.text });
      }
      if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(this.#unwrap(node.expression)) &&
        names.has((this.#unwrap(node.expression) as ts.Identifier).text) &&
        ts.isStringLiteral(node.argumentExpression) &&
        MESSAGE_CONTENT_FIELDS.includes(node.argumentExpression.text)
      ) {
        accesses.push({ node, field: node.argumentExpression.text });
      }
      node.forEachChild((child) => visit(child, names));
    };
    visit(fn.body, messageNames);
    return accesses;
  }

  #resolveHandlerFunction(
    handler: ts.Expression,
    visited: Set<string>,
  ): ts.ArrowFunction | ts.FunctionExpression | ts.FunctionDeclaration | undefined {
    const unwrapped = this.#unwrap(handler);
    if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
      return unwrapped;
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (declaration === undefined) {
        return undefined;
      }
      const key = this.#nodeKey(declaration);
      if (visited.has(key)) {
        return undefined;
      }
      visited.add(key);
      if (ts.isFunctionDeclaration(declaration)) {
        return declaration;
      }
      if (
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        return this.#resolveHandlerFunction(declaration.initializer, visited);
      }
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // Client construction and intents extraction
  // ------------------------------------------------------------------

  #resolveClientConstruction(
    expression: ts.Expression,
    visited: Set<string>,
  ): ts.NewExpression | undefined {
    const unwrapped = this.#unwrap(expression);
    if (ts.isNewExpression(unwrapped)) {
      return this.#isClientConstruction(unwrapped) ? unwrapped : undefined;
    }
    // Chained registration: client.on(...).once(...)
    if (
      ts.isCallExpression(unwrapped) &&
      ts.isPropertyAccessExpression(unwrapped.expression) &&
      LISTENER_METHODS.has(unwrapped.expression.name.text)
    ) {
      return this.#resolveClientConstruction(
        unwrapped.expression.expression,
        visited,
      );
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        const key = this.#nodeKey(declaration);
        if (!visited.has(key)) {
          visited.add(key);
          return this.#resolveClientConstruction(
            declaration.initializer,
            visited,
          );
        }
      }
      return undefined;
    }
    if (ts.isPropertyAccessExpression(unwrapped)) {
      // this.client / bot.client held in a class property.
      const propertyName = unwrapped.name.text;
      const owner = this.#unwrap(unwrapped.expression);
      if (owner.kind === ts.SyntaxKind.ThisKeyword) {
        const classNode = this.#enclosingClass(unwrapped);
        if (classNode !== undefined) {
          for (const member of classNode.members) {
            if (
              ts.isPropertyDeclaration(member) &&
              member.name.getText() === propertyName &&
              member.initializer !== undefined
            ) {
              return this.#resolveClientConstruction(
                member.initializer,
                visited,
              );
            }
          }
          const assigned = this.#findAssignmentIn(
            classNode,
            `this.${propertyName}`,
          );
          if (assigned !== undefined) {
            return this.#resolveClientConstruction(assigned, visited);
          }
        }
      }
      return undefined;
    }
    return undefined;
  }

  #isClientConstruction(node: ts.NewExpression): boolean {
    const callee = this.#unwrap(node.expression);
    if (ts.isIdentifier(callee)) {
      if (this.#discordImportName(callee) === "Client") {
        return true;
      }
      // Subclass of the discord.js Client.
      const declaration = this.#resolveDeclaration(callee);
      if (declaration !== undefined && ts.isClassDeclaration(declaration)) {
        for (const clause of declaration.heritageClauses ?? []) {
          if (clause.token !== ts.SyntaxKind.ExtendsKeyword) {
            continue;
          }
          for (const type of clause.types) {
            const base = this.#unwrap(type.expression);
            if (
              ts.isIdentifier(base) &&
              this.#discordImportName(base) === "Client"
            ) {
              return true;
            }
            if (
              ts.isPropertyAccessExpression(base) &&
              base.name.text === "Client" &&
              ts.isIdentifier(base.expression) &&
              this.#discordImportName(base.expression) === "namespace"
            ) {
              return true;
            }
          }
        }
      }
      return false;
    }
    if (
      ts.isPropertyAccessExpression(callee) &&
      callee.name.text === "Client" &&
      ts.isIdentifier(callee.expression)
    ) {
      return this.#discordImportName(callee.expression) === "namespace";
    }
    return false;
  }

  #extractIntents(construction: ts.NewExpression): {
    known: Set<string>;
    unknown: boolean;
  } {
    const optionsArgument = construction.arguments?.[0];
    if (optionsArgument === undefined) {
      // discord.js requires the intents option; no options object means
      // no intents are configured.
      return { known: new Set(), unknown: false };
    }
    const options = this.#resolveObjectLiteral(optionsArgument, new Set());
    if (options === undefined) {
      return { known: new Set(), unknown: true };
    }
    let result: { known: Set<string>; unknown: boolean } = {
      known: new Set(),
      unknown: false,
    };
    let sawIntents = false;
    for (const property of options.properties) {
      if (ts.isSpreadAssignment(property)) {
        const spread = this.#resolveObjectLiteral(
          property.expression,
          new Set(),
        );
        if (spread === undefined) {
          if (!sawIntents) {
            result = { known: result.known, unknown: true };
          }
          continue;
        }
        for (const spreadProperty of spread.properties) {
          const value = this.#intentsPropertyValue(spreadProperty);
          if (value !== undefined) {
            result = this.#resolveIntentsExpression(value, new Set());
            sawIntents = true;
          }
        }
        continue;
      }
      const value = this.#intentsPropertyValue(property);
      if (value !== undefined) {
        result = this.#resolveIntentsExpression(value, new Set());
        sawIntents = true;
      }
    }
    return result;
  }

  #intentsPropertyValue(
    property: ts.ObjectLiteralElementLike,
  ): ts.Expression | undefined {
    if (
      ts.isPropertyAssignment(property) &&
      property.name.getText() === "intents"
    ) {
      return property.initializer;
    }
    if (
      ts.isShorthandPropertyAssignment(property) &&
      property.name.text === "intents"
    ) {
      return property.name;
    }
    return undefined;
  }

  #resolveIntentsExpression(
    expression: ts.Expression,
    visited: Set<string>,
  ): { known: Set<string>; unknown: boolean } {
    const unwrapped = this.#unwrap(expression);
    const known = new Set<string>();
    let unknown = false;
    const merge = (part: { known: Set<string>; unknown: boolean }): void => {
      for (const name of part.known) {
        known.add(name);
      }
      unknown = unknown || part.unknown;
    };

    if (ts.isArrayLiteralExpression(unwrapped)) {
      for (const element of unwrapped.elements) {
        if (ts.isSpreadElement(element)) {
          merge(this.#resolveIntentsExpression(element.expression, visited));
        } else {
          merge(this.#resolveIntentsExpression(element, visited));
        }
      }
      return { known, unknown };
    }
    if (ts.isStringLiteral(unwrapped)) {
      const intent = intentByName(unwrapped.text);
      if (intent !== undefined) {
        known.add(intent.name);
      } else {
        unknown = true;
      }
      return { known, unknown };
    }
    const numeric = this.#evaluateNumber(unwrapped, new Set(visited));
    if (numeric !== undefined) {
      for (let bit = 0; bit < 31; bit += 1) {
        if ((numeric & (1 << bit)) !== 0) {
          const intent = intentByBit(bit);
          if (intent !== undefined) {
            known.add(intent.name);
          }
        }
      }
      return { known, unknown };
    }
    if (ts.isBinaryExpression(unwrapped)) {
      if (unwrapped.operatorToken.kind === ts.SyntaxKind.BarToken) {
        merge(this.#resolveIntentsExpression(unwrapped.left, visited));
        merge(this.#resolveIntentsExpression(unwrapped.right, visited));
        return { known, unknown };
      }
      return { known, unknown: true };
    }
    const flagName = this.#intentFlagName(unwrapped);
    if (flagName !== undefined) {
      const intent = intentByName(flagName);
      if (intent !== undefined) {
        known.add(intent.name);
      } else {
        unknown = true;
      }
      return { known, unknown };
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        const key = this.#nodeKey(declaration);
        if (!visited.has(key)) {
          visited.add(key);
          return this.#resolveIntentsExpression(
            declaration.initializer,
            visited,
          );
        }
      }
      return { known, unknown: true };
    }
    if (ts.isPropertyAccessExpression(unwrapped)) {
      // config.intents where config is a resolvable constant object.
      const owner = this.#resolveObjectLiteral(unwrapped.expression, visited);
      if (owner !== undefined) {
        for (const property of owner.properties) {
          if (
            ts.isPropertyAssignment(property) &&
            property.name.getText() === unwrapped.name.text
          ) {
            return this.#resolveIntentsExpression(
              property.initializer,
              visited,
            );
          }
        }
      }
      return { known, unknown: true };
    }
    if (ts.isNewExpression(unwrapped) || ts.isCallExpression(unwrapped)) {
      // new IntentsBitField([...]) or new IntentsBitField().add(...)
      const callee = this.#unwrap(unwrapped.expression);
      if (
        ts.isIdentifier(callee) &&
        this.#discordImportName(callee) === "IntentsBitField"
      ) {
        for (const argument of unwrapped.arguments ?? []) {
          merge(this.#resolveIntentsExpression(argument, visited));
        }
        return { known, unknown };
      }
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === "add"
      ) {
        merge(this.#resolveIntentsExpression(callee.expression, visited));
        for (const argument of (unwrapped as ts.CallExpression).arguments) {
          merge(this.#resolveIntentsExpression(argument, visited));
        }
        return { known, unknown };
      }
      return { known, unknown: true };
    }
    return { known, unknown: true };
  }

  /**
   * Recognize `GatewayIntentBits.X`, `Discord.GatewayIntentBits.X`, and
   * `IntentsBitField.Flags.X` (including import aliases) and return X.
   */
  #intentFlagName(expression: ts.Expression): string | undefined {
    if (!ts.isPropertyAccessExpression(expression)) {
      return undefined;
    }
    const owner = this.#unwrap(expression.expression);
    if (
      ts.isIdentifier(owner) &&
      this.#discordImportName(owner) === "GatewayIntentBits"
    ) {
      return expression.name.text;
    }
    if (
      ts.isPropertyAccessExpression(owner) &&
      owner.name.text === "GatewayIntentBits" &&
      ts.isIdentifier(owner.expression) &&
      this.#discordImportName(owner.expression) === "namespace"
    ) {
      return expression.name.text;
    }
    if (
      ts.isPropertyAccessExpression(owner) &&
      owner.name.text === "Flags" &&
      ts.isIdentifier(owner.expression) &&
      this.#discordImportName(owner.expression) === "IntentsBitField"
    ) {
      return expression.name.text;
    }
    return undefined;
  }

  #evaluateNumber(
    expression: ts.Expression,
    visited: Set<string>,
  ): number | undefined {
    const unwrapped = this.#unwrap(expression);
    if (ts.isNumericLiteral(unwrapped)) {
      const value = Number(unwrapped.text.replace(/_/g, ""));
      return Number.isFinite(value) ? value : undefined;
    }
    if (
      ts.isPrefixUnaryExpression(unwrapped) &&
      unwrapped.operator === ts.SyntaxKind.MinusToken
    ) {
      const operand = this.#evaluateNumber(unwrapped.operand, visited);
      return operand === undefined ? undefined : -operand;
    }
    if (ts.isBinaryExpression(unwrapped)) {
      const left = this.#evaluateNumber(unwrapped.left, visited);
      const right = this.#evaluateNumber(unwrapped.right, visited);
      if (left === undefined || right === undefined) {
        return undefined;
      }
      switch (unwrapped.operatorToken.kind) {
        case ts.SyntaxKind.BarToken:
          return left | right;
        case ts.SyntaxKind.AmpersandToken:
          return left & right;
        case ts.SyntaxKind.LessThanLessThanToken:
          return left << right;
        case ts.SyntaxKind.PlusToken:
          return left + right;
        default:
          return undefined;
      }
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        const key = this.#nodeKey(declaration);
        if (!visited.has(key)) {
          visited.add(key);
          return this.#evaluateNumber(declaration.initializer, visited);
        }
      }
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // Event names
  // ------------------------------------------------------------------

  #resolveEventName(
    expression: ts.Expression,
    visited: Set<string>,
  ): string | undefined {
    const unwrapped = this.#unwrap(expression);
    if (
      ts.isStringLiteral(unwrapped) ||
      ts.isNoSubstitutionTemplateLiteral(unwrapped)
    ) {
      return unwrapped.text;
    }
    if (ts.isPropertyAccessExpression(unwrapped)) {
      const owner = this.#unwrap(unwrapped.expression);
      if (
        ts.isIdentifier(owner) &&
        this.#discordImportName(owner) === "Events"
      ) {
        return EVENTS_ENUM[unwrapped.name.text];
      }
      if (
        ts.isPropertyAccessExpression(owner) &&
        owner.name.text === "Events" &&
        ts.isIdentifier(owner.expression) &&
        this.#discordImportName(owner.expression) === "namespace"
      ) {
        return EVENTS_ENUM[unwrapped.name.text];
      }
      return undefined;
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        const key = this.#nodeKey(declaration);
        if (!visited.has(key)) {
          visited.add(key);
          return this.#resolveEventName(declaration.initializer, visited);
        }
      }
    }
    return undefined;
  }

  // ------------------------------------------------------------------
  // Symbol and import resolution
  // ------------------------------------------------------------------

  /**
   * If `identifier` is bound to a discord.js import, return the imported
   * name (`Client`, `Events`, ...), or `"namespace"` for
   * `import * as Discord`, a default import, or `require("discord.js")`.
   * Import aliases and CommonJS destructuring are followed through the
   * type checker's symbol table, so a local class that merely happens to
   * be named `Client` is never mistaken for the discord.js one.
   */
  #discordImportName(identifier: ts.Identifier): string | undefined {
    const symbol = this.#checker.getSymbolAtLocation(identifier);
    const declaration = symbol?.declarations?.[0];
    if (declaration === undefined) {
      return undefined;
    }
    if (ts.isImportSpecifier(declaration)) {
      const importDeclaration = declaration.parent.parent.parent;
      if (
        ts.isImportDeclaration(importDeclaration) &&
        ts.isStringLiteral(importDeclaration.moduleSpecifier) &&
        importDeclaration.moduleSpecifier.text === "discord.js"
      ) {
        return (declaration.propertyName ?? declaration.name).text;
      }
      return undefined;
    }
    if (ts.isNamespaceImport(declaration)) {
      const importDeclaration = declaration.parent.parent;
      if (
        ts.isImportDeclaration(importDeclaration) &&
        ts.isStringLiteral(importDeclaration.moduleSpecifier) &&
        importDeclaration.moduleSpecifier.text === "discord.js"
      ) {
        return "namespace";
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
        ts.isStringLiteral(importDeclaration.moduleSpecifier) &&
        importDeclaration.moduleSpecifier.text === "discord.js"
      ) {
        return "namespace";
      }
      return undefined;
    }
    // const { Client } = require("discord.js");
    if (ts.isBindingElement(declaration)) {
      const variable = declaration.parent.parent;
      if (
        ts.isVariableDeclaration(variable) &&
        variable.initializer !== undefined &&
        this.#isDiscordRequire(variable.initializer)
      ) {
        return (declaration.propertyName ?? declaration.name).getText();
      }
      return undefined;
    }
    // const Discord = require("discord.js");
    if (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined &&
      this.#isDiscordRequire(declaration.initializer)
    ) {
      return "namespace";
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

  #resolveDeclaration(
    identifier: ts.Identifier,
  ): ts.Declaration | undefined {
    const symbol = this.#checker.getSymbolAtLocation(identifier);
    if (symbol === undefined) {
      return undefined;
    }
    if ((symbol.flags & ts.SymbolFlags.Alias) !== 0) {
      try {
        const aliased = this.#checker.getAliasedSymbol(symbol);
        return aliased.declarations?.[0];
      } catch {
        return symbol.declarations?.[0];
      }
    }
    const declaration = symbol.declarations?.[0];
    if (
      declaration !== undefined &&
      ts.isShorthandPropertyAssignment(declaration)
    ) {
      // { intents } — the identifier's own symbol is the shorthand
      // assignment; the value symbol is the imported/local binding.
      const valueSymbol =
        this.#checker.getShorthandAssignmentValueSymbol(declaration);
      if (valueSymbol !== undefined) {
        if ((valueSymbol.flags & ts.SymbolFlags.Alias) !== 0) {
          try {
            return this.#checker.getAliasedSymbol(valueSymbol)
              .declarations?.[0];
          } catch {
            return valueSymbol.declarations?.[0];
          }
        }
        return valueSymbol.declarations?.[0];
      }
    }
    return declaration;
  }

  #resolveObjectLiteral(
    expression: ts.Expression,
    visited: Set<string>,
  ): ts.ObjectLiteralExpression | undefined {
    const unwrapped = this.#unwrap(expression);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      return unwrapped;
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        const key = this.#nodeKey(declaration);
        if (!visited.has(key)) {
          visited.add(key);
          return this.#resolveObjectLiteral(declaration.initializer, visited);
        }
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

  #findAssignmentIn(
    root: ts.Node,
    targetText: string,
  ): ts.Expression | undefined {
    let found: ts.Expression | undefined;
    const visit = (node: ts.Node): void => {
      if (found !== undefined) {
        return;
      }
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.left.getText() === targetText
      ) {
        found = node.right;
        return;
      }
      node.forEachChild(visit);
    };
    visit(root);
    return found;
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
    return `${node.getSourceFile().fileName}:${node.pos}`;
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
