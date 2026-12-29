/**
 * Curated Discord.js method-to-permission catalogue.
 *
 * Permission meanings were verified against the official Discord
 * permissions documentation (bitwise flag table, permission hierarchy,
 * and channel overwrites) and method existence/semantics against the
 * discord.js 14.28.1 typings:
 *
 * - https://discord.com/developers/docs/topics/permissions
 *
 * A finding states a code-level requirement only. It never claims the
 * bot currently has or lacks the permission in a live guild: effective
 * permissions also depend on guild roles, channel overwrites, and role
 * hierarchy, none of which static analysis can inspect.
 */

export const PERMISSIONS_DOCS_URL =
  "https://discord.com/developers/docs/topics/permissions";

export interface PermissionRequirement {
  ruleId: string;
  /** discord.js class names this method is recognized on. */
  receiverClasses: readonly string[];
  method: string;
  /** The operation needs at least one of these permissions. */
  requiredAnyOf: readonly string[];
  /**
   * `high`: the permission requirement is unconditional for this call.
   * `medium`: it depends on context static analysis cannot see (for
   * example deleting the bot's own message needs no permission).
   */
  confidence: "high" | "medium";
  caveat?: string;
}

const HIERARCHY_CAVEAT =
  "Role hierarchy also applies: the bot can only act on members whose highest role is below the bot's highest role.";
const ROLE_GRANT_CAVEAT =
  "Role hierarchy also applies: the bot can only grant or edit roles below its own highest role, and only grant permissions it has itself.";
const OVERWRITE_CAVEAT =
  "Channel permission overwrites can change the bot's effective permission in a specific channel.";

function requirement(
  ruleId: string,
  receiverClasses: readonly string[],
  methods: readonly string[],
  requiredAnyOf: readonly string[],
  confidence: "high" | "medium" = "high",
  caveat?: string,
): PermissionRequirement[] {
  return methods.map((method) => ({
    ruleId,
    receiverClasses,
    method,
    requiredAnyOf,
    confidence,
    ...(caveat !== undefined ? { caveat } : {}),
  }));
}

const GUILD_CHANNELS = [
  "GuildChannel",
  "TextChannel",
  "NewsChannel",
  "VoiceChannel",
  "StageChannel",
  "CategoryChannel",
  "ForumChannel",
  "MediaChannel",
  "BaseGuildTextChannel",
  "BaseGuildVoiceChannel",
] as const;

const THREAD_CHANNELS = [
  "ThreadChannel",
  "PublicThreadChannel",
  "PrivateThreadChannel",
] as const;

