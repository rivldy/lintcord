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

interface ResolvedClient {
  construction: ts.NewExpression;
  /** Other constructions the same binding may hold (reassignments). */
  alternates: ts.NewExpression[];
  /** True when which construction is live cannot be told statically. */
  ambiguous: boolean;
}

export function runIntentRules(project: LoadedProject): Diagnostic[] {
  const analyzer = new IntentAnalyzer(project);
  return analyzer.run();
}

class IntentAnalyzer {
  readonly #project: LoadedProject;
  readonly #checker: ts.TypeChecker;
  readonly #clients = new Map<ts.NewExpression, ClientConfig>();
  readonly #mutationScan = new Set<string>();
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
      (!ts.isPropertyAccessExpression(callee) &&
        !ts.isElementAccessExpression(callee)) ||
      !LISTENER_METHODS.has(this.#memberName(callee) ?? "")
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
    const resolved = this.#resolveClientConstruction(
      callee.expression,
      new Set(),
    );
    if (resolved === undefined) {
      return undefined;
    }
    return {
      client: this.#clientConfig(resolved),
      event,
      call,
      handler: call.arguments[1],
    };
  }

  #clientConfig(resolved: ResolvedClient): ClientConfig {
    const existing = this.#clients.get(resolved.construction);
    if (existing !== undefined) {
      if (resolved.ambiguous) {
        existing.intentsUnknown = true;
      }
      for (const alternate of resolved.alternates) {
        const part = this.#extractIntents(alternate);
        if (resolved.ambiguous) {
          existing.knownIntents = new Set(
            [...existing.knownIntents].filter((name) => part.known.has(name)),
          );
        } else {
          for (const name of part.known) {
            existing.knownIntents.add(name);
          }
        }
      }
      return existing;
    }
    const extracted = this.#extractIntents(resolved.construction);
    let known = new Set(extracted.known);
    let unknown = extracted.unknown || resolved.ambiguous;
    for (const alternate of resolved.alternates) {
      const part = this.#extractIntents(alternate);
      if (resolved.ambiguous) {
        // Only intents present in every possible construction are
        // definitely configured.
        known = new Set([...known].filter((name) => part.known.has(name)));
      } else {
        for (const name of part.known) {
          known.add(name);
        }
      }
      unknown = unknown || part.unknown;
    }
    // client.options.intents.add(...) / .push(...) / .remove(...)
    // mutations after construction.
    for (const construction of [
      resolved.construction,
      ...resolved.alternates,
    ]) {
      const mutation = this.#clientOptionsMutations(construction);
      for (const name of mutation.added) {
        known.add(name);
      }
      for (const name of mutation.removed) {
        known.delete(name);
      }
      unknown = unknown || mutation.unknown;
    }
    const config: ClientConfig = {
      construction: resolved.construction,
      knownIntents: known,
      intentsUnknown: unknown,
      unresolvedNeeds: 0,
    };
    this.#clients.set(resolved.construction, config);
    return config;
  }

  /**
   * Follow `client.options.intents.add/push/remove(...)` calls where
   * `client` is a binding initialized with this construction (or an
   * alias of one). Dynamic arguments make the result unknown.
   */
  #clientOptionsMutations(construction: ts.NewExpression): {
    added: Set<string>;
    removed: Set<string>;
    unknown: boolean;
  } {
    const added = new Set<string>();
    const removed = new Set<string>();
    let unknown = false;
    for (const sourceFile of this.#project.sourceFiles) {
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node)) {
          const callee = this.#unwrap(node.expression);
          if (
            (ts.isPropertyAccessExpression(callee) ||
              ts.isElementAccessExpression(callee)) &&
            ["add", "push", "remove"].includes(
              this.#memberName(callee) ?? "",
            )
          ) {
            const receiver = this.#unwrap(callee.expression);
            if (
              (ts.isPropertyAccessExpression(receiver) ||
                ts.isElementAccessExpression(receiver)) &&
              this.#memberName(receiver) === "intents"
            ) {
              const options = this.#unwrap(receiver.expression);
              if (
                (ts.isPropertyAccessExpression(options) ||
                  ts.isElementAccessExpression(options)) &&
                this.#memberName(options) === "options"
              ) {
                const owner = this.#resolveClientConstruction(
                  options.expression,
                  new Set(),
                );
                if (
                  owner !== undefined &&
                  (owner.construction === construction ||
                    owner.alternates.includes(construction))
                ) {
                  const method = this.#memberName(callee) as string;
                  for (const argument of node.arguments) {
                    const part = this.#resolveIntentsExpression(
                      argument,
                      new Set(),
                    );
                    for (const name of part.known) {
                      (method === "remove" ? removed : added).add(name);
                    }
                    unknown = unknown || part.unknown;
                  }
                  if (node.arguments.length === 0) {
                    unknown = true;
                  }
                }
              }
            }
          }
        }
        node.forEachChild(visit);
      };
      visit(sourceFile);
    }
    return { added, removed, unknown };
  }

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
        "Privileged intent: also enable it in the Discord Developer Portal (not verifiable from source).",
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
        "Exceptions: the app's own messages, DMs with the app, and messages mentioning the app still carry content. The Developer Portal setting is not verifiable from source.",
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
    const accesses: { node: ts.Node; field: string }[] = [];
    const messageNames = new Set<string>();
    for (const index of parameterIndexes) {
      const parameter = fn.parameters[index];
      if (parameter === undefined) {
        continue;
      }
      if (ts.isIdentifier(parameter.name)) {
        messageNames.add(parameter.name.text);
      } else if (ts.isObjectBindingPattern(parameter.name)) {
        // ({ content, embeds: e }) => ... destructures gated fields.
        for (const element of parameter.name.elements) {
          const field = this.#bindingFieldName(element);
          if (field !== undefined && MESSAGE_CONTENT_FIELDS.includes(field)) {
            accesses.push({ node: element, field });
          }
        }
      }
    }
    if (messageNames.size > 0) {
      this.#scanMessageBody(fn.body, messageNames, accesses);
    }
    return accesses;
  }

  #bindingFieldName(element: ts.BindingElement): string | undefined {
    const name = element.propertyName ?? element.name;
    if (
      ts.isIdentifier(name) ||
      ts.isStringLiteral(name) ||
      ts.isNumericLiteral(name)
    ) {
      return name.text;
    }
    return undefined;
  }

  /** Names bound by a binding name (identifier or pattern). */
  #boundNames(name: ts.BindingName, into: Set<string>): void {
    if (ts.isIdentifier(name)) {
      into.add(name.text);
      return;
    }
    for (const element of name.elements) {
      if (ts.isBindingElement(element)) {
        this.#boundNames(element.name, into);
      }
    }
  }

  /**
   * Scope-aware scan for gated-field reads on message bindings.
   * Aliases extend the tracked set for the rest of the block; any other
   * binding with the same name (local, for-of, catch, nested parameter)
   * shadows it. Plain writes (`message.content = ...`) are not reads.
   */
  #scanMessageBody(
    node: ts.Node,
    names: ReadonlySet<string>,
    accesses: { node: ts.Node; field: string }[],
  ): void {
    if (ts.isBlock(node) || ts.isSourceFile(node)) {
      const scoped = new Set(names);
      for (const statement of node.statements) {
        this.#scanMessageBody(statement, scoped, accesses);
        this.#applyMessageBinding(statement, scoped, accesses);
      }
      return;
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
      const shadowed = new Set(names);
      for (const parameter of node.parameters) {
        const bound = new Set<string>();
        this.#boundNames(parameter.name, bound);
        for (const name of bound) {
          shadowed.delete(name);
        }
        if (parameter.initializer !== undefined) {
          this.#scanMessageBody(parameter.initializer, names, accesses);
        }
      }
      if (node.body !== undefined) {
        this.#scanMessageBody(node.body, shadowed, accesses);
      }
      return;
    }
    if (ts.isClassDeclaration(node) || ts.isClassExpression(node)) {
      const shadowed = new Set(names);
      if (node.name !== undefined) {
        shadowed.delete(node.name.text);
      }
      for (const member of node.members) {
        this.#scanMessageBody(member, shadowed, accesses);
      }
      return;
    }
    if (
      ts.isForStatement(node) ||
      ts.isForInStatement(node) ||
      ts.isForOfStatement(node)
    ) {
      const shadowed = new Set(names);
      if (node.initializer !== undefined && ts.isVariableDeclarationList(node.initializer)) {
        for (const declaration of node.initializer.declarations) {
          const bound = new Set<string>();
          this.#boundNames(declaration.name, bound);
          for (const name of bound) {
            shadowed.delete(name);
          }
          if (declaration.initializer !== undefined) {
            this.#scanMessageBody(declaration.initializer, names, accesses);
          }
        }
      } else if (node.initializer !== undefined) {
        this.#scanMessageBody(node.initializer, names, accesses);
      }
      if (ts.isForStatement(node)) {
        if (node.condition !== undefined) {
          this.#scanMessageBody(node.condition, shadowed, accesses);
        }
        if (node.incrementor !== undefined) {
          this.#scanMessageBody(node.incrementor, shadowed, accesses);
        }
      } else {
        this.#scanMessageBody(node.expression, names, accesses);
      }
      this.#scanMessageBody(node.statement, shadowed, accesses);
      return;
    }
    if (ts.isCatchClause(node)) {
      const shadowed = new Set(names);
      if (node.variableDeclaration !== undefined) {
        const bound = new Set<string>();
        this.#boundNames(node.variableDeclaration.name, bound);
        for (const name of bound) {
          shadowed.delete(name);
        }
      }
      this.#scanMessageBody(node.block, shadowed, accesses);
      return;
    }
    if (ts.isVariableDeclaration(node)) {
      if (node.initializer !== undefined) {
        this.#scanMessageBody(node.initializer, names, accesses);
      }
      return;
    }
    // Assignment: alias creation, destructuring reads, plain writes.
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const right = this.#unwrap(node.right);
      if (ts.isObjectLiteralExpression(node.left)) {
        // ({ content } = message) reads the gated field.
        if (ts.isIdentifier(right) && names.has(right.text)) {
          for (const property of node.left.properties) {
            const field =
              property.name !== undefined &&
              (ts.isIdentifier(property.name) ||
                ts.isStringLiteral(property.name))
                ? property.name.text
                : undefined;
            if (field !== undefined && MESSAGE_CONTENT_FIELDS.includes(field)) {
              accesses.push({ node: property, field });
            }
          }
        }
        this.#scanMessageBody(node.right, names, accesses);
        return;
      }
      // message.content = ... is a write, not a read; still scan the
      // right-hand side for reads.
      this.#scanMessageBody(node.right, names, accesses);
      if (!ts.isIdentifier(node.left)) {
        // e.g. message.embeds[0] = ... reads message.embeds itself.
        const left = node.left;
        if (
          (ts.isPropertyAccessExpression(left) ||
            ts.isElementAccessExpression(left)) &&
          !(
            ts.isIdentifier(this.#unwrap(left.expression)) &&
            names.has((this.#unwrap(left.expression) as ts.Identifier).text)
          )
        ) {
          this.#scanMessageBody(left, names, accesses);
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
      names.has((this.#unwrap(node.expression) as ts.Identifier).text)
    ) {
      const argument = this.#unwrap(node.argumentExpression);
      if (
        (ts.isStringLiteral(argument) ||
          ts.isNoSubstitutionTemplateLiteral(argument)) &&
        MESSAGE_CONTENT_FIELDS.includes(argument.text)
      ) {
        accesses.push({ node, field: argument.text });
      }
    }
    node.forEachChild((child) => this.#scanMessageBody(child, names, accesses));
  }

  /**
   * After a statement in a block, update tracked message names:
   * `const msg = message` aliases, `const { content } = message`
   * destructures, any other same-name binding shadows.
   */
  #applyMessageBinding(
    statement: ts.Statement,
    names: Set<string>,
    accesses: { node: ts.Node; field: string }[],
  ): void {
    const declarations: ts.VariableDeclaration[] = [];
    if (ts.isVariableStatement(statement)) {
      declarations.push(...statement.declarationList.declarations);
    }
    for (const declaration of declarations) {
      const initializer =
        declaration.initializer === undefined
          ? undefined
          : this.#unwrap(declaration.initializer);
      const fromMessage =
        initializer !== undefined &&
        ts.isIdentifier(initializer) &&
        names.has(initializer.text);
      if (ts.isIdentifier(declaration.name)) {
        if (fromMessage) {
          names.add(declaration.name.text);
        } else {
          names.delete(declaration.name.text);
        }
      } else if (ts.isObjectBindingPattern(declaration.name)) {
        if (fromMessage) {
          for (const element of declaration.name.elements) {
            const field = this.#bindingFieldName(element);
            if (
              field !== undefined &&
              MESSAGE_CONTENT_FIELDS.includes(field)
            ) {
              accesses.push({ node: element, field });
            }
          }
        }
        const bound = new Set<string>();
        this.#boundNames(declaration.name, bound);
        for (const name of bound) {
          names.delete(name);
        }
      } else {
        const bound = new Set<string>();
        this.#boundNames(declaration.name, bound);
        for (const name of bound) {
          names.delete(name);
        }
      }
    }
    if (
      ts.isFunctionDeclaration(statement) &&
      statement.name !== undefined
    ) {
      names.delete(statement.name.text);
    }
    if (ts.isClassDeclaration(statement) && statement.name !== undefined) {
      names.delete(statement.name.text);
    }
    // msg = message; (alias by assignment at statement level)
    if (
      ts.isExpressionStatement(statement) &&
      ts.isBinaryExpression(statement.expression) &&
      statement.expression.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(statement.expression.left)
    ) {
      const right = this.#unwrap(statement.expression.right);
      if (ts.isIdentifier(right) && names.has(right.text)) {
        names.add(statement.expression.left.text);
      } else {
        names.delete(statement.expression.left.text);
      }
    }
  }

  #resolveHandlerFunction(
    handler: ts.Expression,
    visited: Set<string>,
  ):
    | ts.ArrowFunction
    | ts.FunctionExpression
    | ts.FunctionDeclaration
    | ts.MethodDeclaration
    | ts.GetAccessorDeclaration
    | undefined {
    const unwrapped = this.#unwrap(handler);
    if (ts.isArrowFunction(unwrapped) || ts.isFunctionExpression(unwrapped)) {
      return unwrapped;
    }
    if (ts.isIdentifier(unwrapped) || ts.isPropertyAccessExpression(unwrapped) || ts.isElementAccessExpression(unwrapped)) {
      const declaration = ts.isIdentifier(unwrapped)
        ? this.#resolveDeclaration(unwrapped)
        : this.#resolvePropertyDeclaration(unwrapped);
      if (declaration === undefined) {
        return undefined;
      }
      const key = this.#nodeKey(declaration);
      if (visited.has(key)) {
        return undefined;
      }
      visited.add(key);
      if (
        ts.isFunctionDeclaration(declaration) ||
        ts.isMethodDeclaration(declaration) ||
        ts.isGetAccessorDeclaration(declaration)
      ) {
        return declaration;
      }
      if (
        (ts.isVariableDeclaration(declaration) ||
          ts.isPropertyDeclaration(declaration) ||
          ts.isPropertyAssignment(declaration)) &&
        declaration.initializer !== undefined
      ) {
        return this.#resolveHandlerFunction(declaration.initializer, visited);
      }
    }
    return undefined;
  }

  /** Declaration behind `obj.method` / `this.method` / `obj["method"]`. */
  #resolvePropertyDeclaration(
    expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  ): ts.Declaration | undefined {
    const nameNode = ts.isPropertyAccessExpression(expression)
      ? expression.name
      : expression.argumentExpression;
    const symbol = this.#checker.getSymbolAtLocation(nameNode);
    const fromSymbol = symbol?.declarations?.find(
      (candidate) =>
        !candidate.getSourceFile().fileName.includes("node_modules"),
    );
    if (fromSymbol !== undefined) {
      return fromSymbol;
    }
    const memberName = this.#memberName(expression);
    if (memberName === undefined) {
      return undefined;
    }
    const owner = this.#unwrap(expression.expression);
    if (owner.kind === ts.SyntaxKind.ThisKeyword) {
      const classNode = this.#enclosingClass(expression);
      return classNode?.members.find(
        (member) =>
          member.name !== undefined &&
          this.#propertyNameText(member.name) === memberName,
      );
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
        return this.#findMemberDeclaration(declaration, memberName, new Set());
      }
    }
    return undefined;
  }

  #findMemberDeclaration(
    declaration: ts.Declaration,
    memberName: string,
    visited: Set<string>,
  ): ts.Declaration | undefined {
    const key = `${this.#nodeKey(declaration)}:${memberName}`;
    if (visited.has(key)) {
      return undefined;
    }
    visited.add(key);
    if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) {
      const own = declaration.members.find(
        (member) =>
          member.name !== undefined &&
          this.#propertyNameText(member.name) === memberName,
      );
      if (own !== undefined) {
        return own;
      }
      for (const clause of declaration.heritageClauses ?? []) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) {
          continue;
        }
        for (const type of clause.types) {
          const base = this.#unwrap(type.expression);
          if (ts.isIdentifier(base)) {
            const baseDeclaration = this.#resolveDeclaration(base);
            if (baseDeclaration !== undefined) {
              const found = this.#findMemberDeclaration(
                baseDeclaration,
                memberName,
                visited,
              );
              if (found !== undefined) {
                return found;
              }
            }
          }
        }
      }
      return undefined;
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
        return this.#findMemberDeclaration(initializer, memberName, visited);
      }
      if (ts.isNewExpression(initializer)) {
        const callee = this.#unwrap(initializer.expression);
        if (ts.isIdentifier(callee)) {
          const classDeclaration = this.#resolveDeclaration(callee);
          if (classDeclaration !== undefined) {
            return this.#findMemberDeclaration(
              classDeclaration,
              memberName,
              visited,
            );
          }
        }
      }
      if (ts.isIdentifier(initializer)) {
        const nested = this.#resolveDeclaration(initializer);
        if (nested !== undefined) {
          return this.#findMemberDeclaration(nested, memberName, visited);
        }
      }
    }
    return undefined;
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
      if (ts.isStringLiteral(inner)) {
        return inner.text;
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
  ): ResolvedClient | undefined {
    const unwrapped = this.#unwrap(expression);
    if (ts.isNewExpression(unwrapped)) {
      return this.#isClientConstruction(unwrapped)
        ? { construction: unwrapped, alternates: [], ambiguous: false }
        : undefined;
    }
    // Chained registration: client.on(...).once(...)
    if (
      ts.isCallExpression(unwrapped) &&
      (ts.isPropertyAccessExpression(unwrapped.expression) ||
        ts.isElementAccessExpression(unwrapped.expression)) &&
      LISTENER_METHODS.has(this.#memberName(unwrapped.expression) ?? "")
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
          const initial = this.#resolveClientConstruction(
            declaration.initializer,
            visited,
          );
          if (initial === undefined) {
            return undefined;
          }
          // Reassignments: the live construction is ambiguous, so the
          // initializer's intents must not be trusted on their own.
          const alternates = [...initial.alternates];
          let ambiguous = initial.ambiguous;
          for (const assigned of this.#assignmentsTo(declaration)) {
            const resolved = this.#resolveClientConstruction(
              assigned,
              new Set(visited),
            );
            if (resolved === undefined) {
              ambiguous = true;
            } else if (resolved.construction !== initial.construction) {
              alternates.push(resolved.construction, ...resolved.alternates);
              ambiguous = true;
            }
          }
          return { construction: initial.construction, alternates, ambiguous };
        }
      }
      return undefined;
    }
    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      // this.client / bot.client held in a class property.
      const propertyName = this.#memberName(unwrapped);
      const owner = this.#unwrap(unwrapped.expression);
      if (propertyName !== undefined && owner.kind === ts.SyntaxKind.ThisKeyword) {
        const classNode = this.#enclosingClass(unwrapped);
        if (classNode !== undefined) {
          const candidates: ts.Expression[] = [];
          for (const member of classNode.members) {
            if (
              ts.isPropertyDeclaration(member) &&
              member.name !== undefined &&
              this.#propertyNameText(member.name) === propertyName &&
              member.initializer !== undefined
            ) {
              candidates.push(member.initializer);
            }
          }
          candidates.push(
            ...this.#findAssignmentsIn(classNode, `this.${propertyName}`),
          );
          const resolved = candidates
            .map((candidate) =>
              this.#resolveClientConstruction(candidate, new Set(visited)),
            )
            .filter(
              (candidate): candidate is ResolvedClient =>
                candidate !== undefined,
            );
          const [first, ...rest] = resolved;
          if (first !== undefined) {
            return {
              construction: first.construction,
              alternates: [
                ...first.alternates,
                ...rest.flatMap((entry) => [
                  entry.construction,
                  ...entry.alternates,
                ]),
              ],
              ambiguous:
                first.ambiguous ||
                rest.some(
                  (entry) => entry.construction !== first.construction,
                ),
            };
          }
        }
      }
      return undefined;
    }
    return undefined;
  }

  /** Right-hand sides of `name = ...` assignments to a declaration. */
  #assignmentsTo(declaration: ts.VariableDeclaration): ts.Expression[] {
    const results: ts.Expression[] = [];
    const sourceFile = declaration.getSourceFile();
    const visit = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        ts.isIdentifier(node.left) &&
        this.#resolveDeclaration(node.left) === declaration
      ) {
        results.push(node.right);
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    return results;
  }

  /**
   * `intents.push(...)` / `bits.add(...)` / `bits.remove(...)` calls on
   * a binding, wherever they appear in its file.
   */
  #bindingMutations(declaration: ts.VariableDeclaration): {
    added: Set<string>;
    removed: Set<string>;
    unknown: boolean;
  } {
    const added = new Set<string>();
    const removed = new Set<string>();
    let unknown = false;
    const scanKey = this.#nodeKey(declaration);
    if (this.#mutationScan.has(scanKey)) {
      return { added, removed, unknown: true };
    }
    this.#mutationScan.add(scanKey);
    const visit = (node: ts.Node): void => {
      if (ts.isCallExpression(node)) {
        const callee = this.#unwrap(node.expression);
        if (
          (ts.isPropertyAccessExpression(callee) ||
            ts.isElementAccessExpression(callee)) &&
          ["add", "push", "remove"].includes(this.#memberName(callee) ?? "")
        ) {
          const receiver = this.#unwrap(callee.expression);
          if (
            ts.isIdentifier(receiver) &&
            this.#resolveDeclaration(receiver) === declaration
          ) {
            const method = this.#memberName(callee) as string;
            for (const argument of node.arguments) {
              const part = this.#resolveIntentsExpression(
                argument,
                new Set(),
              );
              for (const name of part.known) {
                (method === "remove" ? removed : added).add(name);
              }
              unknown = unknown || part.unknown;
            }
            if (node.arguments.length === 0) {
              unknown = true;
            }
          }
        }
      }
      node.forEachChild(visit);
    };
    try {
      visit(declaration.getSourceFile());
    } finally {
      this.#mutationScan.delete(scanKey);
    }
    return { added, removed, unknown };
  }

  #isClientConstruction(node: ts.NewExpression): boolean {
    return this.#clientClassKind(node) !== undefined;
  }

  /**
   * "direct" for `new Client(...)`, the class declaration for a
   * (possibly indirect) subclass of the discord.js Client.
   */
  #clientClassKind(
    node: ts.NewExpression,
  ): "direct" | ts.ClassDeclaration | ts.ClassExpression | undefined {
    const callee = this.#unwrap(node.expression);
    if (ts.isIdentifier(callee)) {
      if (this.#discordImportName(callee) === "Client") {
        return "direct";
      }
      const declaration = this.#resolveDeclaration(callee);
      if (declaration !== undefined) {
        return this.#clientSubclass(declaration, new Set());
      }
      return undefined;
    }
    if (
      (ts.isPropertyAccessExpression(callee) ||
        ts.isElementAccessExpression(callee)) &&
      this.#memberName(callee) === "Client" &&
      ts.isIdentifier(callee.expression)
    ) {
      return this.#discordImportName(callee.expression) === "namespace"
        ? "direct"
        : undefined;
    }
    return undefined;
  }

  #clientSubclass(
    declaration: ts.Declaration,
    visited: Set<string>,
  ): ts.ClassDeclaration | ts.ClassExpression | undefined {
    const key = this.#nodeKey(declaration);
    if (visited.has(key)) {
      return undefined;
    }
    visited.add(key);
    let classNode: ts.ClassDeclaration | ts.ClassExpression | undefined;
    if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) {
      classNode = declaration;
    } else if (
      ts.isVariableDeclaration(declaration) &&
      declaration.initializer !== undefined &&
      ts.isClassExpression(this.#unwrap(declaration.initializer))
    ) {
      classNode = this.#unwrap(declaration.initializer) as ts.ClassExpression;
    }
    if (classNode === undefined) {
      return undefined;
    }
    for (const clause of classNode.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) {
        continue;
      }
      for (const type of clause.types) {
        const base = this.#unwrap(type.expression);
        if (
          ts.isIdentifier(base) &&
          this.#discordImportName(base) === "Client"
        ) {
          return classNode;
        }
        if (
          (ts.isPropertyAccessExpression(base) ||
            ts.isElementAccessExpression(base)) &&
          this.#memberName(base) === "Client" &&
          ts.isIdentifier(base.expression) &&
          this.#discordImportName(base.expression) === "namespace"
        ) {
          return classNode;
        }
        if (ts.isIdentifier(base)) {
          const baseDeclaration = this.#resolveDeclaration(base);
          if (
            baseDeclaration !== undefined &&
            this.#clientSubclass(baseDeclaration, visited) !== undefined
          ) {
            return classNode;
          }
        }
      }
    }
    return undefined;
  }

  #extractIntents(construction: ts.NewExpression): {
    known: Set<string>;
    unknown: boolean;
  } {
    const kind = this.#clientClassKind(construction);
    if (kind !== undefined && kind !== "direct") {
      return this.#extractSubclassIntents(kind, construction, new Set());
    }
    const optionsArgument = construction.arguments?.[0];
    if (optionsArgument === undefined) {
      // discord.js requires the intents option; no options object means
      // no intents are configured.
      return { known: new Set(), unknown: false };
    }
    return this.#intentsFromOptions(optionsArgument, new Set());
  }

  /**
   * Intents for `new MyBot(...)` where MyBot extends Client (possibly
   * through other subclasses): follow the constructor's `super(...)`
   * call, substituting constructor parameters with the construction's
   * arguments. No explicit constructor means arguments pass through.
   */
  #extractSubclassIntents(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
    construction: ts.NewExpression,
    visited: Set<string>,
  ): { known: Set<string>; unknown: boolean } {
    const key = this.#nodeKey(classNode);
    if (visited.has(key)) {
      return { known: new Set(), unknown: true };
    }
    visited.add(key);
    const ctor = classNode.members.find(ts.isConstructorDeclaration);
    if (ctor === undefined || ctor.body === undefined) {
      // Default derived constructor forwards arguments to Client (or
      // to the intermediate subclass, whose own super() then applies).
      const base = this.#baseClassDeclaration(classNode);
      if (base !== undefined && base !== "direct") {
        return this.#extractSubclassIntents(base, construction, visited);
      }
      const optionsArgument = construction.arguments?.[0];
      return optionsArgument === undefined
        ? { known: new Set(), unknown: false }
        : this.#intentsFromOptions(optionsArgument, new Set());
    }
    const superCalls: ts.CallExpression[] = [];
    const collect = (node: ts.Node): void => {
      if (
        node !== ctor.body &&
        (ts.isArrowFunction(node) ||
          ts.isFunctionExpression(node) ||
          ts.isFunctionDeclaration(node) ||
          ts.isClassDeclaration(node) ||
          ts.isClassExpression(node))
      ) {
        return;
      }
      if (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.SuperKeyword
      ) {
        superCalls.push(node);
      }
      node.forEachChild(collect);
    };
    collect(ctor.body);
    if (superCalls.length === 0) {
      return { known: new Set(), unknown: true };
    }
    const known = new Set<string>();
    let unknown = superCalls.length > 1;
    for (const superCall of superCalls) {
      const optionsArgument = superCall.arguments[0];
      if (optionsArgument === undefined) {
        continue;
      }
      const substituted = this.#substituteParameters(
        optionsArgument,
        ctor,
        construction,
      );
      const base = this.#baseClassDeclaration(classNode);
      let part: { known: Set<string>; unknown: boolean };
      if (base !== undefined && base !== "direct" && substituted !== undefined) {
        // super(...) goes to the intermediate subclass constructor;
        // model it as a construction of that class with these args.
        part = this.#extractSubclassIntents(
          base,
          { ...construction, arguments: ts.factory.createNodeArray([substituted]) } as ts.NewExpression,
          visited,
        );
      } else if (substituted === undefined) {
        part = { known: new Set(), unknown: true };
      } else {
        part = this.#intentsFromOptions(substituted, new Set());
      }
      for (const name of part.known) {
        known.add(name);
      }
      unknown = unknown || part.unknown;
    }
    return { known, unknown };
  }

  #baseClassDeclaration(
    classNode: ts.ClassDeclaration | ts.ClassExpression,
  ): "direct" | ts.ClassDeclaration | ts.ClassExpression | undefined {
    for (const clause of classNode.heritageClauses ?? []) {
      if (clause.token !== ts.SyntaxKind.ExtendsKeyword) {
        continue;
      }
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
          this.#memberName(base) === "Client" &&
          ts.isIdentifier(base.expression) &&
          this.#discordImportName(base.expression) === "namespace"
        ) {
          return "direct";
        }
        if (ts.isIdentifier(base)) {
          const declaration = this.#resolveDeclaration(base);
          if (declaration !== undefined) {
            const subclass = this.#clientSubclass(declaration, new Set());
            if (subclass !== undefined) {
              return subclass;
            }
          }
        }
      }
    }
    return undefined;
  }

  /**
   * Replace constructor-parameter references in a `super(...)` argument
   * with the construction's arguments. Handles a bare parameter and an
   * object literal spreading/merging parameters; anything else that
   * mentions a parameter is dynamic (undefined).
   */
  #substituteParameters(
    expression: ts.Expression,
    ctor: ts.ConstructorDeclaration,
    construction: ts.NewExpression,
  ): ts.Expression | undefined {
    const unwrapped = this.#unwrap(expression);
    const parameterIndex = (identifier: ts.Identifier): number => {
      const declaration = this.#resolveDeclaration(identifier);
      return ctor.parameters.findIndex(
        (parameter) =>
          parameter === declaration ||
          (ts.isIdentifier(parameter.name) &&
            parameter.name.text === identifier.text &&
            declaration === parameter),
      );
    };
    if (ts.isIdentifier(unwrapped)) {
      const index = parameterIndex(unwrapped);
      if (index >= 0) {
        return construction.arguments?.[index];
      }
      return unwrapped;
    }
    if (ts.isObjectLiteralExpression(unwrapped)) {
      const properties: ts.ObjectLiteralElementLike[] = [];
      for (const property of unwrapped.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.#unwrap(property.expression);
          if (ts.isIdentifier(spread) && parameterIndex(spread) >= 0) {
            const argument = construction.arguments?.[parameterIndex(spread)];
            if (argument === undefined) {
              // super({ ...options }) with no argument passed: the
              // spread contributes nothing statically known, but a
              // later explicit intents property still wins.
              properties.push(
                ts.factory.createSpreadAssignment(
                  ts.factory.createObjectLiteralExpression([]),
                ),
              );
            } else {
              properties.push(ts.factory.createSpreadAssignment(argument));
            }
            continue;
          }
          properties.push(property);
          continue;
        }
        if (
          ts.isPropertyAssignment(property) &&
          ts.isIdentifier(this.#unwrap(property.initializer)) &&
          parameterIndex(this.#unwrap(property.initializer) as ts.Identifier) >= 0
        ) {
          const argument =
            construction.arguments?.[
              parameterIndex(this.#unwrap(property.initializer) as ts.Identifier)
            ];
          if (argument === undefined) {
            return undefined;
          }
          properties.push(
            ts.factory.createPropertyAssignment(property.name, argument),
          );
          continue;
        }
        properties.push(property);
      }
      return ts.factory.createObjectLiteralExpression(properties);
    }
    // Mentions a constructor parameter in some other shape: dynamic.
    let mentions = false;
    const visit = (node: ts.Node): void => {
      if (ts.isIdentifier(node) && parameterIndex(node) >= 0) {
        mentions = true;
      }
      node.forEachChild(visit);
    };
    visit(unwrapped);
    return mentions ? undefined : unwrapped;
  }

  /**
   * Evaluate an options expression to its intents, applying object
   * properties and spreads in order (later wins). An unresolvable
   * spread after the last explicit `intents` — or with no explicit
   * `intents` at all — makes the result unknown, never a definite
   * missing intent.
   */
  #intentsFromOptions(
    expression: ts.Expression,
    visited: Set<string>,
  ): { known: Set<string>; unknown: boolean } {
    const options = this.#resolveObjectLiteral(expression, visited);
    if (options === undefined) {
      return { known: new Set(), unknown: true };
    }
    let result: { known: Set<string>; unknown: boolean } = {
      known: new Set(),
      unknown: false,
    };
    let sawIntents = false;
    let unknownSpreadPending = false;
    const applyObject = (
      object: ts.ObjectLiteralExpression,
      seen: Set<string>,
    ): void => {
      for (const property of object.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.#resolveObjectLiteral(property.expression, seen);
          if (spread === undefined) {
            unknownSpreadPending = true;
          } else {
            applyObject(spread, seen);
          }
          continue;
        }
        const value = this.#intentsPropertyValue(property);
        if (value !== undefined) {
          result = this.#resolveIntentsExpression(value, new Set());
          sawIntents = true;
          unknownSpreadPending = false;
        }
      }
    };
    applyObject(options, new Set(visited));
    // Mutations through a binding: options.intents = [...],
    // options.intents.push(...), or options reassigned wholesale.
    const unwrapped = this.#unwrap(expression);
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (declaration !== undefined && ts.isVariableDeclaration(declaration)) {
        for (const assigned of this.#assignmentsTo(declaration)) {
          if (
            ts.isIdentifier(this.#unwrap(assigned)) &&
            this.#resolveDeclaration(
              this.#unwrap(assigned) as ts.Identifier,
            ) === declaration
          ) {
            continue;
          }
          const part = this.#intentsFromOptions(assigned, new Set(visited));
          result = {
            known: new Set(
              [...result.known].filter((name) => part.known.has(name)),
            ),
            unknown: true,
          };
          sawIntents = true;
        }
        const visit = (node: ts.Node): void => {
          if (
            ts.isBinaryExpression(node) &&
            node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
            (ts.isPropertyAccessExpression(node.left) ||
              ts.isElementAccessExpression(node.left)) &&
            this.#memberName(node.left) === "intents" &&
            ts.isIdentifier(this.#unwrap(node.left.expression)) &&
            this.#resolveDeclaration(
              this.#unwrap(node.left.expression) as ts.Identifier,
            ) === declaration
          ) {
            const part = this.#resolveIntentsExpression(node.right, new Set());
            for (const name of part.known) {
              result.known.add(name);
            }
            result = {
              known: result.known,
              unknown: result.unknown || part.unknown,
            };
            sawIntents = true;
          }
          if (ts.isCallExpression(node)) {
            const callee = this.#unwrap(node.expression);
            if (
              (ts.isPropertyAccessExpression(callee) ||
                ts.isElementAccessExpression(callee)) &&
              ["add", "push", "remove"].includes(
                this.#memberName(callee) ?? "",
              )
            ) {
              const receiver = this.#unwrap(callee.expression);
              if (
                (ts.isPropertyAccessExpression(receiver) ||
                  ts.isElementAccessExpression(receiver)) &&
                this.#memberName(receiver) === "intents" &&
                ts.isIdentifier(this.#unwrap(receiver.expression)) &&
                this.#resolveDeclaration(
                  this.#unwrap(receiver.expression) as ts.Identifier,
                ) === declaration
              ) {
                for (const argument of node.arguments) {
                  const part = this.#resolveIntentsExpression(
                    argument,
                    new Set(),
                  );
                  for (const name of part.known) {
                    if (this.#memberName(callee) === "remove") {
                      result.known.delete(name);
                    } else {
                      result.known.add(name);
                    }
                  }
                  result = {
                    known: result.known,
                    unknown: result.unknown || part.unknown,
                  };
                }
                sawIntents = true;
              }
            }
          }
          node.forEachChild(visit);
        };
        visit(declaration.getSourceFile());
      }
    }
    if (unknownSpreadPending) {
      result = { known: result.known, unknown: true };
    }
    if (!sawIntents && !unknownSpreadPending) {
      // Options object without intents: none configured.
      result = { known: new Set(), unknown: false };
    }
    return result;
  }

  #intentsPropertyValue(
    property: ts.ObjectLiteralElementLike,
  ): ts.Expression | undefined {
    const name =
      property.name === undefined
        ? undefined
        : this.#propertyNameText(property.name);
    if (name !== "intents") {
      return undefined;
    }
    if (ts.isPropertyAssignment(property)) {
      return property.initializer;
    }
    if (ts.isShorthandPropertyAssignment(property)) {
      return property.name;
    }
    if (ts.isGetAccessorDeclaration(property) && property.body !== undefined) {
      for (const statement of property.body.statements) {
        if (ts.isReturnStatement(statement) && statement.expression !== undefined) {
          return statement.expression;
        }
      }
      return ts.factory.createIdentifier("__lintcord_unknown__");
    }
    if (ts.isMethodDeclaration(property)) {
      return ts.factory.createIdentifier("__lintcord_unknown__");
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
          const base = this.#resolveIntentsExpression(
            declaration.initializer,
            visited,
          );
          merge(base);
          // Mutations and reassignments of the binding: follow them
          // instead of trusting the initializer alone. A reassignment
          // makes the live value ambiguous (unknown), but the union of
          // statically visible values can still satisfy a requirement.
          for (const assigned of this.#assignmentsTo(declaration)) {
            const part = this.#resolveIntentsExpression(
              assigned,
              new Set(visited),
            );
            // Ambiguous live value: only intents present in every
            // statically visible value are definitely configured.
            for (const name of [...known]) {
              if (!part.known.has(name)) {
                known.delete(name);
              }
            }
            unknown = true;
          }
          const mutation = this.#bindingMutations(declaration);
          for (const name of mutation.added) {
            known.add(name);
          }
          for (const name of mutation.removed) {
            known.delete(name);
          }
          unknown = unknown || mutation.unknown;
          return { known, unknown };
        }
      }
      return { known, unknown: true };
    }
    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      // config.intents where config is a resolvable constant object.
      const memberName = this.#memberName(unwrapped);
      const owner = this.#resolveObjectLiteral(unwrapped.expression, visited);
      if (owner !== undefined && memberName !== undefined) {
        for (const property of owner.properties) {
          if (
            property.name !== undefined &&
            this.#propertyNameText(property.name) === memberName
          ) {
            const renamed = { ...property, name: ts.factory.createIdentifier("intents") } as ts.ObjectLiteralElementLike;
            const value = this.#intentsPropertyValue(renamed);
            if (value !== undefined) {
              return this.#resolveIntentsExpression(value, visited);
            }
          }
        }
      }
      return { known, unknown: true };
    }
    if (ts.isNewExpression(unwrapped) || ts.isCallExpression(unwrapped)) {
      // new IntentsBitField([...]), new Discord.IntentsBitField([...]),
      // or new IntentsBitField().add(...) / .remove(...)
      const callee = this.#unwrap(unwrapped.expression);
      const isIntentsBitField =
        (ts.isIdentifier(callee) &&
          this.#discordImportName(callee) === "IntentsBitField") ||
        ((ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
          this.#memberName(callee) === "IntentsBitField" &&
          ts.isIdentifier(callee.expression) &&
          this.#discordImportName(callee.expression) === "namespace");
      if (isIntentsBitField) {
        for (const argument of unwrapped.arguments ?? []) {
          merge(this.#resolveIntentsExpression(argument, visited));
        }
        return { known, unknown };
      }
      if (
        ts.isCallExpression(unwrapped) &&
        (ts.isPropertyAccessExpression(callee) ||
          ts.isElementAccessExpression(callee)) &&
        (this.#memberName(callee) === "add" ||
          this.#memberName(callee) === "remove")
      ) {
        merge(this.#resolveIntentsExpression(callee.expression, visited));
        for (const argument of unwrapped.arguments) {
          const part = this.#resolveIntentsExpression(argument, visited);
          if (this.#memberName(callee) === "remove") {
            for (const name of part.known) {
              known.delete(name);
            }
            unknown = unknown || part.unknown;
          } else {
            merge(part);
          }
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
    if (
      !ts.isPropertyAccessExpression(expression) &&
      !ts.isElementAccessExpression(expression)
    ) {
      return undefined;
    }
    const flag = this.#memberName(expression);
    if (flag === undefined) {
      return undefined;
    }
    const owner = this.#unwrap(expression.expression);
    if (
      ts.isIdentifier(owner) &&
      this.#discordImportName(owner) === "GatewayIntentBits"
    ) {
      return flag;
    }
    if (
      (ts.isPropertyAccessExpression(owner) ||
        ts.isElementAccessExpression(owner)) &&
      this.#memberName(owner) === "GatewayIntentBits" &&
      ts.isIdentifier(owner.expression) &&
      this.#discordImportName(owner.expression) === "namespace"
    ) {
      return flag;
    }
    if (
      (ts.isPropertyAccessExpression(owner) ||
        ts.isElementAccessExpression(owner)) &&
      this.#memberName(owner) === "Flags" &&
      ts.isIdentifier(owner.expression) &&
      (this.#discordImportName(owner.expression) === "IntentsBitField" ||
        this.#isNamespaceMember(owner.expression, "IntentsBitField"))
    ) {
      return flag;
    }
    return undefined;
  }

  #isNamespaceMember(expression: ts.Expression, member: string): boolean {
    const unwrapped = this.#unwrap(expression);
    return (
      (ts.isPropertyAccessExpression(unwrapped) ||
        ts.isElementAccessExpression(unwrapped)) &&
      this.#memberName(unwrapped) === member &&
      ts.isIdentifier(unwrapped.expression) &&
      this.#discordImportName(unwrapped.expression) === "namespace"
    );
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
    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      const member = this.#memberName(unwrapped);
      if (member === undefined) {
        return undefined;
      }
      const owner = this.#unwrap(unwrapped.expression);
      if (
        ts.isIdentifier(owner) &&
        this.#discordImportName(owner) === "Events"
      ) {
        return EVENTS_ENUM[member];
      }
      if (this.#isNamespaceMember(owner, "Events")) {
        return EVENTS_ENUM[member];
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
    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      const memberName = this.#memberName(unwrapped);
      const owner = this.#resolveObjectLiteral(unwrapped.expression, visited);
      if (owner !== undefined && memberName !== undefined) {
        for (const property of owner.properties) {
          if (
            property.name !== undefined &&
            this.#propertyNameText(property.name) === memberName &&
            ts.isPropertyAssignment(property)
          ) {
            return this.#resolveObjectLiteral(property.initializer, visited);
          }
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

  #findAssignmentsIn(
    root: ts.Node,
    targetText: string,
  ): ts.Expression[] {
    const found: ts.Expression[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
        node.left.getText() === targetText
      ) {
        found.push(node.right);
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
