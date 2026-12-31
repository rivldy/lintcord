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
  "BaseGuildTextChannel",
  "BaseGuildVoiceChannel",
]);
const THREAD_SENDERS = new Set([
  "ThreadChannel",
  "PublicThreadChannel",
  "PrivateThreadChannel",
]);
const DM_SENDERS = new Set([
  "DMChannel",
  "PartialDMChannel",
  "GroupDMChannel",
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

/**
 * State of one statically tracked object field.
 *
 * - `present`: the field is set to a value that counts (for message
 *   payloads, a non-empty or dynamic embeds/files value; for member
 *   edit options, any value other than `undefined`).
 * - `absent`: the field is explicitly set to a non-counting value
 *   (`embeds: []`, `roles: undefined`). Spreading such an object over
 *   an earlier value overwrites it.
 * - `missing`: the field is known not to be a key of the object at
 *   all. Spreading such an object does not touch an earlier value,
 *   because spread only copies keys that exist.
 * - `unknown`: the field may or may not be set (dynamic object).
 */
type FieldState = "present" | "absent" | "missing" | "unknown";
type PayloadFields = Record<"embeds" | "files", FieldState>;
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

/** One GuildMember.edit option field and whether it may be overwritten. */
interface MemberFieldInfo {
  state: FieldState;
  /**
   * A dynamic spread (or computed key) after the static field may
   * overwrite it with `undefined`, so the finding is not high
   * confidence even though the field is statically present.
   */
  downgraded: boolean;
}

/**
 * Statically tracked GuildMember.edit options. `dynamic` means the
 * object may carry further fields beyond the tracked ones (it came
 * from, or spreads, a dynamic options object); dynamic fields are
 * never reported on their own, but spreading a dynamic object over a
 * static field downgrades that field.
 */
interface MemberOptions {
  fields: Map<string, MemberFieldInfo>;
  dynamic: boolean;
}

const MEMBER_EDIT_FIELDS = [
  "nick",
  "communicationDisabledUntil",
  "roles",
  "channel",
  "mute",
  "deaf",
] as const;

/**
 * A method value traced back to a discord.js receiver: a direct
 * `receiver.method` access, a destructured or aliased binding
 * (`const { send } = text`, `const t = text.send`), or a `.bind(...)`
 * of either. `presetArgs` holds arguments fixed by `.bind(...)`.
 */
interface MethodBinding {
  method: string;
  receiverClasses: Set<string>;
  /** Expression the method was taken from, for `.call(thisArg)` checks. */
  receiverExpression?: ts.Expression;
  presetArgs: readonly (ts.Expression | undefined)[];
  /** True when `.bind(...)` already fixed the receiver. */
  bound: boolean;
}

/** A statically visible write to a tracked variable, in source order. */
interface VariableMutation {
  pos: number;
  /** Declaring-module writes sort before importing-module writes. */
  order: number;
  kind: "reassign" | "setField" | "deleteField" | "assignObject" | "unknown";
  /** Field name for setField/deleteField; undefined = computed/dynamic. */
  field?: string | undefined;
  /** Right-hand side for reassign/setField/assignObject. */
  value?: ts.Expression | undefined;
  /**
   * The write sits in a branch/loop that may not run before the use,
   * so its effect is unioned with the previous state instead of
   * replacing it.
   */
  conditional: boolean;
}

/** A statically visible write before use-site timing filtering (issue #13). */
interface RawWrite {
  node: ts.Node;
  kind: VariableMutation["kind"];
  /** Field name for setField/deleteField; undefined = computed/dynamic. */
  field?: string | undefined;
  /** Right-hand side for reassign/setField/assignObject. */
  value?: ts.Expression | undefined;
  forceConditional: boolean;
}

/**
 * Cap on nested payload/member-options evaluations (issue #13).
 * Pathological nesting beyond the cap is reported as unknown — the
 * existing conservative fallback — instead of risking a stack
 * overflow. Realistic code stays far below the cap, so findings are
 * unaffected.
 */
const MAX_OPTIONS_DEPTH = 256;

function missingPayloadFields(): PayloadFields {
  return { embeds: "missing", files: "missing" };
}

function unknownPayloadFields(): PayloadFields {
  return { embeds: "unknown", files: "unknown" };
}

function unionFieldStates(left: FieldState, right: FieldState): FieldState {
  if (left === "present" || right === "present") {
    return "present";
  }
  if (left === right) {
    return left;
  }
  // absent|missing: one branch explicitly clears the field and the
  // other does not carry the key, so spreading the result over an
  // earlier value may or may not clear it — unknown, conservatively.
  return "unknown";
}

/**
 * Spread merge for one field: a spread object that is known not to
 * carry the key (`missing`) leaves the earlier value untouched; any
 * other state (including `unknown` from a dynamic spread) overwrites.
 */
function spreadFieldState(
  earlier: FieldState,
  spread: FieldState,
): FieldState {
  return spread === "missing" ? earlier : spread;
}

function unionPayloadFields(
  left: PayloadFields,
  right: PayloadFields,
): PayloadFields {
  return {
    embeds: unionFieldStates(left.embeds, right.embeds),
    files: unionFieldStates(left.files, right.files),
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

  /**
   * Per-scan caches (issue #13): a scan re-queries the same nodes many
   * times (every send site re-walks the file for variable mutations,
   * every receiver re-resolves its type), and the payload/member
   * evaluators re-enter the same declarations through duplicated
   * branches. All caches are keyed by deterministic per-scan node keys
   * or instance identity, so results never leak across scans.
   */
  readonly #declarationCache = new Map<string, ts.Declaration | undefined>();
  readonly #propertyDeclarationCache = new Map<
    string,
    ts.Declaration | undefined
  >();
  readonly #discordNameCache = new Map<string, string | undefined>();
  readonly #typeClassesCache = new Map<string, Set<string>>();
  readonly #functionReturnsCache = new Map<string, ts.Expression[]>();
  readonly #rawWritesCache = new Map<
    ts.SourceFile,
    Map<ts.Declaration, RawWrite[]>
  >();
  readonly #mutationsCache = new Map<string, VariableMutation[]>();
  readonly #payloadMemo = new Map<string, PayloadFields>();
  readonly #memberMemo = new Map<string, MemberOptions>();
  readonly #contextIds = new WeakMap<object, number>();
  #nextContextId = 0;
  /**
   * Cycle-guard hits since the last memo checkpoint. A memoized result
   * computed while a guard fired depends on the caller's in-progress
   * state and is therefore not cached.
   */
  #guardHits = 0;
  /** Nesting depth of the current payload/member-options evaluation. */
  #optionsDepth = 0;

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
    const target = this.#resolveCallTarget(call);
    if (target === undefined) {
      return;
    }
    const { method, receiverClasses, args } = target;
    if (!KNOWN_METHODS.has(method) || receiverClasses.size === 0) {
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
      this.#checkMemberEdit(call, args[0]);
      return;
    }
    if (method === "edit" && receiverClasses.has("GuildMemberManager")) {
      this.#checkMemberEdit(call, args[1]);
      return;
    }

    if (method === "send") {
      this.#checkSend(call, receiverClasses, args);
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
      this.#checkMessageOptions(call, "Message", "reply", args);
      return;
    }
    if (method === "edit" && receiverClasses.has("Message")) {
      this.#checkMessageOptions(call, "Message", "edit", args);
      return;
    }
    if (
      method === "create" &&
      (receiverClasses.has("ThreadManager") ||
        receiverClasses.has("GuildTextThreadManager") ||
        receiverClasses.has("GuildForumThreadManager"))
    ) {
      this.#checkThreadCreate(call, receiverClasses, args);
      return;
    }

    const matched = new Map<
      string,
      { entry: PermissionRequirement; receiverClass: string }
    >();
    for (const receiverClass of receiverClasses) {
      for (const candidate of [
        receiverClass,
        ...(CLASS_PARENTS[receiverClass] ?? []),
      ]) {
        for (const entry of requirementsFor(candidate, method)) {
          if (!matched.has(entry.ruleId)) {
            matched.set(entry.ruleId, { entry, receiverClass });
          }
        }
      }
    }
    for (const { entry, receiverClass } of matched.values()) {
      this.#diagnostics.push(
        this.#diagnostic(call, receiverClass, method, entry),
      );
    }
  }

  /**
   * Resolve a call to the discord.js method it invokes, however the
   * method value reached the call site: directly (`text.send(...)`),
   * through a destructured/aliased binding (`const { send } = text;
   * send(...)`, `const t = text.send; t.call(text, ...)`), or through
   * `.bind(...)`. Returns undefined when the method's origin is not
   * statically certain — an unknown receiver, a reassigned alias, or
   * a `.call(thisArg)` whose receiver cannot be identified.
   */
  #resolveCallTarget(call: ts.CallExpression):
    | {
        method: string;
        receiverClasses: Set<string>;
        args: readonly (ts.Expression | undefined)[];
      }
    | undefined {
    const callee = this.#unwrap(call.expression);
    if (
      ts.isPropertyAccessExpression(callee) ||
      ts.isElementAccessExpression(callee)
    ) {
      const member = this.#memberName(callee);
      if (member === "call" || member === "apply") {
        const binding = this.#resolveMethodBinding(
          callee.expression,
          new Set(),
        );
        if (binding === undefined || !KNOWN_METHODS.has(binding.method)) {
          return undefined;
        }
        const receiverClasses = this.#resolveThisArg(
          binding,
          call.arguments[0],
        );
        if (receiverClasses === undefined) {
          return undefined;
        }
        const rest =
          member === "call"
            ? [...call.arguments.slice(1)]
            : this.#applyArguments(call.arguments[1]);
        return {
          method: binding.method,
          receiverClasses,
          args: [...binding.presetArgs, ...rest],
        };
      }
      if (member === undefined || !KNOWN_METHODS.has(member)) {
        return undefined;
      }
      const binding = this.#resolveMethodBinding(callee, new Set());
      if (binding === undefined) {
        return undefined;
      }
      return {
        method: binding.method,
        receiverClasses: binding.receiverClasses,
        args: [...binding.presetArgs, ...call.arguments],
      };
    }
    if (ts.isIdentifier(callee) || ts.isCallExpression(callee)) {
      // Bare aliased/destructured method, or an inline `.bind(...)`.
      const binding = this.#resolveMethodBinding(callee, new Set());
      if (binding === undefined || !KNOWN_METHODS.has(binding.method)) {
        return undefined;
      }
      return {
        method: binding.method,
        receiverClasses: binding.receiverClasses,
        args: [...binding.presetArgs, ...call.arguments],
      };
    }
    return undefined;
  }

  /** Argument list of a `.apply(thisArg, args)` call, if visible. */
  #applyArguments(
    expression: ts.Expression | undefined,
  ): (ts.Expression | undefined)[] {
    if (expression === undefined) {
      return [];
    }
    const unwrapped = this.#unwrap(expression);
    if (ts.isArrayLiteralExpression(unwrapped)) {
      const args: (ts.Expression | undefined)[] = [];
      for (const element of unwrapped.elements) {
        if (ts.isSpreadElement(element)) {
          args.push(undefined);
          break;
        }
        args.push(element);
      }
      return args;
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        return this.#applyArguments(declaration.initializer);
      }
    }
    return [undefined];
  }

  /**
   * Receiver classes for a `.call(thisArg, ...)` / `.bind(thisArg, ...)`
   * invocation. The explicit receiver decides the permission, so a
   * method extracted from a guild channel but called on a DM channel
   * reports no guild permission. When the receiver expression itself
   * cannot be classified, it must be provably the object the method
   * was taken from; otherwise the origin is not certain.
   */
  #resolveThisArg(
    binding: MethodBinding,
    thisArg: ts.Expression | undefined,
  ): Set<string> | undefined {
    if (binding.bound) {
      return binding.receiverClasses;
    }
    if (thisArg === undefined) {
      return undefined;
    }
    const unwrapped = this.#unwrap(thisArg);
    if (
      unwrapped.kind === ts.SyntaxKind.NullKeyword ||
      ts.isVoidExpression(unwrapped) ||
      (ts.isIdentifier(unwrapped) && unwrapped.text === "undefined")
    ) {
      return undefined;
    }
    const classes = this.#receiverClasses(thisArg, new Set());
    if (classes.size > 0) {
      return classes;
    }
    if (
      binding.receiverExpression !== undefined &&
      this.#sameReceiverExpression(binding.receiverExpression, thisArg)
    ) {
      return binding.receiverClasses;
    }
    return undefined;
  }

  #sameReceiverExpression(
    left: ts.Expression,
    right: ts.Expression,
  ): boolean {
    const a = this.#unwrap(left);
    const b = this.#unwrap(right);
    if (a.kind === ts.SyntaxKind.ThisKeyword) {
      return b.kind === ts.SyntaxKind.ThisKeyword;
    }
    if (ts.isIdentifier(a) && ts.isIdentifier(b)) {
      const declaration = this.#resolveDeclaration(a);
      return (
        declaration !== undefined &&
        declaration === this.#resolveDeclaration(b)
      );
    }
    if (
      (ts.isPropertyAccessExpression(a) ||
        ts.isElementAccessExpression(a)) &&
      (ts.isPropertyAccessExpression(b) || ts.isElementAccessExpression(b))
    ) {
      const name = this.#memberName(a);
      return (
        name !== undefined &&
        name === this.#memberName(b) &&
        this.#sameReceiverExpression(a.expression, b.expression)
      );
    }
    return false;
  }

  /** Whether any of these classes has a catalogue/special rule for the method. */
  #methodRelevantToClasses(
    method: string,
    classes: Set<string>,
  ): boolean {
    for (const receiverClass of classes) {
      if (method === "send") {
        if (
          GUILD_TEXT_SENDERS.has(receiverClass) ||
          THREAD_SENDERS.has(receiverClass) ||
          DM_SENDERS.has(receiverClass) ||
          receiverClass === "TextBasedChannel" ||
          receiverClass === "GuildTextBasedChannel" ||
          receiverClass === "SendableChannels"
        ) {
          return true;
        }
      }
      if (method === "reply" && receiverClass === "Message") {
        return true;
      }
      if (
        method === "edit" &&
        (receiverClass === "GuildMember" ||
          receiverClass === "PartialGuildMember" ||
          receiverClass === "GuildMemberManager" ||
          receiverClass === "Message")
      ) {
        return true;
      }
      if (
        method === "create" &&
        (receiverClass === "ThreadManager" ||
          receiverClass === "GuildTextThreadManager" ||
          receiverClass === "GuildForumThreadManager")
      ) {
        return true;
      }
      for (const candidate of [
        receiverClass,
        ...(CLASS_PARENTS[receiverClass] ?? []),
      ]) {
        if (requirementsFor(candidate, method).length > 0) {
          return true;
        }
      }
    }
    return false;
  }

  /**
   * Trace a method value back to its receiver. The expression node
   * itself is the reference point for reassignment timing: an alias
   * reassigned (or possibly reassigned) before this occurrence does
   * not have a certain origin.
   */
  #resolveMethodBinding(
    expression: ts.Expression,
    visited: Set<string>,
  ): MethodBinding | undefined {
    const unwrapped = this.#unwrap(expression);

    if (
      ts.isConditionalExpression(unwrapped) ||
      (ts.isBinaryExpression(unwrapped) &&
        (unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
          unwrapped.operatorToken.kind ===
            ts.SyntaxKind.QuestionQuestionToken))
    ) {
      const left = this.#resolveMethodBinding(
        ts.isConditionalExpression(unwrapped)
          ? unwrapped.whenTrue
          : unwrapped.left,
        visited,
      );
      const right = this.#resolveMethodBinding(
        ts.isConditionalExpression(unwrapped)
          ? unwrapped.whenFalse
          : unwrapped.right,
        visited,
      );
      if (
        left === undefined ||
        right === undefined ||
        left.method !== right.method ||
        left.bound !== right.bound ||
        left.presetArgs.length !== 0 ||
        right.presetArgs.length !== 0
      ) {
        return undefined;
      }
      return {
        method: left.method,
        receiverClasses: new Set([
          ...left.receiverClasses,
          ...right.receiverClasses,
        ]),
        presetArgs: [],
        bound: left.bound,
      };
    }

    if (ts.isCallExpression(unwrapped)) {
      // `receiver.method.bind(receiver, ...preset)`
      const callee = this.#unwrap(unwrapped.expression);
      if (
        (!ts.isPropertyAccessExpression(callee) &&
          !ts.isElementAccessExpression(callee)) ||
        this.#memberName(callee) !== "bind"
      ) {
        return undefined;
      }
      const base = this.#resolveMethodBinding(callee.expression, visited);
      if (base === undefined) {
        return undefined;
      }
      const receiverClasses = this.#resolveThisArg(
        base,
        unwrapped.arguments[0],
      );
      if (receiverClasses === undefined) {
        return undefined;
      }
      const thisArg = unwrapped.arguments[0];
      return {
        method: base.method,
        receiverClasses,
        ...(thisArg !== undefined ? { receiverExpression: thisArg } : {}),
        presetArgs: [...base.presetArgs, ...unwrapped.arguments.slice(1)],
        bound: true,
      };
    }

    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      const method = this.#memberName(unwrapped);
      if (method === undefined) {
        return undefined;
      }
      const receiverClasses = this.#receiverClasses(
        unwrapped.expression,
        new Set(),
      );
      if (
        receiverClasses.size > 0 &&
        this.#methodRelevantToClasses(method, receiverClasses)
      ) {
        return {
          method,
          receiverClasses,
          receiverExpression: unwrapped.expression,
          presetArgs: [],
          bound: false,
        };
      }
      // A property holding an extracted method:
      // `const handlers = { send: text.send }; handlers.send(...)`.
      const declaration = this.#resolvePropertyDeclaration(unwrapped);
      if (declaration !== undefined) {
        const key = `method-binding:${this.#nodeKey(declaration)}`;
        if (!visited.has(key)) {
          visited.add(key);
          try {
            const initializer = this.#declarationInitializer(declaration);
            if (initializer !== undefined) {
              const aliased = this.#resolveMethodBinding(
                initializer,
                visited,
              );
              if (aliased !== undefined) {
                return aliased;
              }
            }
          } finally {
            visited.delete(key);
          }
        } else {
          this.#guardHits += 1;
        }
      }
      if (receiverClasses.size === 0) {
        return undefined;
      }
      return {
        method,
        receiverClasses,
        receiverExpression: unwrapped.expression,
        presetArgs: [],
        bound: false,
      };
    }

    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (declaration === undefined) {
        return undefined;
      }
      const key = `method-binding:${this.#nodeKey(declaration)}:${unwrapped.pos}`;
      if (visited.has(key)) {
        this.#guardHits += 1;
        return undefined;
      }
      if (
        !ts.isVariableDeclaration(declaration) &&
        !ts.isBindingElement(declaration) &&
        !ts.isParameter(declaration)
      ) {
        return undefined;
      }
      visited.add(key);
      try {
        const assignment = this.#latestAssignment(declaration, unwrapped);
        if (assignment.kind === "uncertain") {
          return undefined;
        }
        if (assignment.kind === "value") {
          return this.#resolveMethodBinding(assignment.value, visited);
        }
        if (ts.isBindingElement(declaration)) {
          if (declaration.initializer !== undefined) {
            // `const { send = fallback } = text` may not be text.send.
            return undefined;
          }
          const method = this.#propertyName(
            declaration.propertyName ?? declaration.name,
          );
          if (method === undefined) {
            return undefined;
          }
          const receiverClasses = this.#bindingOwnerClasses(declaration);
          if (
            receiverClasses.size > 0 &&
            this.#methodRelevantToClasses(method, receiverClasses)
          ) {
            const owner = this.#bindingOwnerExpression(declaration);
            return {
              method,
              receiverClasses,
              ...(owner !== undefined
                ? { receiverExpression: owner }
                : {}),
              presetArgs: [],
              bound: false,
            };
          }
          // `const { send } = handlers` where handlers.send is itself
          // an extracted method.
          const owner = this.#bindingOwnerExpression(declaration);
          if (owner !== undefined) {
            const propertyDeclaration =
              this.#findOwnerPropertyDeclaration(owner, method);
            const initializer =
              propertyDeclaration === undefined
                ? undefined
                : this.#declarationInitializer(propertyDeclaration);
            if (initializer !== undefined) {
              return this.#resolveMethodBinding(initializer, visited);
            }
          }
          return undefined;
        }
        if (ts.isVariableDeclaration(declaration)) {
          const fromInitializer =
            declaration.initializer === undefined
              ? undefined
              : this.#resolveMethodBinding(declaration.initializer, visited);
          return fromInitializer ?? this.#methodBindingFromAnnotation(declaration);
        }
        if (ts.isParameter(declaration)) {
          return this.#methodBindingFromAnnotation(declaration);
        }
        return undefined;
      } finally {
        visited.delete(key);
      }
    }

    return undefined;
  }

  /**
   * Method binding from an explicit annotation:
   * `send: TextChannel["send"]` or `send: typeof text.send`.
   */
  #methodBindingFromAnnotation(
    declaration: ts.VariableDeclaration | ts.ParameterDeclaration,
  ): MethodBinding | undefined {
    const typeNode = declaration.type;
    if (typeNode === undefined) {
      return undefined;
    }
    if (ts.isIndexedAccessTypeNode(typeNode)) {
      const index = typeNode.indexType;
      if (
        ts.isLiteralTypeNode(index) &&
        (ts.isStringLiteral(index.literal) ||
          ts.isNoSubstitutionTemplateLiteral(index.literal))
      ) {
        const receiverClasses = this.#classesFromTypeNode(typeNode.objectType);
        if (receiverClasses.size > 0) {
          return {
            method: index.literal.text,
            receiverClasses,
            presetArgs: [],
            bound: false,
          };
        }
      }
      return undefined;
    }
    if (
      ts.isTypeQueryNode(typeNode) &&
      ts.isQualifiedName(typeNode.exprName)
    ) {
      const receiver = typeNode.exprName.left;
      const receiverClasses = ts.isIdentifier(receiver)
        ? this.#receiverClasses(receiver, new Set())
        : new Set<string>();
      if (receiverClasses.size > 0) {
        return {
          method: typeNode.exprName.right.text,
          receiverClasses,
          ...(ts.isIdentifier(receiver)
            ? { receiverExpression: receiver }
            : {}),
          presetArgs: [],
          bound: false,
        };
      }
    }
    return undefined;
  }

  #declarationInitializer(
    declaration: ts.Declaration,
  ): ts.Expression | undefined {
    if (
      ts.isVariableDeclaration(declaration) ||
      ts.isPropertyDeclaration(declaration) ||
      ts.isPropertyAssignment(declaration) ||
      ts.isParameter(declaration)
    ) {
      return declaration.initializer;
    }
    if (ts.isShorthandPropertyAssignment(declaration)) {
      return declaration.name;
    }
    return undefined;
  }

  /** Expression a destructured binding was taken from, if a variable/parameter. */
  #bindingOwnerExpression(
    declaration: ts.BindingElement,
  ): ts.Expression | undefined {
    const pattern = declaration.parent;
    const owner = pattern.parent;
    if (
      (ts.isVariableDeclaration(owner) || ts.isParameter(owner)) &&
      owner.initializer !== undefined
    ) {
      return owner.initializer;
    }
    return undefined;
  }

  /** Receiver classes of the object a destructured binding came from. */
  #bindingOwnerClasses(declaration: ts.BindingElement): Set<string> {
    const pattern = declaration.parent;
    const owner = pattern.parent;
    if (ts.isVariableDeclaration(owner) || ts.isParameter(owner)) {
      const annotated = this.#classesFromAnnotation(owner);
      if (annotated.size > 0) {
        return annotated;
      }
      return owner.initializer === undefined
        ? new Set()
        : this.#receiverClasses(owner.initializer, new Set());
    }
    if (ts.isBindingElement(owner)) {
      // `const { member: { timeout } } = interaction`
      const propertyName = this.#propertyName(
        owner.propertyName ?? owner.name,
      );
      if (propertyName === undefined) {
        return new Set();
      }
      return this.#mapPropertyClasses(
        this.#bindingOwnerClasses(owner),
        propertyName,
      );
    }
    return new Set();
  }

  #findOwnerPropertyDeclaration(
    owner: ts.Expression,
    method: string,
  ): ts.Declaration | undefined {
    const unwrapped = this.#unwrap(owner);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      return unwrapped.properties.find(
        (property) => this.#propertyName(property.name) === method,
      );
    }
    if (
      ts.isIdentifier(unwrapped) ||
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      const ownerDeclaration = ts.isIdentifier(unwrapped)
        ? this.#resolveDeclaration(unwrapped)
        : this.#resolvePropertyDeclaration(unwrapped);
      if (ownerDeclaration !== undefined) {
        return this.#findPropertyDeclaration(
          ownerDeclaration,
          method,
          new Set(),
        );
      }
    }
    return undefined;
  }

  /**
   * Latest unconditional assignment to a variable before a use, for
   * deciding whether an aliased method still has its original origin.
   * Assignments in other functions, in branches, or in a loop shared
   * with the use make the origin uncertain.
   */
  #latestAssignment(
    declaration: ts.Declaration,
    use: ts.Node,
  ):
    | { kind: "none" }
    | { kind: "value"; value: ts.Expression }
    | { kind: "uncertain" } {
    const nameNode = (
      "name" in declaration ? declaration.name : undefined
    ) as ts.Node | undefined;
    if (nameNode === undefined || !ts.isIdentifier(nameNode)) {
      return { kind: "uncertain" };
    }
    const name = nameNode.text;
    // A const binding cannot be reassigned, so its origin is the
    // initializer/destructuring itself; no scan needed.
    const declarationList = ts.isVariableDeclaration(declaration)
      ? declaration.parent
      : ts.isBindingElement(declaration) &&
          ts.isVariableDeclaration(declaration.parent.parent)
        ? declaration.parent.parent.parent
        : undefined;
    if (
      declarationList !== undefined &&
      ts.isVariableDeclarationList(declarationList) &&
      (declarationList.flags & ts.NodeFlags.Const) !== 0
    ) {
      return { kind: "none" };
    }
    if (declaration.getSourceFile() !== use.getSourceFile()) {
      // An imported let alias may have been reassigned in its own
      // module; only the const case above has a certain origin.
      return { kind: "uncertain" };
    }
    let latest: ts.Expression | undefined;
    let latestPos = -1;
    let uncertain = false;
    const visit = (node: ts.Node): void => {
      if (uncertain) {
        return;
      }
      let assigned: ts.Node | undefined;
      let value: ts.Expression | undefined;
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        assigned = node.left;
        if (node.operatorToken.kind === ts.SyntaxKind.EqualsToken) {
          value = node.right;
        }
      } else if (
        (ts.isPrefixUnaryExpression(node) ||
          ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken)
      ) {
        assigned = node.operand;
      }
      if (assigned !== undefined) {
        const targets = this.#assignmentTargets(assigned, name, declaration);
        if (targets) {
          const scope = this.#enclosingScope(node);
          const inFlowScope =
            scope === undefined || this.#isAncestor(scope, use);
          if (!inFlowScope) {
            // A write inside another function may run before the use.
            uncertain = true;
            return;
          }
          if (node.pos < use.pos) {
            if (
              value === undefined ||
              !ts.isIdentifier(assigned) ||
              this.#isConditionalWrite(node, use)
            ) {
              uncertain = true;
              return;
            }
            if (node.pos > latestPos) {
              latestPos = node.pos;
              latest = value;
            }
          } else if (
            this.#sharesLoop(node, use) ||
            scope !== this.#enclosingScope(use)
          ) {
            // A later write in the same loop changes the next
            // iteration, and a later write in an enclosing scope may
            // run before this deferred use is invoked.
            uncertain = true;
            return;
          }
        }
      }
      node.forEachChild(visit);
    };
    visit(use.getSourceFile());
    if (uncertain) {
      return { kind: "uncertain" };
    }
    return latest === undefined
      ? { kind: "none" }
      : { kind: "value", value: latest };
  }

  /** Whether an assignment target writes the given declaration. */
  #assignmentTargets(
    target: ts.Node,
    name: string,
    declaration: ts.Declaration,
  ): boolean {
    if (ts.isIdentifier(target)) {
      return (
        target.text === name &&
        this.#resolveDeclaration(target) === declaration
      );
    }
    let found = false;
    const visit = (node: ts.Node): void => {
      if (
        ts.isIdentifier(node) &&
        node.text === name &&
        this.#resolveDeclaration(node) === declaration
      ) {
        found = true;
        return;
      }
      node.forEachChild(visit);
    };
    visit(target);
    return found;
  }

  /** Nearest function-like (or static block) containing a node. */
  #enclosingScope(node: ts.Node): ts.Node | undefined {
    let current: ts.Node | undefined = node.parent;
    while (current !== undefined) {
      if (
        ts.isFunctionDeclaration(current) ||
        ts.isFunctionExpression(current) ||
        ts.isArrowFunction(current) ||
        ts.isMethodDeclaration(current) ||
        ts.isGetAccessorDeclaration(current) ||
        ts.isSetAccessorDeclaration(current) ||
        ts.isConstructorDeclaration(current) ||
        ts.isClassStaticBlockDeclaration(current)
      ) {
        return current;
      }
      current = current.parent;
    }
    return undefined;
  }

  #isAncestor(ancestor: ts.Node, node: ts.Node): boolean {
    let current: ts.Node | undefined = node;
    while (current !== undefined) {
      if (current === ancestor) {
        return true;
      }
      current = current.parent;
    }
    return false;
  }

  #sharesLoop(left: ts.Node, right: ts.Node): boolean {
    let current: ts.Node | undefined = left.parent;
    while (current !== undefined) {
      if (
        (ts.isForStatement(current) ||
          ts.isForInStatement(current) ||
          ts.isForOfStatement(current) ||
          ts.isWhileStatement(current) ||
          ts.isDoStatement(current)) &&
        this.#isAncestor(current, right)
      ) {
        return true;
      }
      current = current.parent;
    }
    return false;
  }

  /**
   * Whether a write may not have run by the time the use executes:
   * it sits in a branch, loop body, switch case, catch block, or
   * short-circuit side that does not also contain the use. A write
   * and use in the same branch, write first, is unconditional.
   */
  #isConditionalWrite(write: ts.Node, use: ts.Node): boolean {
    // Walk from the write up to (but not past) the use's scope,
    // checking each branching ancestor.
    let child: ts.Node = write;
    let current: ts.Node | undefined = write.parent;
    const useScope = this.#enclosingScope(use);
    while (current !== undefined) {
      const branch = this.#branchChild(current, child);
      if (branch !== undefined && !this.#isAncestor(branch, use)) {
        return true;
      }
      if (current === useScope) {
        break;
      }
      child = current;
      current = current.parent;
    }
    return false;
  }

  /**
   * If `child` sits in a conditionally executed part of `parent`,
   * return that part; otherwise undefined.
   */
  #branchChild(parent: ts.Node, child: ts.Node): ts.Node | undefined {
    if (ts.isIfStatement(parent)) {
      if (child === parent.thenStatement || child === parent.elseStatement) {
        return child;
      }
      return undefined;
    }
    if (
      ts.isForStatement(parent) ||
      ts.isForInStatement(parent) ||
      ts.isForOfStatement(parent) ||
      ts.isWhileStatement(parent) ||
      ts.isDoStatement(parent)
    ) {
      return child === parent.statement ? child : undefined;
    }
    if (ts.isConditionalExpression(parent)) {
      return child === parent.whenTrue || child === parent.whenFalse
        ? child
        : undefined;
    }
    if (
      ts.isBinaryExpression(parent) &&
      (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
        parent.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        parent.operatorToken.kind ===
          ts.SyntaxKind.QuestionQuestionToken)
    ) {
      return child === parent.right ? child : undefined;
    }
    if (ts.isCaseClause(parent) || ts.isDefaultClause(parent)) {
      return parent;
    }
    if (ts.isTryStatement(parent)) {
      return child === parent.tryBlock ? child : undefined;
    }
    if (ts.isCatchClause(parent)) {
      return child === parent.block ? child : undefined;
    }
    return undefined;
  }

  #memberName(
    expression: ts.PropertyAccessExpression | ts.ElementAccessExpression,
  ): string | undefined {
    if (ts.isPropertyAccessExpression(expression)) {
      return expression.name.text;
    }
    return this.#constantString(expression.argumentExpression);
  }

  /**
   * Statically constant string value of an expression: a string
   * literal, or an identifier bound by `const k = "roles"` (including
   * `as const`). A `let` binding is not constant, since it may have
   * been reassigned by the time the key is used.
   */
  #constantString(expression: ts.Expression): string | undefined {
    const unwrapped = this.#unwrap(expression);
    if (
      ts.isStringLiteral(unwrapped) ||
      ts.isNoSubstitutionTemplateLiteral(unwrapped)
    ) {
      return unwrapped.text;
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined &&
        ts.isVariableDeclarationList(declaration.parent) &&
        (declaration.parent.flags & ts.NodeFlags.Const) !== 0
      ) {
        return this.#constantString(declaration.initializer);
      }
    }
    return undefined;
  }

  /**
   * GuildMember.edit is argument-sensitive: each option field maps to
   * a different permission. Only statically visible fields are
   * reported; a dynamic options object stays unknown. A field set to
   * `undefined` is absent (discord.js ignores it), conditional
   * options report the fields of both branches, and mutations or
   * reassignments of an options variable are followed with the same
   * timing rules as message payloads: writes after the edit, or in
   * other functions, do not affect it.
   */
  #checkMemberEdit(
    call: ts.CallExpression,
    optionsArgument: ts.Expression | undefined,
  ): void {
    if (optionsArgument === undefined) {
      return;
    }
    const options = this.#memberOptions(
      optionsArgument,
      new Map(),
      new Set(),
      undefined,
    );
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
    for (const field of MEMBER_EDIT_FIELDS) {
      const info = options.fields.get(field);
      if (info === undefined || info.state !== "present") {
        continue;
      }
      const entry = fieldPermissions[field] as {
        ruleId: string;
        permission: string;
        confidence: "high" | "medium";
        caveat: string;
      };
      this.#diagnostics.push(
        this.#diagnostic(call, "GuildMember", "edit", {
          ruleId: entry.ruleId,
          receiverClasses: ["GuildMember"],
          method: "edit",
          requiredAnyOf: [entry.permission],
          // A dynamic spread after the static field may overwrite it
          // with undefined, so it is no longer a certain requirement.
          confidence: info.downgraded ? "medium" : entry.confidence,
          caveat: entry.caveat,
        }),
      );
    }
  }

  /**
   * Tracked fields of a GuildMember.edit options expression as of a
   * use site (`asOf`, defaulting to the expression itself). Alias
   * expressions (identifier, conditional of identifiers) propagate
   * the use site, so mutations of the aliased object before the edit
   * are seen; object literals and spreads are evaluated where they
   * are written, since they copy at that point.
   */
  #memberOptions(
    expression: ts.Expression,
    context: PayloadContext,
    visited: Set<string>,
    asOf: ts.Node | undefined,
  ): MemberOptions {
    // Issue #13: bound pathological nesting (conservative dynamic
    // beyond the cap), mirroring #payloadFields. The guard hit keeps
    // the capped result out of the memo: it depends on the caller's
    // nesting depth, not only on the declaration being evaluated.
    if (this.#optionsDepth >= MAX_OPTIONS_DEPTH) {
      this.#guardHits += 1;
      return { fields: new Map(), dynamic: true };
    }
    this.#optionsDepth += 1;
    try {
      return this.#memberOptionsAt(expression, context, visited, asOf);
    } finally {
      this.#optionsDepth -= 1;
    }
  }

  #memberOptionsAt(
    expression: ts.Expression,
    context: PayloadContext,
    visited: Set<string>,
    asOf: ts.Node | undefined,
  ): MemberOptions {
    const unwrapped = this.#unwrap(expression);

    if (ts.isObjectLiteralExpression(unwrapped)) {
      const options: MemberOptions = { fields: new Map(), dynamic: false };
      for (const property of unwrapped.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.#memberOptions(
            property.expression,
            context,
            visited,
            undefined,
          );
          this.#spreadMemberOptions(options, spread);
          continue;
        }
        const name = this.#propertyName(property.name);
        if (name === undefined) {
          // A computed key could set any field, including to undefined.
          this.#downgradeMemberFields(options);
          options.dynamic = true;
          continue;
        }
        if (!(MEMBER_EDIT_FIELDS as readonly string[]).includes(name)) {
          continue;
        }
        let state: FieldState = "present";
        if (ts.isPropertyAssignment(property)) {
          state = this.#memberFieldValueState(
            property.initializer,
            context,
            visited,
          );
        } else if (ts.isShorthandPropertyAssignment(property)) {
          state = this.#memberFieldValueState(
            property.name,
            context,
            visited,
          );
        }
        options.fields.set(name, { state, downgraded: false });
      }
      return options;
    }

    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (declaration === undefined) {
        return { fields: new Map(), dynamic: true };
      }
      const use = asOf ?? unwrapped;
      const substituted = context.get(this.#nodeKey(declaration));
      if (substituted !== undefined) {
        const initial = this.#memberOptions(
          substituted.expression,
          substituted.context,
          visited,
          undefined,
        );
        return this.#applyMemberMutations(
          declaration,
          use,
          initial,
          context,
          visited,
        );
      }
      return this.#memberOptionsFromDeclaration(
        declaration,
        context,
        visited,
        use,
      );
    }

    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      const declaration = this.#resolvePropertyDeclaration(unwrapped);
      if (declaration !== undefined) {
        return this.#memberOptionsFromDeclaration(
          declaration,
          context,
          visited,
          asOf ?? unwrapped,
        );
      }
      return { fields: new Map(), dynamic: true };
    }

    if (ts.isConditionalExpression(unwrapped)) {
      return this.#unionMemberOptions(
        this.#memberOptions(unwrapped.whenTrue, context, visited, asOf),
        this.#memberOptions(unwrapped.whenFalse, context, visited, asOf),
      );
    }

    if (
      ts.isBinaryExpression(unwrapped) &&
      (unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    ) {
      return this.#unionMemberOptions(
        this.#memberOptions(unwrapped.left, context, visited, asOf),
        this.#memberOptions(unwrapped.right, context, visited, asOf),
      );
    }

    if (ts.isCallExpression(unwrapped)) {
      const callable = this.#resolveCallable(unwrapped.expression, visited);
      if (callable !== undefined) {
        return this.#memberOptionsFromCallable(
          callable,
          unwrapped,
          context,
          visited,
        );
      }
    }

    return { fields: new Map(), dynamic: true };
  }

  #memberOptionsFromDeclaration(
    declaration: ts.Declaration,
    context: PayloadContext,
    visited: Set<string>,
    use: ts.Node,
  ): MemberOptions {
    // Memo (issue #13), mirroring #payloadFieldsFromDeclaration.
    const memoKey = `member-options:${this.#nodeKey(declaration)}:${this.#nodeKey(use)}:${this.#contextId(context)}`;
    const cached = this.#memberMemo.get(memoKey);
    if (cached !== undefined) {
      return cached;
    }
    const guardMark = this.#guardHits;
    const key = `member-options:${this.#nodeKey(declaration)}:${use.pos}`;
    if (visited.has(key)) {
      this.#guardHits += 1;
      return { fields: new Map(), dynamic: true };
    }
    visited.add(key);
    let result: MemberOptions;
    try {
      let initial: MemberOptions = { fields: new Map(), dynamic: true };
      const initializer = this.#declarationInitializer(declaration);
      if (initializer !== undefined) {
        initial = this.#memberOptions(initializer, context, visited, use);
      } else if (ts.isGetAccessorDeclaration(declaration)) {
        initial = this.#memberOptionsFromFunctionBody(
          declaration,
          new Map(),
          visited,
        );
      } else if (ts.isBindingElement(declaration)) {
        const owner = this.#bindingOwnerExpression(declaration);
        const propertyName = this.#propertyName(
          declaration.propertyName ?? declaration.name,
        );
        if (owner !== undefined && propertyName !== undefined) {
          const nested = this.#findOwnerPropertyDeclaration(
            owner,
            propertyName,
          );
          if (nested !== undefined) {
            initial = this.#memberOptionsFromDeclaration(
              nested,
              context,
              visited,
              use,
            );
          }
        }
      }
      if (
        ts.isVariableDeclaration(declaration) ||
        ts.isBindingElement(declaration) ||
        ts.isParameter(declaration)
      ) {
        result = this.#applyMemberMutations(
          declaration,
          use,
          initial,
          context,
          visited,
        );
      } else {
        result = initial;
      }
    } finally {
      visited.delete(key);
    }
    if (this.#guardHits === guardMark) {
      this.#memberMemo.set(memoKey, result);
    }
    return result;
  }

  #applyMemberMutations(
    declaration: ts.Declaration,
    use: ts.Node,
    initial: MemberOptions,
    context: PayloadContext,
    visited: Set<string>,
  ): MemberOptions {
    return this.#applyVariableMutations(
      declaration,
      use,
      initial,
      (value, kind) =>
        this.#memberOptions(
          value,
          context,
          visited,
          kind === "reassign" ? use : undefined,
        ),
      (state, field, value) =>
        this.#setMemberField(state, field, value, context, visited),
      (state, field) => this.#deleteMemberField(state, field),
      (state, spread) => {
        const merged = this.#cloneMemberOptions(state);
        this.#spreadMemberOptions(merged, spread);
        return merged;
      },
      (left, right) => this.#unionMemberOptions(left, right),
      () => ({ fields: new Map(), dynamic: true }),
    );
  }

  #memberOptionsFromCallable(
    callable: PayloadCallable,
    call: ts.CallExpression,
    callerContext: PayloadContext,
    visited: Set<string>,
  ): MemberOptions {
    // Memo (issue #13), mirroring #payloadFieldsFromCallable.
    const memoKey = `member-callable:${this.#nodeKey(callable)}:${this.#nodeKey(call)}:${this.#contextId(callerContext)}`;
    const cached = this.#memberMemo.get(memoKey);
    if (cached !== undefined) {
      return cached;
    }
    const guardMark = this.#guardHits;
    const key = `member-callable:${this.#nodeKey(callable)}`;
    if (visited.has(key)) {
      this.#guardHits += 1;
      return { fields: new Map(), dynamic: true };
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
    let result: MemberOptions;
    try {
      result = this.#memberOptionsFromFunctionBody(callable, context, visited);
    } finally {
      visited.delete(key);
    }
    if (this.#guardHits === guardMark) {
      this.#memberMemo.set(memoKey, result);
    }
    return result;
  }

  #memberOptionsFromFunctionBody(
    callable: PayloadCallable | ts.GetAccessorDeclaration,
    context: PayloadContext,
    visited: Set<string>,
  ): MemberOptions {
    const body = callable.body;
    if (body === undefined) {
      return { fields: new Map(), dynamic: true };
    }
    if (!ts.isBlock(body)) {
      return this.#memberOptions(body, context, visited, undefined);
    }
    const returns = this.#cachedReturns(callable, body);
    if (returns.length === 0) {
      return { fields: new Map(), dynamic: true };
    }
    return returns
      .map((expression) =>
        this.#memberOptions(expression, context, visited, undefined),
      )
      .reduce((left, right) => this.#unionMemberOptions(left, right));
  }

  /** `undefined` (and only `undefined`) makes an edit field absent. */
  #memberFieldValueState(
    expression: ts.Expression,
    context: PayloadContext,
    visited: Set<string>,
  ): FieldState {
    const unwrapped = this.#unwrap(expression);
    if (
      ts.isVoidExpression(unwrapped) ||
      (ts.isIdentifier(unwrapped) && unwrapped.text === "undefined")
    ) {
      return "absent";
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (declaration !== undefined) {
        const substituted = context.get(this.#nodeKey(declaration));
        if (substituted !== undefined) {
          return this.#memberFieldValueState(
            substituted.expression,
            substituted.context,
            visited,
          );
        }
        if (
          ts.isVariableDeclaration(declaration) &&
          declaration.initializer !== undefined
        ) {
          const key = `member-field:${this.#nodeKey(declaration)}`;
          if (!visited.has(key)) {
            visited.add(key);
            try {
              return this.#memberFieldValueState(
                declaration.initializer,
                context,
                visited,
              );
            } finally {
              visited.delete(key);
            }
          } else {
            this.#guardHits += 1;
          }
        }
      }
    }
    if (ts.isConditionalExpression(unwrapped)) {
      return unionFieldStates(
        this.#memberFieldValueState(unwrapped.whenTrue, context, visited),
        this.#memberFieldValueState(unwrapped.whenFalse, context, visited),
      );
    }
    return "present";
  }

  #cloneMemberOptions(options: MemberOptions): MemberOptions {
    return {
      fields: new Map(
        [...options.fields].map(([field, info]) => [field, { ...info }]),
      ),
      dynamic: options.dynamic,
    };
  }

  #downgradeMemberFields(options: MemberOptions): void {
    for (const info of options.fields.values()) {
      if (info.state === "present") {
        info.downgraded = true;
      }
    }
  }

  /**
   * Spread `spread` over `options` in place. Known fields overwrite
   * (a known object without the key leaves the earlier field alone);
   * a dynamic spread may overwrite any earlier static field with
   * `undefined`, so those fields lose high confidence.
   */
  #spreadMemberOptions(options: MemberOptions, spread: MemberOptions): void {
    if (spread.dynamic) {
      this.#downgradeMemberFields(options);
      options.dynamic = true;
    }
    for (const [field, info] of spread.fields) {
      if (info.state === "missing") {
        continue;
      }
      options.fields.set(field, { ...info });
    }
  }

  #unionMemberOptions(
    left: MemberOptions,
    right: MemberOptions,
  ): MemberOptions {
    const fields = new Map<string, MemberFieldInfo>();
    for (const field of MEMBER_EDIT_FIELDS) {
      const a = left.fields.get(field);
      const b = right.fields.get(field);
      if (a === undefined && b === undefined) {
        continue;
      }
      const state = unionFieldStates(
        a?.state ?? "missing",
        b?.state ?? "missing",
      );
      const downgraded =
        state === "present" &&
        ((a?.state === "present" && a.downgraded) ||
          (b?.state === "present" && b.downgraded) ||
          a?.state === "unknown" ||
          b?.state === "unknown");
      fields.set(field, { state, downgraded });
    }
    return { fields, dynamic: left.dynamic || right.dynamic };
  }

  #setMemberField(
    options: MemberOptions,
    field: string | undefined,
    value: ts.Expression,
    context: PayloadContext,
    visited: Set<string>,
  ): MemberOptions {
    const next = this.#cloneMemberOptions(options);
    if (field === undefined) {
      this.#downgradeMemberFields(next);
      next.dynamic = true;
      return next;
    }
    if ((MEMBER_EDIT_FIELDS as readonly string[]).includes(field)) {
      next.fields.set(field, {
        state: this.#memberFieldValueState(value, context, visited),
        downgraded: false,
      });
    }
    return next;
  }

  #deleteMemberField(
    options: MemberOptions,
    field: string | undefined,
  ): MemberOptions {
    const next = this.#cloneMemberOptions(options);
    if (field === undefined) {
      this.#downgradeMemberFields(next);
      next.dynamic = true;
      return next;
    }
    if ((MEMBER_EDIT_FIELDS as readonly string[]).includes(field)) {
      next.fields.set(field, { state: "missing", downgraded: false });
    }
    return next;
  }

  /**
   * Apply the writes to a tracked variable that can affect a use:
   * reassignments, field writes, `delete`, and `Object.assign`, in
   * source order. Timing is the point — a write after the use does
   * not affect it (but does affect a later use of the same variable),
   * and writes inside other functions are ignored, since they may
   * never run. A write in a branch or loop that may not run before
   * the use is unioned with the previous state instead of replacing
   * it, and a write later in a loop shared with the use unions in
   * through the next iteration.
   */
  #applyVariableMutations<T>(
    declaration: ts.Declaration,
    use: ts.Node,
    initial: T,
    evaluate: (value: ts.Expression, kind: "reassign" | "assignObject") => T,
    setField: (
      state: T,
      field: string | undefined,
      value: ts.Expression,
    ) => T,
    deleteField: (state: T, field: string | undefined) => T,
    mergeObject: (state: T, spread: T) => T,
    union: (left: T, right: T) => T,
    unknown: () => T,
  ): T {
    let state = initial;
    for (const mutation of this.#variableMutations(declaration, use)) {
      let next: T;
      switch (mutation.kind) {
        case "reassign":
          next =
            mutation.value === undefined
              ? unknown()
              : evaluate(mutation.value, "reassign");
          break;
        case "setField":
          next =
            mutation.value === undefined
              ? unknown()
              : setField(state, mutation.field, mutation.value);
          break;
        case "deleteField":
          next = deleteField(state, mutation.field);
          break;
        case "assignObject":
          next =
            mutation.value === undefined
              ? unknown()
              : mergeObject(state, evaluate(mutation.value, "assignObject"));
          break;
        case "unknown":
          next = unknown();
          break;
      }
      state = mutation.conditional ? union(state, next) : next;
    }
    return state;
  }

  #variableMutations(
    declaration: ts.Declaration,
    use: ts.Node,
  ): VariableMutation[] {
    const nameNode = (
      "name" in declaration ? declaration.name : undefined
    ) as ts.Node | undefined;
    if (nameNode === undefined || !ts.isIdentifier(nameNode)) {
      return [];
    }
    // Memo (issue #13): the per-file write index below is immutable
    // after its first build, so the same (declaration, use) pair
    // always yields the same mutations.
    const memoKey = `${this.#nodeKey(declaration)}|${this.#nodeKey(use)}`;
    const cached = this.#mutationsCache.get(memoKey);
    if (cached !== undefined) {
      return cached;
    }
    const mutations: VariableMutation[] = [];
    const record = (
      node: ts.Node,
      mutation: Omit<VariableMutation, "pos" | "order" | "conditional">,
      forceConditional = false,
    ): void => {
      if (this.#isAncestor(node, use)) {
        // The use is inside this write's own right-hand side
        // (`p = { ...p, embeds }`): it reads the previous value.
        return;
      }
      const scope = this.#enclosingScope(node);
      const sameFile = node.getSourceFile() === use.getSourceFile();
      if (!sameFile && scope !== undefined) {
        // A write in another module's function may never run.
        return;
      }
      if (sameFile && scope !== undefined && !this.#isAncestor(scope, use)) {
        // A write in another function (including a nested one that
        // may never be called) does not affect this use.
        return;
      }
      if (
        node.getSourceFile() === declaration.getSourceFile() &&
        node.pos < declaration.pos
      ) {
        return;
      }
      // A module-level write in the declaring module runs during
      // module initialization, before any importing use.
      const afterUse = sameFile && node.pos >= use.pos;
      if (afterUse && !this.#sharesLoop(node, use)) {
        // A write after the use in the same scope cannot affect it.
        // A write in an enclosing scope after a deferred use (inside
        // a nested function) may still run before that use is
        // invoked, so it unions in as conditional below.
        const useScope = this.#enclosingScope(use);
        const enclosingWrite =
          scope === undefined ? useScope !== undefined : scope !== useScope;
        if (!enclosingWrite) {
          return;
        }
      }
      mutations.push({
        ...mutation,
        pos: node.pos,
        order: sameFile ? 1 : 0,
        conditional:
          forceConditional || afterUse || this.#isConditionalWrite(node, use),
      });
    };

    // The per-file write index (issue #13) replaces the whole-file walk
    // that previously ran for every call site. Its classification
    // mirrors the old branch order: identifier target, then
    // property/element target, then destructuring-pattern fallback.
    const collect = (file: ts.SourceFile): void => {
      for (const write of this.#rawWrites(file).get(declaration) ?? []) {
        record(
          write.node,
          { kind: write.kind, field: write.field, value: write.value },
          write.forceConditional,
        );
      }
    };
    collect(use.getSourceFile());
    if (declaration.getSourceFile() !== use.getSourceFile()) {
      collect(declaration.getSourceFile());
    }
    const sorted = mutations.sort((a, b) => a.order - b.order || a.pos - b.pos);
    this.#mutationsCache.set(memoKey, sorted);
    return sorted;
  }

  /**
   * Statically visible writes to any declaration in one file, indexed
   * once per file (issue #13). Classification mirrors the old
   * per-call-site walk in #variableMutations, including its branch
   * order: an identifier target, then a property/element-access target
   * on an identifier base, then identifiers inside a destructuring
   * pattern. `delete`, `Object.assign`, and `++`/`--` writes are
   * classified the same way as before.
   */
  #rawWrites(sourceFile: ts.SourceFile): Map<ts.Declaration, RawWrite[]> {
    const cached = this.#rawWritesCache.get(sourceFile);
    if (cached !== undefined) {
      return cached;
    }
    const writes = new Map<ts.Declaration, RawWrite[]>();
    const add = (declaration: ts.Declaration, write: RawWrite): void => {
      const list = writes.get(declaration);
      if (list === undefined) {
        writes.set(declaration, [write]);
      } else {
        list.push(write);
      }
    };
    // An identifier is a write target when it resolves to a declaration
    // whose (identifier) name matches the identifier text — the old
    // isTarget check.
    const targetDeclaration = (
      identifier: ts.Identifier,
    ): ts.Declaration | undefined => {
      const declaration = this.#resolveDeclaration(identifier);
      if (declaration === undefined) {
        return undefined;
      }
      const nameNode = (
        "name" in declaration ? declaration.name : undefined
      ) as ts.Node | undefined;
      if (nameNode === undefined || !ts.isIdentifier(nameNode)) {
        return undefined;
      }
      return nameNode.text === identifier.text ? declaration : undefined;
    };
    // Identifiers inside an assignment target that resolve to a matching
    // declaration — mirrors #assignmentTargets (an identifier target is
    // not descended into, matching that walk).
    const patternDeclarations = (target: ts.Node): ts.Declaration[] => {
      const found: ts.Declaration[] = [];
      const visitTarget = (node: ts.Node): void => {
        if (ts.isIdentifier(node)) {
          const declaration = targetDeclaration(node);
          if (declaration !== undefined && !found.includes(declaration)) {
            found.push(declaration);
          }
          return;
        }
        node.forEachChild(visitTarget);
      };
      visitTarget(target);
      return found;
    };
    const visit = (node: ts.Node): void => {
      if (
        ts.isBinaryExpression(node) &&
        node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment
      ) {
        const left = this.#unwrap(node.left);
        const equals =
          node.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        const logicalAssign =
          node.operatorToken.kind === ts.SyntaxKind.BarBarEqualsToken ||
          node.operatorToken.kind ===
            ts.SyntaxKind.QuestionQuestionEqualsToken ||
          node.operatorToken.kind ===
            ts.SyntaxKind.AmpersandAmpersandEqualsToken;
        if (ts.isIdentifier(left)) {
          const declaration = targetDeclaration(left);
          if (declaration !== undefined) {
            add(declaration, {
              node,
              kind: equals || logicalAssign ? "reassign" : "unknown",
              value: equals || logicalAssign ? node.right : undefined,
              forceConditional: logicalAssign,
            });
          }
        } else if (
          ts.isPropertyAccessExpression(left) ||
          ts.isElementAccessExpression(left)
        ) {
          const base = this.#unwrap(left.expression);
          const baseDeclaration = ts.isIdentifier(base)
            ? targetDeclaration(base)
            : undefined;
          if (baseDeclaration !== undefined) {
            add(baseDeclaration, {
              node,
              kind: equals || logicalAssign ? "setField" : "unknown",
              field: equals || logicalAssign
                ? this.#memberName(left)
                : undefined,
              value: equals || logicalAssign ? node.right : undefined,
              forceConditional: logicalAssign,
            });
          }
          // Only the base identifier is a write target here, matching
          // the old walk: identifiers elsewhere in the target (an
          // index expression, a nested base) are reads, not writes,
          // and recording them would change findings semantics.
        } else {
          // Destructuring target: every matching identifier records one
          // unknown write per declaration.
          for (const declaration of patternDeclarations(node.left)) {
            add(declaration, {
              node,
              kind: "unknown",
              forceConditional: false,
            });
          }
        }
      } else if (ts.isDeleteExpression(node)) {
        const operand = this.#unwrap(node.expression);
        if (
          ts.isPropertyAccessExpression(operand) ||
          ts.isElementAccessExpression(operand)
        ) {
          const base = this.#unwrap(operand.expression);
          const declaration = ts.isIdentifier(base)
            ? targetDeclaration(base)
            : undefined;
          if (declaration !== undefined) {
            add(declaration, {
              node,
              kind: "deleteField",
              field: this.#memberName(operand),
              forceConditional: false,
            });
          }
        }
      } else if (ts.isCallExpression(node)) {
        const callee = this.#unwrap(node.expression);
        if (
          ts.isPropertyAccessExpression(callee) &&
          callee.name.text === "assign"
        ) {
          const owner = this.#unwrap(callee.expression);
          const first = node.arguments[0];
          const firstUnwrapped =
            first !== undefined ? this.#unwrap(first) : undefined;
          const declaration =
            firstUnwrapped !== undefined && ts.isIdentifier(firstUnwrapped)
              ? targetDeclaration(firstUnwrapped)
              : undefined;
          if (
            ts.isIdentifier(owner) &&
            owner.text === "Object" &&
            (this.#resolveDeclaration(owner) === undefined ||
              this.#resolveDeclaration(owner)?.getSourceFile()
                .isDeclarationFile === true) &&
            declaration !== undefined
          ) {
            for (const source of node.arguments.slice(1)) {
              add(declaration, {
                node,
                kind: "assignObject",
                value: source,
                forceConditional: false,
              });
            }
          }
        }
      } else if (
        (ts.isPrefixUnaryExpression(node) ||
          ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken ||
          node.operator === ts.SyntaxKind.MinusMinusToken) &&
        ts.isIdentifier(node.operand)
      ) {
        const declaration = targetDeclaration(node.operand);
        if (declaration !== undefined) {
          add(declaration, {
            node,
            kind: "unknown",
            forceConditional: false,
          });
        }
      }
      node.forEachChild(visit);
    };
    visit(sourceFile);
    this.#rawWritesCache.set(sourceFile, writes);
    return writes;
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
    return this.#objectFieldState(expression, field, visited).value;
  }

  /**
   * Field value plus whether the object's shape is known. A dynamic
   * spread or computed key after a static field may overwrite it, so
   * the earlier value is dropped instead of trusted.
   */
  #objectFieldState(
    expression: ts.Expression,
    field: string,
    visited: Set<string>,
  ): { value: ts.Expression | undefined; known: boolean } {
    const unwrapped = this.#unwrap(expression);
    if (ts.isObjectLiteralExpression(unwrapped)) {
      let value: ts.Expression | undefined;
      let known = true;
      for (const property of unwrapped.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.#objectFieldState(
            property.expression,
            field,
            visited,
          );
          if (spread.value !== undefined) {
            value = spread.value;
          } else if (!spread.known) {
            value = undefined;
          }
          known = known && spread.known;
          continue;
        }
        const name = this.#propertyName(property.name);
        if (name === undefined) {
          value = undefined;
          known = false;
        } else if (name === field) {
          if (ts.isPropertyAssignment(property)) {
            value = property.initializer;
          } else if (ts.isShorthandPropertyAssignment(property)) {
            value = property.name;
          }
        }
      }
      return { value, known };
    }
    if (ts.isIdentifier(unwrapped)) {
      const declaration = this.#resolveDeclaration(unwrapped);
      if (
        declaration !== undefined &&
        ts.isVariableDeclaration(declaration) &&
        declaration.initializer !== undefined
      ) {
        const key = `object-field:${this.#nodeKey(declaration)}:${field}`;
        if (!visited.has(key)) {
          visited.add(key);
          try {
            return this.#objectFieldState(
              declaration.initializer,
              field,
              visited,
            );
          } finally {
            visited.delete(key);
          }
        } else {
          this.#guardHits += 1;
        }
      }
      return { value: undefined, known: false };
    }
    if (ts.isConditionalExpression(unwrapped)) {
      const whenTrue = this.#objectFieldState(
        unwrapped.whenTrue,
        field,
        visited,
      );
      const whenFalse = this.#objectFieldState(
        unwrapped.whenFalse,
        field,
        visited,
      );
      const same =
        whenTrue.value !== undefined &&
        whenFalse.value !== undefined &&
        whenTrue.value.getText() === whenFalse.value.getText();
      return {
        value: same ? whenTrue.value : undefined,
        known: whenTrue.known && whenFalse.known,
      };
    }
    return { value: undefined, known: false };
  }

  /**
   * Send permission follows the composition of the receiver union:
   * guild text channels need SendMessages, threads need
   * SendMessagesInThreads, and DMs need neither. A union with only
   * one guild kind therefore reports only that kind's permission —
   * `TextChannel | DMChannel` is SendMessages alone, not an any-of —
   * at medium confidence when a DM (or other) branch may not need
   * it. Only a union spanning both guild kinds is an any-of.
   */
  #checkSend(
    call: ts.CallExpression,
    receiverClasses: Set<string>,
    args: readonly (ts.Expression | undefined)[],
  ): void {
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
      this.#checkMessageOptions(call, alias, "send", args);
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
    const caveat =
      "Channel permission overwrites can change the bot's effective permission in a specific channel.";
    if (thread.length === 0) {
      const receiverClass = guildText[0] as string;
      this.#diagnostics.push(
        this.#diagnostic(call, receiverClass, "send", {
          ruleId: "PERM023",
          receiverClasses: guildText,
          method: "send",
          requiredAnyOf: ["SendMessages"],
          confidence: dm.length === 0 && other.length === 0 ? "high" : "medium",
          caveat:
            dm.length === 0
              ? caveat
              : `Sending in a guild channel needs SendMessages; sending in DMs needs no guild permission. ${caveat}`,
        }),
      );
      this.#checkMessageOptions(call, receiverClass, "send", args);
      return;
    }
    if (guildText.length === 0) {
      const receiverClass = thread[0] as string;
      this.#diagnostics.push(
        this.#diagnostic(call, receiverClass, "send", {
          ruleId: "PERM024",
          receiverClasses: thread,
          method: "send",
          requiredAnyOf: ["SendMessagesInThreads"],
          confidence: dm.length === 0 && other.length === 0 ? "high" : "medium",
          caveat:
            dm.length === 0
              ? caveat
              : `Sending in a thread needs SendMessagesInThreads; sending in DMs needs no guild permission. ${caveat}`,
        }),
      );
      this.#checkMessageOptions(call, receiverClass, "send", args);
      return;
    }
    // Union spanning guild channels and threads: which permission
    // applies depends on the channel at runtime.
    const receiverClass = guildText[0] as string;
    this.#diagnostics.push(
      this.#diagnostic(call, receiverClass, "send", {
        ruleId: "PERM023",
        receiverClasses: classes,
        method: "send",
        requiredAnyOf: ["SendMessages", "SendMessagesInThreads"],
        confidence: dm.length === 0 && other.length === 0 ? "high" : "medium",
        caveat:
          dm.length === 0
            ? `Sending in a guild channel needs SendMessages and in a thread SendMessagesInThreads. ${caveat}`
            : `Sending in a guild channel needs SendMessages and in a thread SendMessagesInThreads; sending in DMs needs neither. ${caveat}`,
      }),
    );
    this.#checkMessageOptions(call, receiverClass, "send", args);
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
    args: readonly (ts.Expression | undefined)[],
  ): void {
    const present = this.#payloadFields(
      args[0],
      new Map(),
      new Set(),
      undefined,
    );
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

  /**
   * Embeds/files state of a payload expression as of a use site
   * (`asOf`, defaulting to the expression itself). Alias expressions
   * (identifier, conditional of identifiers) propagate the use site,
   * so mutations of the aliased object before the send are seen —
   * and mutations after the send are not. Object literals, spreads,
   * and builder calls are evaluated where they are written, since
   * they copy or construct at that point.
   */
  #payloadFields(
    expression: ts.Expression | undefined,
    context: PayloadContext,
    visited: Set<string>,
    asOf: ts.Node | undefined,
  ): PayloadFields {
    // Issue #13: bound pathological nesting (conservative unknown
    // beyond the cap) so duplicated nested payloads cannot exhaust
    // the stack or heap. The guard hit keeps the capped result out
    // of the memo: it depends on the caller's nesting depth, not
    // only on the declaration being evaluated.
    if (this.#optionsDepth >= MAX_OPTIONS_DEPTH) {
      this.#guardHits += 1;
      return unknownPayloadFields();
    }
    this.#optionsDepth += 1;
    try {
      return this.#payloadFieldsAt(expression, context, visited, asOf);
    } finally {
      this.#optionsDepth -= 1;
    }
  }

  #payloadFieldsAt(
    expression: ts.Expression | undefined,
    context: PayloadContext,
    visited: Set<string>,
    asOf: ts.Node | undefined,
  ): PayloadFields {
    if (expression === undefined) {
      return missingPayloadFields();
    }
    const unwrapped = this.#unwrap(expression);

    if (
      ts.isStringLiteral(unwrapped) ||
      ts.isNoSubstitutionTemplateLiteral(unwrapped) ||
      ts.isTemplateExpression(unwrapped)
    ) {
      return missingPayloadFields();
    }

    if (ts.isObjectLiteralExpression(unwrapped)) {
      const fields = missingPayloadFields();
      for (const property of unwrapped.properties) {
        if (ts.isSpreadAssignment(property)) {
          const spread = this.#payloadFields(
            property.expression,
            context,
            visited,
            undefined,
          );
          // A spread known not to carry embeds/files does not erase
          // an earlier value; an explicit empty/undefined or a
          // dynamic spread does overwrite it.
          fields.embeds = spreadFieldState(fields.embeds, spread.embeds);
          fields.files = spreadFieldState(fields.files, spread.files);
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
      const use = asOf ?? unwrapped;
      const substituted = context.get(this.#nodeKey(declaration));
      if (substituted !== undefined) {
        const initial = this.#payloadFields(
          substituted.expression,
          substituted.context,
          visited,
          undefined,
        );
        return this.#applyPayloadMutations(
          declaration,
          use,
          initial,
          context,
          visited,
        );
      }
      return this.#payloadFieldsFromDeclaration(
        declaration,
        context,
        visited,
        use,
      );
    }

    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
      const declaration = this.#resolvePropertyDeclaration(unwrapped);
      if (declaration !== undefined) {
        return this.#payloadFieldsFromDeclaration(
          declaration,
          context,
          visited,
          asOf ?? unwrapped,
        );
      }
      return unknownPayloadFields();
    }

    if (ts.isCallExpression(unwrapped)) {
      if (this.#isMessagePayloadCreate(unwrapped)) {
        // Clone before merging the extra argument below: the base
        // result may be a memoized object shared with other uses of
        // the same payload variable, and mutating it would leak the
        // extra embeds/files into those uses.
        const fields = {
          ...this.#payloadFields(
            unwrapped.arguments[1],
            context,
            visited,
            undefined,
          ),
        };
        if (unwrapped.arguments[2] !== undefined) {
          const extra = this.#payloadFields(
            unwrapped.arguments[2],
            context,
            visited,
            undefined,
          );
          fields.embeds = spreadFieldState(fields.embeds, extra.embeds);
          fields.files = spreadFieldState(fields.files, extra.files);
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
          undefined,
        );
      }
      return unknownPayloadFields();
    }

    if (ts.isConditionalExpression(unwrapped)) {
      return unionPayloadFields(
        this.#payloadFields(unwrapped.whenTrue, context, visited, asOf),
        this.#payloadFields(unwrapped.whenFalse, context, visited, asOf),
      );
    }

    if (
      ts.isBinaryExpression(unwrapped) &&
      (unwrapped.operatorToken.kind === ts.SyntaxKind.BarBarToken ||
        unwrapped.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
        unwrapped.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken)
    ) {
      return unionPayloadFields(
        this.#payloadFields(unwrapped.left, context, visited, asOf),
        this.#payloadFields(unwrapped.right, context, visited, asOf),
      );
    }

    return unknownPayloadFields();
  }

  #payloadFieldsFromDeclaration(
    declaration: ts.Declaration,
    context: PayloadContext,
    visited: Set<string>,
    use: ts.Node,
  ): PayloadFields {
    // Memo (issue #13): the (declaration, use site, context) triple
    // determines the result — duplicated branches re-enter the same
    // declaration at the same use site. A result computed while a
    // cycle guard fired depends on the caller's in-progress state
    // (taint check below) and is not cached.
    const memoKey = `payload:${this.#nodeKey(declaration)}:${this.#nodeKey(use)}:${this.#contextId(context)}`;
    const cached = this.#payloadMemo.get(memoKey);
    if (cached !== undefined) {
      return cached;
    }
    const guardMark = this.#guardHits;
    const key = `payload:${this.#nodeKey(declaration)}:${use.pos}`;
    if (visited.has(key)) {
      this.#guardHits += 1;
      return unknownPayloadFields();
    }
    visited.add(key);
    let result: PayloadFields;
    try {
      let initial = unknownPayloadFields();
      const initializer = this.#declarationInitializer(declaration);
      if (initializer !== undefined) {
        initial = this.#payloadFields(initializer, context, visited, use);
      } else if (ts.isGetAccessorDeclaration(declaration)) {
        initial = this.#payloadFieldsFromFunctionBody(
          declaration,
          new Map(),
          visited,
        );
      } else if (ts.isBindingElement(declaration)) {
        const owner = this.#bindingOwnerExpression(declaration);
        const propertyName = this.#propertyName(
          declaration.propertyName ?? declaration.name,
        );
        if (owner !== undefined && propertyName !== undefined) {
          const nested = this.#findOwnerPropertyDeclaration(
            owner,
            propertyName,
          );
          if (nested !== undefined) {
            initial = this.#payloadFieldsFromDeclaration(
              nested,
              context,
              visited,
              use,
            );
          }
        }
      }
      if (
        ts.isVariableDeclaration(declaration) ||
        ts.isBindingElement(declaration) ||
        ts.isParameter(declaration)
      ) {
        result = this.#applyPayloadMutations(
          declaration,
          use,
          initial,
          context,
          visited,
        );
      } else {
        result = initial;
      }
    } finally {
      visited.delete(key);
    }
    if (this.#guardHits === guardMark) {
      this.#payloadMemo.set(memoKey, result);
    }
    return result;
  }

  /**
   * Payload field writes (`payload.embeds = [...]`,
   * `delete payload.embeds`, `payload = {...}`, `Object.assign`)
   * with use-site timing: see #applyVariableMutations.
   */
  #applyPayloadMutations(
    declaration: ts.Declaration,
    use: ts.Node,
    initial: PayloadFields,
    context: PayloadContext,
    visited: Set<string>,
  ): PayloadFields {
    return this.#applyVariableMutations(
      declaration,
      use,
      initial,
      (value, kind) =>
        this.#payloadFields(
          value,
          context,
          visited,
          kind === "reassign" ? use : undefined,
        ),
      (state, field, value) => {
        if (field === undefined) {
          return unknownPayloadFields();
        }
        if (field !== "embeds" && field !== "files") {
          return state;
        }
        return {
          ...state,
          [field]: this.#payloadFieldValueState(value, context, visited),
        };
      },
      (state, field) => {
        if (field === undefined) {
          return unknownPayloadFields();
        }
        if (field !== "embeds" && field !== "files") {
          return state;
        }
        return { ...state, [field]: "missing" as FieldState };
      },
      (state, spread) => ({
        embeds: spreadFieldState(state.embeds, spread.embeds),
        files: spreadFieldState(state.files, spread.files),
      }),
      unionPayloadFields,
      unknownPayloadFields,
    );
  }

  #payloadFieldsFromCallable(
    callable: PayloadCallable,
    call: ts.CallExpression,
    callerContext: PayloadContext,
    visited: Set<string>,
  ): PayloadFields {
    // Memo (issue #13): the (callable, call, caller context) triple
    // determines the result. Taint check as in
    // #payloadFieldsFromDeclaration.
    const memoKey = `payload-callable:${this.#nodeKey(callable)}:${this.#nodeKey(call)}:${this.#contextId(callerContext)}`;
    const cached = this.#payloadMemo.get(memoKey);
    if (cached !== undefined) {
      return cached;
    }
    const guardMark = this.#guardHits;
    const key = `callable:${this.#nodeKey(callable)}`;
    if (visited.has(key)) {
      this.#guardHits += 1;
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
    let result: PayloadFields;
    try {
      result = this.#payloadFieldsFromFunctionBody(callable, context, visited);
    } finally {
      visited.delete(key);
    }
    if (this.#guardHits === guardMark) {
      this.#payloadMemo.set(memoKey, result);
    }
    return result;
  }

  /**
   * Return expressions of a block body, collected once per callable
   * (issue #13): the collection walk is purely structural, so the same
   * body always yields the same expressions.
   */
  #cachedReturns(
    callable: PayloadCallable | ts.GetAccessorDeclaration,
    body: ts.Block,
  ): ts.Expression[] {
    const cacheKey = this.#nodeKey(callable);
    const cached = this.#functionReturnsCache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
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
    this.#functionReturnsCache.set(cacheKey, returns);
    return returns;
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
      return this.#payloadFields(body, context, visited, undefined);
    }
    const returns = this.#cachedReturns(callable, body);
    if (returns.length === 0) {
      return unknownPayloadFields();
    }
    return returns
      .map((expression) =>
        this.#payloadFields(expression, context, visited, undefined),
      )
      .reduce(unionPayloadFields);
  }

  #payloadFieldValueState(
    expression: ts.Expression,
    context: PayloadContext,
    visited: Set<string>,
  ): FieldState {
    const unwrapped = this.#unwrap(expression);
    if (ts.isArrayLiteralExpression(unwrapped)) {
      return unwrapped.elements.length === 0 ? "absent" : "present";
    }
    if (
      unwrapped.kind === ts.SyntaxKind.NullKeyword ||
      ts.isVoidExpression(unwrapped) ||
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
          } else {
            this.#guardHits += 1;
          }
        }
      }
    }
    if (ts.isConditionalExpression(unwrapped)) {
      return unionFieldStates(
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
    if (
      ts.isPropertyAccessExpression(unwrapped) ||
      ts.isElementAccessExpression(unwrapped)
    ) {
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
      this.#guardHits += 1;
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
    // Cache (issue #13): the resolution is deterministic per expression
    // node — nested property lookups use a fresh cycle-guard set, so
    // the result never depends on the caller's visited state.
    const cacheKey = this.#nodeKey(expression);
    if (this.#propertyDeclarationCache.has(cacheKey)) {
      return this.#propertyDeclarationCache.get(cacheKey);
    }
    const declaration = this.#resolvePropertyDeclarationAt(expression);
    this.#propertyDeclarationCache.set(cacheKey, declaration);
    return declaration;
  }

  #resolvePropertyDeclarationAt(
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
      this.#guardHits += 1;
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
    if (name !== undefined && ts.isComputedPropertyName(name)) {
      // `{ [k]: [] }` with `const k = "roles" as const`, `{ ["nick"]: "x" }`.
      return this.#constantString(name.expression);
    }
    return undefined;
  }

  #checkThreadCreate(
    call: ts.CallExpression,
    receiverClasses: Set<string>,
    args: readonly (ts.Expression | undefined)[],
  ): void {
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
        args[0],
        "message",
        new Set(),
      );
      if (message !== undefined) {
        const present = this.#payloadFields(message, new Map(), new Set(), undefined);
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
    const options = args[0];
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
    // Cache (issue #13): getTypeAtLocation is one of the most expensive
    // TypeChecker queries, and the same receiver expression is queried
    // repeatedly across call-site checks. The cached set is copied on
    // every return because callers may mutate their result (e.g. the
    // union in #classesFromSyntax).
    const cacheKey = this.#nodeKey(expression);
    const cached = this.#typeClassesCache.get(cacheKey);
    if (cached !== undefined) {
      return new Set(cached);
    }
    const classes = new Set<string>();
    let type: ts.Type;
    try {
      type = this.#checker.getTypeAtLocation(expression);
    } catch {
      this.#typeClassesCache.set(cacheKey, classes);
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
    this.#typeClassesCache.set(cacheKey, classes);
    return new Set(classes);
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
        this.#guardHits += 1;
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
    // Cache (issue #13): deterministic per identifier node within a scan.
    const cacheKey = this.#nodeKey(identifier);
    if (this.#discordNameCache.has(cacheKey)) {
      return this.#discordNameCache.get(cacheKey);
    }
    const name = this.#discordImportNameAt(identifier);
    this.#discordNameCache.set(cacheKey, name);
    return name;
  }

  #discordImportNameAt(identifier: ts.Identifier): string | undefined {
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
    // Cache (issue #13): symbol resolution is deterministic per
    // identifier node within a scan, and hot paths (receiver chains,
    // mutation targets, payload declarations) re-resolve the same
    // identifiers constantly.
    const cacheKey = this.#nodeKey(identifier);
    if (this.#declarationCache.has(cacheKey)) {
      return this.#declarationCache.get(cacheKey);
    }
    const declaration = this.#resolveDeclarationAt(identifier);
    this.#declarationCache.set(cacheKey, declaration);
    return declaration;
  }

  #resolveDeclarationAt(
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

  /**
   * Intern a PayloadContext instance for memo keys (issue #13). Contexts
   * are filled before being shared and never mutated afterwards, so
   * instance identity stands in for content identity.
   */
  #contextId(context: PayloadContext): number {
    let id = this.#contextIds.get(context);
    if (id === undefined) {
      id = this.#nextContextId;
      this.#nextContextId += 1;
      this.#contextIds.set(context, id);
    }
    return id;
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
