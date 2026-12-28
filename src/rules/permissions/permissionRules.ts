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
 * Permission call-site rules.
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
  "Guild.soundboardSounds": "GuildSoundboardSoundManager",
  "Guild.stageInstances": "StageInstanceManager",
  "TextChannel.messages": "GuildMessageManager",
  "NewsChannel.messages": "GuildMessageManager",
  "VoiceChannel.messages": "GuildMessageManager",
  "StageChannel.messages": "GuildMessageManager",
  "ThreadChannel.messages": "GuildMessageManager",
  "PublicThreadChannel.messages": "GuildMessageManager",
  "PrivateThreadChannel.messages": "GuildMessageManager",
  "DMChannel.messages": "DMMessageManager",
  "PartialDMChannel.messages": "DMMessageManager",
  "PartialGroupDMChannel.messages": "PartialGroupDMMessageManager",
  "Message.channel": "TextBasedChannel",
  "PartialMessage.channel": "TextBasedChannel",
  "Message.reactions": "ReactionManager",
  "MessageReaction.users": "ReactionUserManager",
  "StageChannel.stageInstance": "StageInstance",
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
  GuildMessageManager: "Message",
  DMMessageManager: "Message",
  AutoModerationRuleManager: "AutoModerationRule",
  GuildSoundboardSoundManager: "GuildSoundboardSound",
  StageInstanceManager: "StageInstance",
  ReactionManager: "MessageReaction",
  ReactionUserManager: "User",
  GuildInviteManager: "Invite",
  ThreadManager: "ThreadChannel",
  GuildTextThreadManager: "ThreadChannel",
  GuildForumThreadManager: "ThreadChannel",
};

type PayloadFieldState = "present" | "absent" | "unknown";
type PayloadFields = Record<"embeds" | "files", PayloadFieldState>;
type PayloadCallable =
  | ts.FunctionDeclaration
  | ts.MethodDeclaration
  | ts.ArrowFunction
  | ts.FunctionExpression;
interface PayloadSubstitution {
  expression: ts.Expression;
  context: PayloadContext;
}
type PayloadContext = ReadonlyMap<string, PayloadSubstitution>;

function absentPayloadFields(): PayloadFields {
  return { embeds: "absent", files: "absent" };
}

function unknownPayloadFields(): PayloadFields {
  return { embeds: "unknown", files: "unknown" };
}

function unionPayloadFieldStates(
  left: PayloadFieldState,
  right: PayloadFieldState,
): PayloadFieldState {
  if (left === "present" || right === "present") {
    return "present";
  }
  if (left === "absent" && right === "absent") {
    return "absent";
  }
  return "unknown";
}

function unionPayloadFields(
  left: PayloadFields,
  right: PayloadFields,
): PayloadFields {
  return {
    embeds: unionPayloadFieldStates(left.embeds, right.embeds),
    files: unionPayloadFieldStates(left.files, right.files),
  };
}

