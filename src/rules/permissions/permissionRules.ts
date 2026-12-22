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
  CLASS_PARENTS,
  PERMISSION_REQUIREMENTS,
  PERMISSIONS_DOCS_URL,
  requirementsFor,
  type PermissionRequirement,
} from "./catalogue.js";

/**
 * Method names that can ever produce a permission finding. Checked
 * before any type resolution, so unrelated calls never pay for
 * TypeChecker queries — this keeps large-bot scans fast.
 */
const KNOWN_METHODS = new Set<string>([
  ...PERMISSION_REQUIREMENTS.map((entry) => entry.method),
  "send",
  "reply",
  "edit",
  "create",
]);

/**
 * Permission call-site rules (PLANS.md Week 3).
 *
 * A call is only reported when the receiver's class was resolved to a
 * discord.js class — through the TypeChecker when discord.js is
 * installed in the target project, or through explicit type annotations
 * imported from discord.js when it is not. A method that merely shares a
 * name (`timeout`, `ban`, `edit`, `send`) on an unrelated object is
 * never reported.
 *
 * Findings are warnings: they state the permission the operation
 * requires, not that the bot lacks it in any live guild.
 */

const GUILD_TEXT_SENDERS = new Set([
  "TextChannel",
  "NewsChannel",
  "VoiceChannel",
  "StageChannel",
]);
const THREAD_SENDERS = new Set([
  "ThreadChannel",
  "PublicThreadChannel",
  "PrivateThreadChannel",
]);
const DM_SENDERS = new Set([
  "DMChannel",
  "PartialDMChannel",
  "PartialGroupDMChannel",
  "User",
  "GuildMember",
  "Webhook",
]);

/** Property access on a known class that yields another known class. */
const PROPERTY_CLASSES: Readonly<Record<string, string>> = {
  "GuildMember.roles": "GuildMemberRoleManager",
  "GuildMember.voice": "VoiceState",
  "GuildMember.guild": "Guild",
  "Guild.members": "GuildMemberManager",
  "Guild.bans": "GuildBanManager",
  "Guild.roles": "RoleManager",
  "Guild.channels": "GuildChannelManager",
  "Guild.emojis": "GuildEmojiManager",
  "Guild.stickers": "GuildStickerManager",
  "Guild.scheduledEvents": "GuildScheduledEventManager",
  "Guild.invites": "GuildInviteManager",
  "Guild.autoModerationRules": "AutoModerationRuleManager",
  "Guild.voiceStates": "VoiceStateManager",
  "TextChannel.messages": "MessageManager",
  "NewsChannel.messages": "MessageManager",
  "ThreadChannel.messages": "MessageManager",
  "PublicThreadChannel.messages": "MessageManager",
  "PrivateThreadChannel.messages": "MessageManager",
  "TextChannel.threads": "GuildTextThreadManager",
  "NewsChannel.threads": "GuildTextThreadManager",
  "ForumChannel.threads": "GuildForumThreadManager",
  "MediaChannel.threads": "GuildForumThreadManager",
  "GuildChannel.permissionOverwrites": "PermissionOverwriteManager",
  "TextChannel.permissionOverwrites": "PermissionOverwriteManager",
  "Message.member": "GuildMember",
  "Message.guild": "Guild",
  "Role.guild": "Guild",
  "GuildChannel.guild": "Guild",
  "TextChannel.guild": "Guild",
  "ThreadChannel.guild": "Guild",
  "ChatInputCommandInteraction.member": "GuildMember",
  "ChatInputCommandInteraction.guild": "Guild",
  "ButtonInteraction.member": "GuildMember",
  "ButtonInteraction.guild": "Guild",
  "ModalSubmitInteraction.member": "GuildMember",
  "ModalSubmitInteraction.guild": "Guild",
  "ContextMenuCommandInteraction.member": "GuildMember",
  "ContextMenuCommandInteraction.guild": "Guild",
};