export const PERMISSION_REQUIREMENTS: readonly PermissionRequirement[] = [
  // PERM001 — ModerateMembers (timeout).
  ...requirement("PERM001", ["GuildMember"], ["timeout"], ["ModerateMembers"], "high", HIERARCHY_CAVEAT),
  // PERM002 — KickMembers.
  ...requirement("PERM002", ["GuildMember"], ["kick"], ["KickMembers"], "high", HIERARCHY_CAVEAT),
  ...requirement("PERM002", ["GuildMemberManager"], ["kick", "prune"], ["KickMembers"], "high", HIERARCHY_CAVEAT),
  // PERM003 — BanMembers.
  ...requirement("PERM003", ["GuildMember"], ["ban"], ["BanMembers"], "high", HIERARCHY_CAVEAT),
  ...requirement(
    "PERM003",
    ["GuildMemberManager"],
    ["ban", "unban", "bulkBan"],
    ["BanMembers"],
    "high",
    HIERARCHY_CAVEAT,
  ),
  ...requirement(
    "PERM003",
    ["GuildBanManager"],
    ["create", "remove", "bulkCreate", "fetch"],
    ["BanMembers"],
    "high",
    HIERARCHY_CAVEAT,
  ),
  // PERM004 — ManageRoles.
  ...requirement(
    "PERM004",
    ["GuildMemberRoleManager"],
    ["add", "remove", "set"],
    ["ManageRoles"],
    "high",
    ROLE_GRANT_CAVEAT,
  ),
  ...requirement(
    "PERM004",
    ["GuildMemberManager"],
    ["addRole", "removeRole"],
    ["ManageRoles"],
    "high",
    ROLE_GRANT_CAVEAT,
  ),
  ...requirement(
    "PERM004",
    ["RoleManager"],
    ["create", "edit", "delete", "setPosition", "setPositions"],
    ["ManageRoles"],
    "high",
    ROLE_GRANT_CAVEAT,
  ),
  ...requirement(
    "PERM004",
    ["Role"],
    [
      "edit",
      "delete",
      "setPosition",
      "setPermissions",
      "setName",
      "setColor",
      "setColors",
      "setHoist",
      "setMentionable",
      "setIcon",
      "setUnicodeEmoji",
    ],
    ["ManageRoles"],
    "high",
    ROLE_GRANT_CAVEAT,
  ),
  // PERM005 — ManageNicknames (own nickname only needs ChangeNickname).
  ...requirement(
    "PERM005",
    ["GuildMember"],
    ["setNickname"],
    ["ManageNicknames"],
    "medium",
    "Changing the bot's own nickname only needs ChangeNickname; changing another member's nickname needs ManageNicknames and is subject to role hierarchy.",
  ),
  // PERM006 — ManageMessages.
  ...requirement(
    "PERM006",
    ["Message"],
    ["delete"],
    ["ManageMessages"],
    "medium",
    "Deleting the bot's own message needs no permission; deleting another user's message needs ManageMessages.",
  ),
  ...requirement(
    "PERM006",
    [
      "TextChannel",
      "NewsChannel",
      "VoiceChannel",
      "StageChannel",
      "BaseGuildVoiceChannel",
      ...THREAD_CHANNELS,
      "MessageManager",
    ],
    ["bulkDelete"],
    ["ManageMessages"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM006",
    ["Message"],
    ["suppressEmbeds"],
    ["ManageMessages"],
    "medium",
    "Suppressing embeds on the bot's own message needs no permission; suppressing another user's message needs ManageMessages.",
  ),
  ...requirement(
    "PERM006",
    ["ReactionManager"],
    ["removeAll"],
    ["ManageMessages"],
    "medium",
    "Removing all reactions in a guild channel needs ManageMessages; in DMs it does not.",
  ),
  ...requirement(
    "PERM006",
    ["ReactionUserManager"],
    ["remove"],
    ["ManageMessages"],
    "medium",
    "Removing the bot's own reaction needs no permission; removing another user's reaction needs ManageMessages.",
  ),
  ...requirement(
    "PERM006",
    ["MessageManager"],
    ["delete"],
    ["ManageMessages"],
    "medium",
    "Deleting the bot's own message needs no permission; deleting another user's message needs ManageMessages.",
  ),
  // PERM007 — PinMessages.
  ...requirement(
    "PERM007",
    ["Message", "MessageManager"],
    ["pin", "unpin"],
    ["PinMessages"],
    "medium",
    "Pinning in a guild channel needs PinMessages; pinning in DMs does not.",
  ),
  // PERM008 — AddReactions.
  ...requirement(
    "PERM008",
    ["Message", "MessageManager"],
    ["react"],
    ["AddReactions"],
    "medium",
    "Adding a new reaction in a guild channel needs AddReactions; reacting with an existing reaction, or in DMs, does not.",
  ),
  // PERM009 — ManageMessages/SendMessages for crossposting, and
  // CreatePublicThreads for starting a thread from a message.
  ...requirement(
    "PERM009",
    ["Message", "GuildMessageManager"],
    ["crosspost"],
    ["ManageMessages"],
    "medium",
    "Crossposting the bot's own announcement only needs SendMessages; crossposting another user's message additionally needs ManageMessages.",
  ),
  ...requirement(
    "PERM022",
    ["Message"],
    ["startThread"],
    ["CreatePublicThreads"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  // PERM010 — ManageChannels.
  ...requirement(
    "PERM010",
    GUILD_CHANNELS,
    [
      "delete",
      "edit",
      "setName",
      "setPosition",
      "setParent",
      "lockPermissions",
      "clone",
    ],
    ["ManageChannels"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM010",
    ["GuildChannelManager", "ChannelManager"],
    ["setPosition", "setPositions"],
    ["ManageChannels"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM010",
    ["StageInstance", "StageInstanceManager"],
    ["create", "edit", "delete", "setTopic"],
    ["ManageChannels"],
    "medium",
    "Managing a stage instance requires being a stage moderator, which includes ManageChannels (plus MuteMembers and MoveMembers) on the stage channel.",
  ),
  ...requirement(
    "PERM010",
    ["StageChannel"],
    ["createStageInstance"],
    ["ManageChannels"],
    "medium",
    "Managing a stage instance requires being a stage moderator, which includes ManageChannels (plus MuteMembers and MoveMembers) on the stage channel.",
  ),
  ...requirement(
    "PERM010",
    ["TextChannel", "NewsChannel"],
    ["setTopic", "setNSFW", "setRateLimitPerUser", "setDefaultAutoArchiveDuration"],
    ["ManageChannels"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM010",
    ["VoiceChannel", "StageChannel"],
    ["setBitrate", "setUserLimit", "setRTCRegion"],
    ["ManageChannels"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM010",
    ["StageChannel"],
    ["setTopic"],
    ["ManageChannels"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM010",
    ["ForumChannel", "MediaChannel"],
    [
      "setTopic",
      "setDefaultReactionEmoji",
      "setAvailableTags",
      "setDefaultSortOrder",
      "setDefaultForumLayout",
      "setDefaultThreadRateLimitPerUser",
    ],
    ["ManageChannels"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM010",
    ["GuildChannelManager", "ChannelManager"],
    ["create", "edit", "delete"],
    ["ManageChannels"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement("PERM010", ["Invite"], ["delete"], ["ManageChannels"]),
  ...requirement(
    "PERM010",
    ["GuildInviteManager"],
    ["delete"],
    ["ManageChannels"],
  ),
  // PERM011 — channel permission overwrites are managed with ManageRoles.
  ...requirement(
    "PERM011",
    ["PermissionOverwriteManager"],
    ["create", "edit", "delete", "set"],
    ["ManageRoles"],
    "high",
    "Editing channel permission overwrites requires ManageRoles (shown as \"Manage Permissions\" in Discord), and the bot can only grant permissions it has itself.",
  ),
  // PERM012 — ManageGuild.
  ...requirement(
    "PERM012",
    ["Guild"],
    [
      "edit",
      "setName",
      "setIcon",
      "setBanner",
      "setSplash",
      "setDiscoverySplash",
      "setDescription",
      "setPreferredLocale",
      "setVerificationLevel",
      "setExplicitContentFilter",
      "setDefaultMessageNotifications",
      "setAFKChannel",
      "setAFKTimeout",
      "setSystemChannel",
      "setSystemChannelFlags",
      "setRulesChannel",
      "setPublicUpdatesChannel",
      "setPremiumProgressBarEnabled",
      "setWidgetSettings",
      "disableInvites",
      "editOnboarding",
      "editWelcomeScreen",
      "fetchVanityData",
    ],
    ["ManageGuild"],
  ),
  // PERM013 — ManageWebhooks.
  ...requirement(
    "PERM013",
    [...GUILD_CHANNELS, ...THREAD_CHANNELS],
    ["createWebhook", "fetchWebhooks"],
    ["ManageWebhooks"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM013",
    ["Webhook"],
    ["edit", "delete"],
    ["ManageWebhooks"],
    "medium",
    "Editing or deleting a webhook through its own token may not need ManageWebhooks; managing webhooks as the bot does.",
  ),
  ...requirement(
    "PERM013",
    ["Guild", "GuildChannelManager"],
    ["fetchWebhooks"],
    ["ManageWebhooks"],
  ),
  ...requirement(
    "PERM013",
    ["NewsChannel", "GuildChannelManager"],
    ["addFollower"],
    ["ManageWebhooks"],
    "high",
    "Following an announcement channel creates a webhook in the target channel, which needs ManageWebhooks there.",
  ),
  // PERM014 — guild expressions: create/edit own vs manage all.
  ...requirement(
    "PERM014",
    ["GuildEmoji", "GuildSticker", "GuildEmojiManager", "GuildStickerManager", "GuildSoundboardSound", "GuildSoundboardSoundManager"],
    ["create", "edit", "delete", "setName", "setDescription", "setTags", "setVolume", "setEmoji"],
    ["ManageGuildExpressions", "CreateGuildExpressions"],
    "medium",
    "CreateGuildExpressions covers creating expressions and editing or deleting the bot's own; editing or deleting expressions created by others needs ManageGuildExpressions.",
  ),
  // PERM015 — CreateInstantInvite.
  ...requirement(
    "PERM015",
    [...GUILD_CHANNELS, ...THREAD_CHANNELS],
    ["createInvite"],
    ["CreateInstantInvite"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM015",
    ["GuildInviteManager"],
    ["create"],
    ["CreateInstantInvite"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  ...requirement(
    "PERM015",
    ["GuildMemberManager"],
    ["add"],
    ["CreateInstantInvite"],
  ),
  // PERM017/018/019 — voice moderation.
  ...requirement("PERM017", ["VoiceState"], ["setMute"], ["MuteMembers"]),
  ...requirement(
    "PERM017",
    ["VoiceState"],
    ["setSuppressed"],
    ["MuteMembers"],
    "medium",
    "Suppressing or unsuppressing another member on a stage needs MuteMembers (stage moderator); requesting to speak for the bot itself does not.",
  ),
  ...requirement("PERM018", ["VoiceState"], ["setDeafen"], ["DeafenMembers"]),
  ...requirement(
    "PERM019",
    ["VoiceState"],
    ["setChannel", "disconnect"],
    ["MoveMembers"],
  ),
  // PERM020 — scheduled events: create/edit own vs manage all.
  ...requirement(
    "PERM020",
    ["GuildScheduledEvent", "GuildScheduledEventManager"],
    [
      "create",
      "edit",
      "delete",
      "setName",
      "setDescription",
      "setScheduledStartTime",
      "setScheduledEndTime",
      "setEntityType",
      "setChannel",
      "setLocation",
      "setPrivacyLevel",
      "setImage",
    ],
    ["ManageEvents", "CreateEvents"],
    "medium",
    "CreateEvents covers creating scheduled events and editing or deleting the bot's own; editing or deleting events created by others needs ManageEvents.",
  ),
  // PERM021 — ManageThreads.
  ...requirement(
    "PERM021",
    THREAD_CHANNELS,
    [
      "setArchived",
      "setLocked",
      "setName",
      "setAutoArchiveDuration",
      "setRateLimitPerUser",
      "delete",
    ],
    ["ManageThreads"],
    "medium",
    "Managing threads created by others needs ManageThreads; the thread creator can archive and rename their own thread without it.",
  ),
  // PERM022 — thread creation is argument-sensitive and handled
  // specially in the analyzer (public vs private thread type).
  // PERM023 — SendMessages in guild channels.
  ...requirement(
    "PERM023",
    ["TextChannel", "NewsChannel", "VoiceChannel", "StageChannel"],
    ["send"],
    ["SendMessages"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  // PERM024 — SendMessagesInThreads.
  ...requirement(
    "PERM024",
    THREAD_CHANNELS,
    ["send"],
    ["SendMessagesInThreads"],
    "high",
    OVERWRITE_CAVEAT,
  ),
  // PERM025 — ViewAuditLog.
  ...requirement("PERM025", ["Guild"], ["fetchAuditLogs"], ["ViewAuditLog"]),
  // PERM026 — listing guild invites needs ManageGuild.
  ...requirement(
    "PERM026",
    ["GuildInviteManager"],
    ["fetch"],
    ["ManageGuild"],
  ),
  // PERM030 — ReadMessageHistory.
  ...requirement(
    "PERM030",
    ["MessageManager"],
    ["fetch", "fetchPins", "fetchPinned"],
    ["ReadMessageHistory"],
    "medium",
    "Fetching message history in a guild channel needs ReadMessageHistory (and ViewChannel); fetching in DMs does not.",
  ),
  ...requirement(
    "PERM030",
    ["Message"],
    ["fetchReference"],
    ["ReadMessageHistory"],
    "medium",
    "Fetching a referenced message in a guild channel needs ReadMessageHistory (and ViewChannel); in DMs it does not.",
  ),
  // PERM027 — auto-moderation rules are managed with ManageGuild.
  ...requirement(
    "PERM027",
    ["AutoModerationRule", "AutoModerationRuleManager"],
    [
      "fetch",
      "create",
      "edit",
      "delete",
      "setName",
      "setEventType",
      "setTriggerType",
      "setTriggerMetadata",
      "setActions",
      "setEnabled",
      "setExemptRoles",
      "setExemptChannels",
    ],
    ["ManageGuild"],
  ),
];

const REQUIREMENT_INDEX = new Map<string, PermissionRequirement[]>();
for (const entry of PERMISSION_REQUIREMENTS) {
  for (const receiverClass of entry.receiverClasses) {
    const key = `${receiverClass}.${entry.method}`;
    const existing = REQUIREMENT_INDEX.get(key);
    if (existing !== undefined) {
      existing.push(entry);
    } else {
      REQUIREMENT_INDEX.set(key, [entry]);
    }
  }
}

export function requirementsFor(
  receiverClass: string,
  method: string,
): readonly PermissionRequirement[] {
  return REQUIREMENT_INDEX.get(`${receiverClass}.${method}`) ?? [];
}

/** Subclass to catalogue-relevant parent classes. */
export const CLASS_PARENTS: Readonly<Record<string, readonly string[]>> = {
  TextChannel: ["GuildChannel", "BaseGuildTextChannel"],
  NewsChannel: ["GuildChannel", "BaseGuildTextChannel"],
  VoiceChannel: ["GuildChannel", "BaseGuildVoiceChannel"],
  StageChannel: ["GuildChannel", "BaseGuildVoiceChannel"],
  CategoryChannel: ["GuildChannel"],
  ForumChannel: ["GuildChannel"],
  MediaChannel: ["GuildChannel"],
  PublicThreadChannel: ["ThreadChannel"],
  PrivateThreadChannel: ["ThreadChannel"],
  PartialGuildMember: ["GuildMember"],
  PartialMessage: ["Message"],
  PartialGuildEmoji: ["GuildEmoji"],
  PartialInvite: ["Invite"],
  PartialWebhook: ["Webhook"],
  GuildTextThreadManager: ["ThreadManager"],
  GuildForumThreadManager: ["ThreadManager"],
  GuildMessageManager: ["MessageManager"],
  DMMessageManager: ["MessageManager"],
  PartialGroupDMMessageManager: ["MessageManager"],
  ForumThreadChannel: ["ThreadChannel"],
};