function isNestedFunctionBoundary(node: ts.Node): boolean {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isGetAccessorDeclaration(node) ||
    ts.isSetAccessorDeclaration(node) ||
    ts.isClassDeclaration(node) ||
    ts.isClassExpression(node)
  );
}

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
    if (
      !ts.isPropertyAccessExpression(callee) &&
      !ts.isElementAccessExpression(callee)
    ) {
      return;
    }
    const method = this.#memberName(callee);
    if (method === undefined || !KNOWN_METHODS.has(method)) {
      return;
    }
    const receiverClasses = this.#receiverClasses(callee.expression, new Set());
    if (receiverClasses.size === 0) {
      return;
    }
    // DM message operations need no guild permission and never imply
    // ViewChannel.
    if (
      [...receiverClasses].every(
        (name) =>
          name === "DMMessageManager" ||
          name === "PartialGroupDMMessageManager",
      )
    ) {
      return;
    }
    if (
      method === "edit" &&
      (receiverClasses.has("GuildMember") ||
        receiverClasses.has("PartialGuildMember"))
    ) {
      this.#checkMemberEdit(call, call.arguments[0]);
      return;
    }
    if (method === "edit" && receiverClasses.has("GuildMemberManager")) {
      this.#checkMemberEdit(call, call.arguments[1]);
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

  /**
   * GuildMember.edit is argument-sensitive: each option field maps to
   * a different permission. Only statically visible fields are
   * reported; a dynamic options object stays unknown.
   */
  #checkMemberEdit(
    call: ts.CallExpression,
    optionsArgument: ts.Expression | undefined,
  ): void {
    if (optionsArgument === undefined) {
      return;
    }
    const fields = this.#objectFieldNames(optionsArgument, new Set());
    if (fields === undefined) {
      return;
    }
    const fieldPermissions: Record<
      string,
      { ruleId: string; permission: string; confidence: "high" | "medium"; caveat: string }
    > = {
      nick: {
        ruleId: "PERM005",
        permission: "ManageNicknames",
        confidence: "medium",
        caveat:
          "Changing the bot's own nickname only needs ChangeNickname; changing another member's nickname needs ManageNicknames and is subject to role hierarchy.",
      },
      communicationDisabledUntil: {
        ruleId: "PERM001",
        permission: "ModerateMembers",
        confidence: "high",
        caveat:
          "Role hierarchy also applies: the bot can only act on members whose highest role is below the bot's highest role.",
      },
      roles: {
        ruleId: "PERM004",
        permission: "ManageRoles",
        confidence: "high",
        caveat:
          "Role hierarchy also applies: the bot can only grant or edit roles below its own highest role, and only grant permissions it has itself.",
      },
      channel: {
        ruleId: "PERM019",
        permission: "MoveMembers",
        confidence: "high",
        caveat:
          "Moving a member between voice channels needs MoveMembers in both channels.",
      },
      mute: {
        ruleId: "PERM017",
        permission: "MuteMembers",
        confidence: "high",
        caveat: "Server-muting a member needs MuteMembers.",
      },
      deaf: {
        ruleId: "PERM018",
        permission: "DeafenMembers",
        confidence: "high",
        caveat: "Server-deafening a member needs DeafenMembers.",
      },
    };
    for (const field of fields) {
      const entry = fieldPermissions[field];
      if (entry === undefined) {
        continue;
      }
      this.#diagnostics.push(
        this.#diagnostic(call, "GuildMember", "edit", {
          ruleId: entry.ruleId,
          receiverClasses: ["GuildMember"],
          method: "edit",
          requiredAnyOf: [entry.permission],
          confidence: entry.confidence,
          caveat: entry.caveat,
        }),
      );
    }
  }

  /** Statically visible field names of an options object, if any. */
  #objectFieldNames(
    expression: ts.Expression,
    visited: Set<string>,
  ): Set<string> | undefined {
    const unwrapped = this.#unwrap(expression);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      const fields = new Set<string>();
      for (const property of unwrapped.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.#objectFieldNames(property.expression, visited);
          if (spread !== undefined) {
            for (const field of spread) {
              fields.add(field);
            }
          }
          continue;
        }
        const name = this.#propertyName(property.name);
        if (name !== undefined) {
          fields.add(name);
        }
      }
      return fields;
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
          return this.#objectFieldNames(declaration.initializer, visited);
        }
      }
    }
    return undefined;
  }

  /** Statically visible property value expression of an options object. */
  #objectFieldValue(
    expression: ts.Expression | undefined,
    field: string,
    visited: Set<string>,
  ): ts.Expression | undefined {
    if (expression === undefined) {
      return undefined;
    }
    const unwrapped = this.#unwrap(expression);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      let value: ts.Expression | undefined;
      for (const property of unwrapped.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.#objectFieldValue(
            property.expression,
            field,
            visited,
          );
          if (spread !== undefined) {
            value = spread;
          }
          continue;
        }
        if (this.#propertyName(property.name) === field) {
          if (ts.isPropertyAssignment(property)) {
            value = property.initializer;
          } else if (ts.isShorthandPropertyAssignment(property)) {
            value = property.name;
          }
        }
      }
      return value;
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
          return this.#objectFieldValue(declaration.initializer, field, visited);
        }
      }
    }
    return undefined;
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
   * channels. Payloads built by statically resolvable local/imported
   * builder functions, object/class methods, spreads, variables, and
   * discord.js `MessagePayload` are followed. Dynamic payloads stay
   * unknown. Interaction responses are excluded by the caller (they go
   * through the interaction webhook).
   */
  #checkMessageOptions(
    call: ts.CallExpression,
    receiverClass: string,
    method: string,
  ): void {
    const present = this.#payloadFields(call.arguments[0], new Map(), new Set());
    if (present.embeds === "present") {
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
    if (present.files === "present") {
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

  #payloadFields(
    expression: ts.Expression | undefined,
    context: PayloadContext,
    visited: Set<string>,
  ): PayloadFields {
    if (expression === undefined) {
      return absentPayloadFields();
    }
    const unwrapped = this.#unwrap(expression);

    if (
      ts.isStringLiteral(unwrapped) ||
      ts.isNoSubstitutionTemplateLiteral(unwrapped) ||
      ts.isTemplateExpression(unwrapped)
    ) {
      return absentPayloadFields();
    }

    if (ts.isObjectLiteralExpression(unwrapped)) {
      const fields = absentPayloadFields();
      for (const property of unwrapped.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.#payloadFields(
            property.expression,
            context,
            visited,
          );
          fields.embeds = spread.embeds;
          fields.files = spread.files;
          continue;
        }
        const name = this.#propertyName(property.name);
        if (name === "embeds" || name === "files") {
          if (ts.isPropertyAssignment(property)) {
            fields[name] = this.#payloadFieldValueState(
              property.initializer,
              context,
              visited,
            );
          } else if (ts.isShorthandPropertyAssignment(property)) {
            fields[name] = this.#payloadFieldValueState(
              property.name,
              context,
              visited,
            );
          } else {
            fields[name] = "present";
          }
        } else if (name === undefined) {
          // A computed property could set either payload field.
          fields.embeds = "unknown";
          fields.files = "unknown";
        }
      }
      return fields;
    }

    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (declaration === undefined) {
        return unknownPayloadFields();
      }
      const substituted = context.get(this.#nodeKey(declaration));
      if (substituted !== undefined) {
        return this.#payloadFields(
          substituted.expression,
          substituted.context,
          visited,
        );
      }
      return this.#payloadFieldsFromDeclaration(declaration, context, visited);
    }

    if (ts.isPropertyAccessExpression(unwrapped)) {
      const declaration = this.#resolvePropertyDeclaration(unwrapped);
      if (declaration !== undefined) {
        return this.#payloadFieldsFromDeclaration(
          declaration,
          context,
          visited,
        );
      }
      return unknownPayloadFields();
    }

    if (ts.isCallExpression(unwrapped)) {
      if (this.#isMessagePayloadCreate(unwrapped)) {
        const fields = this.#payloadFields(
          unwrapped.arguments[1],
          context,
          visited,
        );
        if (unwrapped.arguments[2] !== undefined) {
          const extra = this.#payloadFields(
            unwrapped.arguments[2],
            context,
            visited,
          );
          fields.embeds = extra.embeds;
          fields.files = extra.files;
        }
        return fields;
      }
      const callable = this.#resolveCallable(unwrapped.expression, visited);
      if (callable === undefined) {
        return unknownPayloadFields();
      }
      return this.#payloadFieldsFromCallable(
        callable,
        unwrapped,
        context,
        visited,
      );
    }

    if (ts.isNewExpression(unwrapped)) {
      const callee = this.#unwrap(unwrapped.expression);
      if (
        ts.isIdentifier(callee) &&
        this.#discordImportName(callee) === "MessagePayload"
      ) {
        return this.#payloadFields(
          unwrapped.arguments?.[1],
          context,
          visited,
        );
      }
      return unknownPayloadFields();
    }

    if (ts.isConditionalExpression(unwrapped)) {
      return unionPayloadFields(
        this.#payloadFields(unwrapped.whenTrue, context, visited),
        this.#payloadFields(unwrapped.whenFalse, context, visited),
      );
    }

    if (
      ts.isBinaryExpression(unwrapped) &&
      (unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    ) {
      return unionPayloadFields(
        this.#payloadFields(unwrapped.left, context, visited),
        this.#payloadFields(unwrapped.right, context, visited),
      );
    }

    return unknownPayloadFields();
  }

  #payloadFieldsFromDeclaration(
    declaration: ts.Declaration,
    context: PayloadContext,
    visited: Set<string>,
  ): PayloadFields {
    const key = `payload:${this.#nodeKey(declaration)}`;
    if (visited.has(key)) {
      return unknownPayloadFields();
    }
    visited.add(key);
    try {
      if (
        ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration)
      ) {
        if (declaration.initializer === undefined) {
          return unknownPayloadFields();
        }
        let fields = this.#payloadFields(
          declaration.initializer,
          context,
          visited,
        );
        if (ts.isVariableDeclaration(declaration)) {
          fields = this.#applyPayloadMutations(
            declaration,
            fields,
            context,
            visited,
          );
        }
        return fields;
      }
      if (ts.isGetAccessorDeclaration(declaration)) {
        return this.#payloadFieldsFromFunctionBody(
          declaration,
          new Map(),
          visited,
        );
      }
      if (ts.isBindingElement(declaration)) {
        const variable = declaration.parent.parent;
        if (
          ts.isVariableDeclaration(variable) &&
          variable.initializer !== undefined
        ) {
          const owner = this.#unwrap(variable.initializer);
          const propertyName = this.#propertyName(
            declaration.propertyName ?? declaration.name,
          );
          if (propertyName !== undefined) {
            if (ts.isObjectLiteralExpression(owner)) {
              for (const property of owner.properties) {
                if (this.#propertyName(property.name) === propertyName) {
                  return this.#payloadFieldsFromDeclaration(
                    property,
                    context,
                    visited,
                  );
                }
              }
            }
            if (ts.isIdentifier(owner) || ts.isPropertyAccessExpression(owner)) {
              const ownerDeclaration = ts.isIdentifier(owner)
                ? this.#resolveDeclaration(owner)
                : this.#resolvePropertyDeclaration(owner);
              if (ownerDeclaration !== undefined) {
                const nested = this.#findPropertyDeclaration(
                  ownerDeclaration,
                  propertyName,
                  visited,
                );
                if (nested !== undefined) {
                  return this.#payloadFieldsFromDeclaration(
                    nested,
                    context,
                    visited,
                  );
                }
              }
            }
          }
        }
      }
      return unknownPayloadFields();
    } finally {
      visited.delete(key);
    }
  }

  /**
   * Apply `payload.embeds = [...]` mutations and `payload = {...}`
   * reassignments found in the declaration's file, in source order.
   * A reassignment replaces the initializer's fields, so a payload
   * reassigned without embeds does not report EmbedLinks.
   */
  #applyPayloadMutations(
    declaration: ts.VariableDeclaration,
    initial: PayloadFields,
    context: PayloadContext,
    visited: Set<string>,
  ): PayloadFields {
    interface Mutation {
      pos: number;
      apply: (fields: PayloadFields) => PayloadFields;
    }
    const mutations: Mutation[] = [];
    const visit = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind === ts.SyntaxKind.EqualsToken
      ) {
        if (
          ts.isIdentifier(node.left) &&
          this.#resolveDeclaration(node.left) === declaration
        ) {
          const right = node.right;
          mutations.push({
            pos: node.pos,
            apply: () => this.#payloadFields(right, context, visited),
          });
        } else if (
          (ts.isPropertyAccessExpression(node.left) ||
            ts.isElementAccessExpression(node.left)) &&
          ts.isIdentifier(this.#unwrap(node.left.expression)) &&
          this.#resolveDeclaration(
            this.#unwrap(node.left.expression) as ts.Identifier,
          ) === declaration
        ) {
          const field = this.#memberName(node.left);
          const right = node.right;
          if (field === "embeds" || field === "files") {
            mutations.push({
              pos: node.pos,
              apply: (fields) => ({
                ...fields,
                [field]: this.#payloadFieldValueState(right, context, visited),
              }),
            });
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(declaration.getSourceFile());
    let fields = initial;
    for (const mutation of mutations.sort((a, b) => a.pos - b.pos)) {
      fields = mutation.apply(fields);
    }
    return fields;
  }

  #payloadFieldsFromCallable(
    callable: PayloadCallable,
    call: ts.CallExpression,
    callerContext: PayloadContext,
    visited: Set<string>,
  ): PayloadFields {
    const key = `callable:${this.#nodeKey(callable)}`;
    if (visited.has(key)) {
      return unknownPayloadFields();
    }
    const context = new Map<string, PayloadSubstitution>();
    callable.parameters.forEach((parameter, index) => {
      const argument = call.arguments[index];
      if (argument !== undefined && ts.isIdentifier(parameter.name)) {
        const declaration = this.#resolveDeclaration(parameter.name) ?? parameter;
        context.set(this.#nodeKey(declaration), {
          expression: argument,
          context: callerContext,
        });
      }
    });
    visited.add(key);
    try {
      return this.#payloadFieldsFromFunctionBody(callable, context, visited);
    } finally {
      visited.delete(key);
    }
  }

  #payloadFieldsFromFunctionBody(
    callable: PayloadCallable | ts.GetAccessorDeclaration,
    context: PayloadContext,
    visited: Set<string>,
  ): PayloadFields {
    const body = callable.body;
    if (body === undefined) {
      return unknownPayloadFields();
    }
    if (!ts.isBlock(body)) {
      return this.#payloadFields(body, context, visited);
    }
    const returns: ts.Expression[] = [];
    const collect = (node: ts.Node): void => {
      if (node !== body && isNestedFunctionBoundary(node)) {
        return;
      }
      if (ts.isReturnStatement(node) && node.expression !== undefined) {
        returns.push(node.expression);
        return;
      }
      node.forEachChild(collect);
    };
    collect(body);
    if (returns.length === 0) {
      return unknownPayloadFields();
    }
    return returns
      .map((expression) => this.#payloadFields(expression, context, visited))
      .reduce(unionPayloadFields);
  }

  #payloadFieldValueState(
    expression: ts.Expression,
    context: PayloadContext,
    visited: Set<string>,
  ): PayloadFieldState {
    const unwrapped = this.#unwrap(expression);
    if (ts.isArrayLiteralExpression(unwrapped)) {
      return unwrapped.elements.length === 0 ? "absent" : "present";
    }
    if (
      unwrapped.kind === ts.SyntaxKind.NullKeyword ||
      (ts.isIdentifier(unwrapped) && unwrapped.text === "undefined")
    ) {
      return "absent";
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (declaration !== undefined) {
        const substituted = context.get(this.#nodeKey(declaration));
        if (substituted !== undefined) {
          return this.#payloadFieldValueState(
            substituted.expression,
            substituted.context,
            visited,
          );
        }
        if (
          ts.isVariableDeclaration(declaration) &&
          declaration.initializer !== undefined
        ) {
          const key = `field:${this.#nodeKey(declaration)}`;
          if (!visited.has(key)) {
            visited.add(key);
            try {
              return this.#payloadFieldValueState(
                declaration.initializer,
                context,
                visited,
              );
            } finally {
              visited.delete(key);
            }
          }
        }
      }
    }
    if (ts.isConditionalExpression(unwrapped)) {
      return unionPayloadFieldStates(
        this.#payloadFieldValueState(unwrapped.whenTrue, context, visited),
        this.#payloadFieldValueState(unwrapped.whenFalse, context, visited),
      );
    }
    // A non-empty-looking or dynamic value may populate the field; the
    // finding is medium confidence for this reason.
    return "present";
  }

  #resolveCallable(
    expression: ts.Expression,
    visited: Set<string>,
  ): PayloadCallable | undefined {
    const unwrapped = this.#unwrap(expression);
    if (
      ts.isArrowFunction(unwrapped) ||
      ts.isFunctionExpression(unwrapped)
    ) {
      return unwrapped;
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      return declaration === undefined
        ? undefined
        : this.#callableFromDeclaration(declaration, visited);
    }
    if (ts.isPropertyAccessExpression(unwrapped)) {
      const declaration = this.#resolvePropertyDeclaration(unwrapped);
      return declaration === undefined
        ? undefined
        : this.#callableFromDeclaration(declaration, visited);
    }
    return undefined;
  }

  #callableFromDeclaration(
    declaration: ts.Declaration,
    visited: Set<string>,
  ): PayloadCallable | undefined {
    if (
      ts.isFunctionDeclaration(declaration) ||
      ts.isMethodDeclaration(declaration)
    ) {
      return declaration;
    }
    const key = `callable-declaration:${this.#nodeKey(declaration)}`;
    if (visited.has(key)) {
      return undefined;
    }
    visited.add(key);
    try {
      if (
        ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration)
      ) {
        return declaration.initializer === undefined
          ? undefined
          : this.#resolveCallable(declaration.initializer, visited);
      }
      if (ts.isBindingElement(declaration)) {
        const variable = declaration.parent.parent;
        if (
          ts.isVariableDeclaration(variable) &&
          variable.initializer !== undefined
        ) {
          const owner = this.#unwrap(variable.initializer);
          const propertyName = this.#propertyName(
            declaration.propertyName ?? declaration.name,
          );
          if (propertyName !== undefined) {
            if (ts.isObjectLiteralExpression(owner)) {
              for (const property of owner.properties) {
                if (this.#propertyName(property.name) === propertyName) {
                  return this.#callableFromDeclaration(property, visited);
                }
              }
            }
            if (ts.isIdentifier(owner) || ts.isPropertyAccessExpression(owner)) {
              const ownerDeclaration = ts.isIdentifier(owner)
                ? this.#resolveDeclaration(owner)
                : this.#resolvePropertyDeclaration(owner);
              if (ownerDeclaration !== undefined) {
                const nested = this.#findPropertyDeclaration(
                  ownerDeclaration,
                  propertyName,
                  visited,
                );
                if (nested !== undefined) {
                  return this.#callableFromDeclaration(nested, visited);
                }
              }
            }
          }
        }
      }
      return undefined;
    } finally {
      visited.delete(key);
    }
  }

  #resolvePropertyDeclaration(
    expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  ): ts.Declaration | undefined {
    const nameNode = ts.isPropertyAccessExpression(expression)
      ? expression.name
      : expression.argumentExpression;
    const symbol = this.#checker.getSymbolAtLocation(nameNode);
    const declaration = symbol?.declarations?.find(
      (candidate) =>
        !candidate.getSourceFile().fileName.includes("node_modules"),
    );
    if (declaration !== undefined) {
      return declaration;
    }
    const memberName = this.#memberName(expression);
    if (memberName === undefined) {
      return undefined;
    }
    const owner = this.#unwrap(expression.expression);
    if (owner.kind === ts.SyntaxKind.ThisKeyword) {
      let current: ts.Node | undefined = expression.parent;
      while (current !== undefined) {
        if (ts.isClassDeclaration(current) || ts.isClassExpression(current)) {
          return current.members.find(
            (member) => this.#propertyName(member.name) === memberName,
          );
        }
        current = current.parent;
      }
      return undefined;
    }
    if (ts.isObjectLiteralExpression(owner)) {
      return owner.properties.find(
        (property) => this.#propertyName(property.name) === memberName,
      );
    }
    if (
      ts.isIdentifier(owner) ||
      ts.isPropertyAccessExpression(owner) ||
      ts.isElementAccessExpression(owner)
    ) {
      const ownerDeclaration = ts.isIdentifier(owner)
        ? this.#resolveDeclaration(owner)
        : this.#resolvePropertyDeclaration(owner);
      if (ownerDeclaration !== undefined) {
        return this.#findPropertyDeclaration(
          ownerDeclaration,
          memberName,
          new Set(),
        );
      }
    }
    return undefined;
  }

  #findPropertyDeclaration(
    declaration: ts.Declaration,
    propertyName: string,
    visited: Set<string>,
  ): ts.Declaration | undefined {
    const key = `property:${this.#nodeKey(declaration)}:${propertyName}`;
    if (visited.has(key)) {
      return undefined;
    }
    visited.add(key);
    try {
      if (
        ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration)
      ) {
        if (declaration.initializer === undefined) {
          return undefined;
        }
        const initializer = this.#unwrap(declaration.initializer);
        if (ts.isObjectLiteralExpression(initializer)) {
          return initializer.properties.find(
            (property) => this.#propertyName(property.name) === propertyName,
          );
        }
        if (ts.isClassExpression(initializer)) {
          return initializer.members.find(
            (member) => this.#propertyName(member.name) === propertyName,
          );
        }
        if (
          ts.isIdentifier(initializer) ||
          ts.isPropertyAccessExpression(initializer)
        ) {
          const nested = ts.isIdentifier(initializer)
            ? this.#resolveDeclaration(initializer)
            : this.#resolvePropertyDeclaration(initializer);
          return nested === undefined
            ? undefined
            : this.#findPropertyDeclaration(nested, propertyName, visited);
        }
      }
      if (ts.isClassDeclaration(declaration)) {
        return declaration.members.find(
          (member) => this.#propertyName(member.name) === propertyName,
        );
      }
      return undefined;
    } finally {
      visited.delete(key);
    }
  }

  #isMessagePayloadCreate(call: ts.CallExpression): boolean {
    const callee = this.#unwrap(call.expression);
    if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== "create") {
      return false;
    }
    const owner = this.#unwrap(callee.expression);
    return (
      ts.isIdentifier(owner) &&
      this.#discordImportName(owner) === "MessagePayload"
    );
  }

  #propertyName(name: ts.Node | undefined): string | undefined {
    if (
      name !== undefined &&
      (ts.isIdentifier(name) ||
        ts.isPrivateIdentifier(name) ||
        ts.isStringLiteral(name) ||
        ts.isNumericLiteral(name) ||
        ts.isNoSubstitutionTemplateLiteral(name))
    ) {
      return name.text;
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
      // The starter message payload is argument-sensitive too.
      const message = this.#objectFieldValue(
        call.arguments[0],
        "message",
        new Set(),
      );
      if (message !== undefined) {
        const present = this.#payloadFields(message, new Map(), new Set());
        if (present.embeds === "present") {
          this.#diagnostics.push(
            this.#diagnostic(call, "GuildForumThreadManager", "create", {
              ruleId: "PERM028",
              receiverClasses: ["GuildForumThreadManager"],
              method: "create",
              requiredAnyOf: ["EmbedLinks"],
              confidence: "medium",
              caveat:
                "Sending embeds in a guild channel needs EmbedLinks. Channel permission overwrites can also change the effective permission.",
            }),
          );
        }
        if (present.files === "present") {
          this.#diagnostics.push(
            this.#diagnostic(call, "GuildForumThreadManager", "create", {
              ruleId: "PERM029",
              receiverClasses: ["GuildForumThreadManager"],
              method: "create",
              requiredAnyOf: ["AttachFiles"],
              confidence: "medium",
              caveat:
                "Attaching files in a guild channel needs AttachFiles. Channel permission overwrites can also change the effective permission.",
            }),
          );
        }
      }
      return;
    }
    const options = call.arguments[0];
    let permission: string | undefined;
    const typeValue = this.#objectFieldValue(options, "type", new Set());
    if (typeValue !== undefined) {
      const unwrapped = this.#unwrap(typeValue);
      const text = unwrapped.getText();
      const numeric = ts.isNumericLiteral(unwrapped)
        ? Number(unwrapped.text.replace(/_/g, ""))
        : undefined;
      // ChannelType: AnnouncementThread = 10, PublicThread = 11,
      // PrivateThread = 12.
      if (text.includes("PrivateThread") || numeric === 12) {
        permission = "CreatePrivateThreads";
      } else if (
        text.includes("PublicThread") ||
        text.includes("AnnouncementThread") ||
        numeric === 11 ||
        numeric === 10
      ) {
        permission = "CreatePublicThreads";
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

    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      // Annotated property declaration: `private channel: TextChannel`
      // accessed as this.channel (annotation-only projects).
      const declaration = this.#resolvePropertyDeclaration(unwrapped);
      if (declaration !== undefined) {
        const annotated = this.#classesFromAnnotation(declaration);
        if (annotated.size > 0) {
          return annotated;
        }
      }
      const memberName = this.#memberName(unwrapped);
      if (memberName === undefined) {
        return new Set();
      }
      const ownerClasses = this.#receiverClasses(
        unwrapped.expression,
        visited,
      );
      return this.#mapPropertyClasses(ownerClasses, memberName);
    }

    if (ts.isCallExpression(unwrapped)) {
      // Annotated return type: `function getChannel(): TextChannel`.
      const callable = this.#resolveCallable(unwrapped.expression, visited);
      if (callable !== undefined && callable.type !== undefined) {
        const annotated = this.#classesFromTypeNode(callable.type);
        if (annotated.size > 0) {
          return annotated;
        }
      }
      const callee = unwrapped.expression;
      if (
        ts.isPropertyAccessExpression(callee) ||
        ts.isElementAccessExpression(callee)
      ) {
        // guild.members.cache.get(id) / guild.members.fetch(id)
        if (this.#memberName(callee) === "get" || this.#memberName(callee) === "fetch") {
          let ownerClasses = this.#receiverClasses(
            callee.expression,
            visited,
          );
          if (
            (ts.isPropertyAccessExpression(callee.expression) ||
              ts.isElementAccessExpression(callee.expression)) &&
            this.#memberName(callee.expression) === "cache"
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
    const typeNode =
      (ts.isParameter(declaration) ||
        ts.isVariableDeclaration(declaration) ||
        ts.isPropertyDeclaration(declaration) ||
        ts.isPropertyAssignment(declaration)) &&
      "type" in declaration &&
      declaration.type !== undefined
        ? (declaration.type as ts.TypeNode)
        : undefined;
    if (typeNode === undefined) {
      return new Set();
    }
    return this.#classesFromTypeNode(typeNode);
  }

  #classesFromTypeNode(typeNode: ts.TypeNode): Set<string> {
    const classes = new Set<string>();
    const visitType = (node: ts.TypeNode): void => {
      if (ts.isTypeReferenceNode(node)) {
        const name = node.typeName;
        if (ts.isIdentifier(name)) {
          if (name.text === "Promise" && node.typeArguments !== undefined) {
            for (const argument of node.typeArguments) {
              visitType(argument);
            }
            return;
          }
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