/** Manager class to the class its cache/fetch calls produce. */
const MANAGER_ELEMENT_CLASSES: Readonly<Record<string, string>> = {
  GuildMemberManager: "GuildMember",
  RoleManager: "Role",
  GuildChannelManager: "GuildChannel",
  ChannelManager: "GuildChannel",
  GuildEmojiManager: "GuildEmoji",
  GuildStickerManager: "GuildSticker",
  GuildScheduledEventManager: "GuildScheduledEvent",
  GuildBanManager: "GuildBan",
  MessageManager: "Message",
  AutoModerationRuleManager: "AutoModerationRule",
};

export function runPermissionRules(project: LoadedProject): Diagnostic[] {
  const analyzer = new PermissionAnalyzer(project);
  return analyzer.run();
}

class PermissionAnalyzer {
  readonly #project: LoadedProject;
  readonly #checker: ts.TypeChecker;
  readonly #diagnostics: Diagnostic[] = [];

  constructor(project: LoadedProject) {
    this.#project = project;
    this.#checker = project.checker;
  }

  run(): Diagnostic[] {
    for (const sourceFile of this.#project.sourceFiles) {
      this.#visit(sourceFile);
    }
    this.#addViewChannelPrerequisite();
    return this.#diagnostics;
  }

  /**
   * ViewChannel is an implicit prerequisite for guild channel message
   * operations (Discord docs: denying ViewChannel implicitly denies the
   * other channel permissions). Reported once per scan, at the first
   * such operation, instead of repeating it on every call site.
   */
  #addViewChannelPrerequisite(): void {
    const trigger = this.#diagnostics.find(
      (diagnostic) =>
        ["PERM023", "PERM024", "PERM028", "PERM029", "PERM030"].includes(
          diagnostic.ruleId,
        ) || diagnostic.trigger?.includes("bulkDelete") === true,
    );
    if (trigger === undefined) {
      return;
    }
    this.#diagnostics.push({
      ruleId: "PERM031",
      category: "permission",
      severity: "warning",
      confidence: "medium",
      message: "Required bot permission: ViewChannel",
      location: trigger.location,
      ...(trigger.trigger !== undefined ? { trigger: trigger.trigger } : {}),
      evidence:
        "Guild channel message operations implicitly require ViewChannel: denying it implicitly denies the other channel permissions. " +
        `Reference: ${PERMISSIONS_DOCS_URL}`,
      remediation:
        "Grant PermissionFlagsBits.ViewChannel to the bot's role or invite permissions, then verify its effective permissions in the guild.",
      limitation:
        "Code-level requirement only — live roles and channel overwrites are not verified. Operations that only ever run in DMs do not need ViewChannel.",
    });
  }

  #visit(node: ts.Node): void {
    if (ts.isCallExpression(node)) {
      this.#checkCall(node);
    }
    node.forEachChild((child) => this.#visit(child));
  }

  #checkCall(call: ts.CallExpression): void {
    const callee = call.expression;
    if (!ts.isPropertyAccessExpression(callee)) {
      return;
    }
    const method = callee.name.text;
    if (!KNOWN_METHODS.has(method)) {
      return;
    }
    const receiverClasses = this.#receiverClasses(callee.expression, new Set());
    if (receiverClasses.size === 0) {
      return;
    }

    if (method === "send") {
      this.#checkSend(call, receiverClasses);
      return;
    }
    if (method === "reply" && receiverClasses.has("Message")) {
      this.#diagnostics.push(
        this.#diagnostic(call, "Message", "reply", {
          ruleId: "PERM023",
          receiverClasses: ["Message"],
          method: "reply",
          requiredAnyOf: ["SendMessages", "SendMessagesInThreads"],
          confidence: "medium",
          caveat:
            "Replying in a guild channel needs SendMessages and in a thread SendMessagesInThreads; replying in DMs needs neither. Channel permission overwrites can also change the effective permission.",
        }),
      );
      this.#checkMessageOptions(call, "Message", "reply");
      return;
    }
    if (method === "edit" && receiverClasses.has("Message")) {
      this.#checkMessageOptions(call, "Message", "edit");
      return;
    }
    if (
      method === "create" &&
      (receiverClasses.has("ThreadManager") ||
        receiverClasses.has("GuildTextThreadManager") ||
        receiverClasses.has("GuildForumThreadManager"))
    ) {
      this.#checkThreadCreate(call, receiverClasses);
      return;
    }

    const matched = new Map<string, PermissionRequirement>();
    let matchedClass = "";
    for (const receiverClass of receiverClasses) {
      for (const candidate of [
        receiverClass,
        ...(CLASS_PARENTS[receiverClass] ?? []),
      ]) {
        for (const entry of requirementsFor(candidate, method)) {
          if (!matched.has(entry.ruleId)) {
            matched.set(entry.ruleId, entry);
            matchedClass = receiverClass;
          }
        }
      }
    }
    for (const entry of matched.values()) {
      this.#diagnostics.push(
        this.#diagnostic(call, matchedClass, method, entry),
      );
    }
  }

  #checkSend(call: ts.CallExpression, receiverClasses: Set<string>): void {
    const classes = [...receiverClasses];
    const alias = classes.find(
      (name) =>
        name === "TextBasedChannel" ||
        name === "GuildTextBasedChannel" ||
        name === "SendableChannels",
    );
    if (alias !== undefined) {
      const guildOnly = alias === "GuildTextBasedChannel";
      this.#diagnostics.push(
        this.#diagnostic(call, alias, "send", {
          ruleId: "PERM023",
          receiverClasses: [alias],
          method: "send",
          requiredAnyOf: ["SendMessages", "SendMessagesInThreads"],
          confidence: guildOnly ? "high" : "medium",
          caveat: guildOnly
            ? "Sending in a guild channel needs SendMessages and in a thread SendMessagesInThreads. Channel permission overwrites can also change the effective permission."
            : "Sending in a guild channel needs SendMessages and in a thread SendMessagesInThreads; sending in DMs needs neither. Channel permission overwrites can also change the effective permission.",
        }),
      );
      this.#checkMessageOptions(call, alias, "send");
      return;
    }
    const guildText = classes.filter((name) => GUILD_TEXT_SENDERS.has(name));
    const thread = classes.filter((name) => THREAD_SENDERS.has(name));
    const dm = classes.filter((name) => DM_SENDERS.has(name));
    const other = classes.filter(
      (name) =>
        !GUILD_TEXT_SENDERS.has(name) &&
        !THREAD_SENDERS.has(name) &&
        !DM_SENDERS.has(name),
    );
    if (guildText.length === 0 && thread.length === 0) {
      return;
    }
    if (dm.length === 0 && other.length === 0 && thread.length === 0) {
      this.#diagnostics.push(
        this.#diagnostic(call, guildText[0] as string, "send", {
          ruleId: "PERM023",
          receiverClasses: guildText,
          method: "send",
          requiredAnyOf: ["SendMessages"],
          confidence: "high",
          caveat:
            "Channel permission overwrites can change the bot's effective permission in a specific channel.",
        }),
      );
      this.#checkMessageOptions(call, guildText[0] as string, "send");
      return;
    }
    if (dm.length === 0 && other.length === 0 && guildText.length === 0) {
      this.#diagnostics.push(
        this.#diagnostic(call, thread[0] as string, "send", {
          ruleId: "PERM024",
          receiverClasses: thread,
          method: "send",
          requiredAnyOf: ["SendMessagesInThreads"],
          confidence: "high",
          caveat:
            "Channel permission overwrites can change the bot's effective permission in a specific channel.",
        }),
      );
      this.#checkMessageOptions(call, thread[0] as string, "send");
      return;
    }
    // Mixed guild/DM/thread channel union: the requirement depends on
    // which channel this is at runtime.
    this.#diagnostics.push(
      this.#diagnostic(call, classes[0] as string, "send", {
        ruleId: "PERM023",
        receiverClasses: classes,
        method: "send",
        requiredAnyOf: ["SendMessages", "SendMessagesInThreads"],
        confidence: "medium",
        caveat:
          "Sending in a guild channel needs SendMessages and in a thread SendMessagesInThreads; sending in DMs needs neither. Channel permission overwrites can also change the effective permission.",
      }),
    );
    this.#checkMessageOptions(call, classes[0] as string, "send");
  }

  /**
   * Argument-sensitive permissions: a message payload with `embeds`
   * needs EmbedLinks and with `files` needs AttachFiles in guild
   * channels. Only statically visible, non-empty options are reported;
   * dynamic payloads stay unknown. Interaction responses are excluded
   * by the caller (they go through the interaction webhook).
   */
  #checkMessageOptions(
    call: ts.CallExpression,
    receiverClass: string,
    method: string,
  ): void {
    const options = this.#resolveObjectLiteral(call.arguments[0]);
    if (options === undefined) {
      return;
    }
    const present = new Set<string>();
    for (const property of options.properties) {
      if (
        ts.isPropertyAssignment(property) &&
        (property.name.getText() === "embeds" ||
          property.name.getText() === "files")
      ) {
        const value = this.#unwrap(property.initializer);
        if (ts.isArrayLiteralExpression(value) && value.elements.length === 0) {
          continue;
        }
        present.add(property.name.getText());
      } else if (
        ts.isShorthandPropertyAssignment(property) &&
        (property.name.text === "embeds" || property.name.text === "files")
      ) {
        present.add(property.name.text);
      }
    }
    if (present.has("embeds")) {
      this.#diagnostics.push(
        this.#diagnostic(call, receiverClass, method, {
          ruleId: "PERM028",
          receiverClasses: [receiverClass],
          method,
          requiredAnyOf: ["EmbedLinks"],
          confidence: "medium",
          caveat:
            "Sending embeds in a guild channel needs EmbedLinks; in DMs it does not. Channel permission overwrites can also change the effective permission.",
        }),
      );
    }
    if (present.has("files")) {
      this.#diagnostics.push(
        this.#diagnostic(call, receiverClass, method, {
          ruleId: "PERM029",
          receiverClasses: [receiverClass],
          method,
          requiredAnyOf: ["AttachFiles"],
          confidence: "medium",
          caveat:
            "Attaching files in a guild channel needs AttachFiles; in DMs it does not. Channel permission overwrites can also change the effective permission.",
        }),
      );
    }
  }

  #resolveObjectLiteral(
    expression: ts.Expression | undefined,
  ): ts.ObjectLiteralExpression | undefined {
    if (expression === undefined) {
      return undefined;
    }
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
        const initializer = this.#unwrap(declaration.initializer);
        if (ts.isObjectLiteralExpression(initializer)) {
          return initializer;
        }
      }
    }
    return undefined;
  }

  #checkThreadCreate(call: ts.CallExpression, receiverClasses: Set<string>): void {
    if (receiverClasses.has("GuildForumThreadManager")) {
      // Forum/media threads are created by sending a message.
      this.#diagnostics.push(
        this.#diagnostic(call, "GuildForumThreadManager", "create", {
          ruleId: "PERM023",
          receiverClasses: ["GuildForumThreadManager"],
          method: "create",
          requiredAnyOf: ["SendMessages"],
          confidence: "high",
          caveat:
            "Channel permission overwrites can change the bot's effective permission in a specific channel.",
        }),
      );
      return;
    }
    const options = call.arguments[0];
    let permission: string | undefined;
    if (options !== undefined && ts.isObjectLiteralExpression(this.#unwrap(options))) {
      for (const property of (this.#unwrap(options) as ts.ObjectLiteralExpression).properties) {
        if (
          ts.isPropertyAssignment(property) &&
          property.name.getText() === "type"
        ) {
          const text = property.initializer.getText();
          if (text.includes("PrivateThread")) {
            permission = "CreatePrivateThreads";
          } else if (
            text.includes("PublicThread") ||
            text.includes("AnnouncementThread")
          ) {
            permission = "CreatePublicThreads";
          }
        }
      }
    } else if (options === undefined) {
      permission = "CreatePublicThreads";
    }
    this.#diagnostics.push(
      this.#diagnostic(call, "ThreadManager", "create", {
        ruleId: "PERM022",
        receiverClasses: ["ThreadManager"],
        method: "create",
        requiredAnyOf:
          permission !== undefined
            ? [permission]
            : ["CreatePublicThreads", "CreatePrivateThreads"],
        confidence: permission !== undefined ? "high" : "medium",
        caveat:
          "Creating a thread in a forum or media channel instead needs SendMessages. Channel permission overwrites can also change the effective permission.",
      }),
    );
  }

  #diagnostic(
    call: ts.CallExpression,
    receiverClass: string,
    method: string,
    entry: PermissionRequirement,
  ): Diagnostic {
    const required = entry.requiredAnyOf;
    const limitations = [
      "Code-level requirement only — live roles and channel overwrites are not verified.",
    ];
    if (entry.caveat !== undefined) {
      limitations.push(entry.caveat);
    }
    return {
      ruleId: entry.ruleId,
      category: "permission",
      severity: "warning",
      confidence: entry.confidence,
      message:
        required.length === 1
          ? `Required bot permission: ${required[0]}`
          : `Required bot permission: one of ${required.join(", ")}`,
      location: this.#location(call),
      trigger: `${receiverClass}.${method}(...)`,
      evidence:
        `${receiverClass}.${method} requires ${required.join(" or ")}. ` +
        `Reference: ${PERMISSIONS_DOCS_URL}`,
      remediation:
        `Grant ${required.map((name) => `PermissionFlagsBits.${name}`).join(" or ")} ` +
        "to the bot's role or invite permissions, then verify its effective permissions in the guild.",
      limitation: limitations.join(" "),
    };
  }

  // ------------------------------------------------------------------
  // Receiver class resolution
  // ------------------------------------------------------------------

  #receiverClasses(
    expression: ts.Expression,
    visited: Set<string>,
  ): Set<string> {
    const fromType = this.#classesFromType(expression);
    if (fromType.size > 0) {
      return fromType;
    }
    return this.#classesFromSyntax(expression, visited);
  }

  #classesFromType(expression: ts.Expression): Set<string> {
    const classes = new Set<string>();
    let type: ts.Type;
    try {
      type = this.#checker.getTypeAtLocation(expression);
    } catch {
      return classes;
    }
    const constituents =
      type.isUnion() || type.isIntersection() ? type.types : [type];
    for (const constituent of constituents) {
      const symbol = constituent.getSymbol() ?? constituent.aliasSymbol;
      if (symbol === undefined) {
        continue;
      }
      const declarations = symbol.declarations ?? [];
      const isDiscordJs = declarations.some((declaration) =>
        declaration
          .getSourceFile()
          .fileName.split(/[\\/]/)
          .includes("discord.js"),
      );
      if (isDiscordJs) {
        classes.add(symbol.name);
      }
    }
    return classes;
  }

  #classesFromSyntax(
    expression: ts.Expression,
    visited: Set<string>,
  ): Set<string> {
    const unwrapped = this.#unwrap(expression);

    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (declaration === undefined) {
        return new Set();
      }
      const key = this.#nodeKey(declaration);
      if (visited.has(key)) {
        return new Set();
      }
      visited.add(key);
      const annotated = this.#classesFromAnnotation(declaration);
      if (annotated.size > 0) {
        return annotated;
      }
      if (
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        return this.#receiverClasses(declaration.initializer, visited);
      }
      if (ts.isBindingElement(declaration)) {
        // const { member } = interaction;
        const variable = declaration.parent.parent;
        if (
          ts.isVariableDeclaration(variable) &&
          variable.initializer !== undefined
        ) {
          const ownerClasses = this.#receiverClasses(
            variable.initializer,
            visited,
          );
          const propertyName = (
            declaration.propertyName ?? declaration.name
          ).getText();
          return this.#mapPropertyClasses(ownerClasses, propertyName);
        }
      }
      return new Set();
    }

    if (ts.isPropertyAccessExpression(unwrapped)) {
      const ownerClasses = this.#receiverClasses(
        unwrapped.expression,
        visited,
      );
      return this.#mapPropertyClasses(ownerClasses, unwrapped.name.text);
    }

    if (ts.isCallExpression(unwrapped)) {
      const callee = unwrapped.expression;
      if (ts.isPropertyAccessExpression(callee)) {
        // guild.members.cache.get(id) / guild.members.fetch(id)
        if (callee.name.text === "get" || callee.name.text === "fetch") {
          let ownerClasses = this.#receiverClasses(
            callee.expression,
            visited,
          );
          if (
            ts.isPropertyAccessExpression(callee.expression) &&
            callee.expression.name.text === "cache"
          ) {
            ownerClasses = this.#receiverClasses(
              callee.expression.expression,
              visited,
            );
          }
          const elements = new Set<string>();
          for (const ownerClass of ownerClasses) {
            const element = MANAGER_ELEMENT_CLASSES[ownerClass];
            if (element !== undefined) {
              elements.add(element);
            }
          }
          return elements;
        }
      }
      return new Set();
    }

    if (
      ts.isConditionalExpression(unwrapped) ||
      (ts.isBinaryExpression(unwrapped) &&
        (unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken))
    ) {
      const classes = this.#receiverClasses(
        ts.isConditionalExpression(unwrapped)
          ? unwrapped.whenTrue
          : unwrapped.left,
        visited,
      );
      for (const name of this.#receiverClasses(
        ts.isConditionalExpression(unwrapped)
          ? unwrapped.whenFalse
          : unwrapped.right,
        visited,
      )) {
        classes.add(name);
      }
      return classes;
    }

    return new Set();
  }

  #mapPropertyClasses(
    ownerClasses: Set<string>,
    propertyName: string,
  ): Set<string> {
    const mapped = new Set<string>();
    for (const ownerClass of ownerClasses) {
      const target = PROPERTY_CLASSES[`${ownerClass}.${propertyName}`];
      if (target !== undefined) {
        mapped.add(target);
      }
      for (const parent of CLASS_PARENTS[ownerClass] ?? []) {
        const parentTarget = PROPERTY_CLASSES[`${parent}.${propertyName}`];
        if (parentTarget !== undefined) {
          mapped.add(parentTarget);
        }
      }
    }
    return mapped;
  }

  /**
   * Explicit type annotation imported from discord.js, for projects
   * where discord.js types are not installed and the TypeChecker cannot
   * resolve the class itself.
   */
  #classesFromAnnotation(declaration: ts.Declaration): Set<string> {
    const classes = new Set<string>();
    const typeNode =
      (ts.isParameter(declaration) ||
        ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration)) &&
      declaration.type !== undefined
        ? declaration.type
        : undefined;
    if (typeNode === undefined) {
      return classes;
    }
    const visitType = (node: ts.TypeNode): void => {
      if (ts.isTypeReferenceNode(node)) {
        const name = node.typeName;
        if (ts.isIdentifier(name)) {
          const imported = this.#discordImportName(name);
          if (imported !== undefined && imported !== "namespace") {
            classes.add(imported);
          }
        } else if (
          ts.isQualifiedName(name) &&
          ts.isIdentifier(name.left) &&
          this.#discordImportName(name.left) === "namespace"
        ) {
          classes.add(name.right.text);
        }
      }
      node.forEachChild((child) => {
        if (ts.isTypeNode(child)) {
          visitType(child);
        }
      });
    };
    visitType(typeNode);
    return classes;
  }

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
    }
    return undefined;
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
        return this.#checker.getAliasedSymbol(symbol).declarations?.[0];
      } catch {
        return symbol.declarations?.[0];
      }
    }
    return symbol.declarations?.[0];
  }

  #unwrap(expression: ts.Expression): ts.Expression {
    let current = expression;
    for (;;) {
      if (
        ts.isParenthesizedExpression(current) ||
        ts.isAsExpression(current) ||
        ts.isSatisfiesExpression(current) ||
        ts.isTypeAssertionExpression(current) ||
        ts.isNonNullExpression(current) ||
        ts.isAwaitExpression(current)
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
