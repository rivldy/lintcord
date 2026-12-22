/**
 * Curated Gateway event-to-intent catalogue for Discord.js v14.
 *
 * Every mapping below was verified against the official Discord
 * documentation "List of Intents" (Gateway events grouped by intent)
 * and the `Events` / `GatewayIntentBits` values shipped in
 * discord.js 14.28.1:
 *
 * - https://discord.com/developers/docs/events/gateway#list-of-intents
 * - https://discord.com/developers/docs/events/gateway#privileged-intents
 * - https://discord.com/developers/docs/events/gateway#message-content-intent
 *
 * Events that Discord sends without any intent (for example
 * `interactionCreate`, `clientReady`, `error`) intentionally have no
 * entry here and therefore never produce a finding.
 */

export const GATEWAY_INTENTS_DOCS_URL =
  "https://discord.com/developers/docs/events/gateway#list-of-intents";
export const PRIVILEGED_INTENTS_DOCS_URL =
  "https://discord.com/developers/docs/events/gateway#privileged-intents";
export const MESSAGE_CONTENT_DOCS_URL =
  "https://discord.com/developers/docs/events/gateway#message-content-intent";

export interface IntentInfo {
  /** Canonical discord.js `GatewayIntentBits` name. */
  name: string;
  /** Bit position: the intent value is `1 << bit`. */
  bit: number;
  /** Privileged intents must also be enabled in the Developer Portal. */
  privileged: boolean;
  /** Older discord.js names for the same intent, accepted in config. */
  aliases: readonly string[];
}

export const INTENTS: readonly IntentInfo[] = [
  { name: "Guilds", bit: 0, privileged: false, aliases: [] },
  { name: "GuildMembers", bit: 1, privileged: true, aliases: [] },
  {
    name: "GuildModeration",
    bit: 2,
    privileged: false,
    aliases: ["GuildBans"],
  },
  {
    name: "GuildExpressions",
    bit: 3,
    privileged: false,
    aliases: ["GuildEmojisAndStickers"],
  },
  { name: "GuildIntegrations", bit: 4, privileged: false, aliases: [] },
  { name: "GuildWebhooks", bit: 5, privileged: false, aliases: [] },
  { name: "GuildInvites", bit: 6, privileged: false, aliases: [] },
  { name: "GuildVoiceStates", bit: 7, privileged: false, aliases: [] },
  { name: "GuildPresences", bit: 8, privileged: true, aliases: [] },
  { name: "GuildMessages", bit: 9, privileged: false, aliases: [] },
  { name: "GuildMessageReactions", bit: 10, privileged: false, aliases: [] },
  { name: "GuildMessageTyping", bit: 11, privileged: false, aliases: [] },
  { name: "DirectMessages", bit: 12, privileged: false, aliases: [] },
  {
    name: "DirectMessageReactions",
    bit: 13,
    privileged: false,
    aliases: [],
  },
  { name: "DirectMessageTyping", bit: 14, privileged: false, aliases: [] },
  { name: "MessageContent", bit: 15, privileged: true, aliases: [] },
  { name: "GuildScheduledEvents", bit: 16, privileged: false, aliases: [] },
  {
    name: "AutoModerationConfiguration",
    bit: 20,
    privileged: false,
    aliases: [],
  },
  {
    name: "AutoModerationExecution",
    bit: 21,
    privileged: false,
    aliases: [],
  },
  { name: "GuildMessagePolls", bit: 24, privileged: false, aliases: [] },
  { name: "DirectMessagePolls", bit: 25, privileged: false, aliases: [] },
];

const INTENT_BY_NAME = new Map<string, IntentInfo>();
for (const intent of INTENTS) {
  INTENT_BY_NAME.set(intent.name, intent);
  for (const alias of intent.aliases) {
    INTENT_BY_NAME.set(alias, intent);
  }
}

/** Resolve a config name (including older aliases) to its canonical intent. */
export function intentByName(name: string): IntentInfo | undefined {
  return INTENT_BY_NAME.get(name);
}

export function intentByBit(bit: number): IntentInfo | undefined {
  return INTENTS.find((intent) => intent.bit === bit);
}

/**
 * discord.js `Events` enum: key as written in code (`Events.GuildMemberAdd`)
 * to the event string Discord.js emits (`guildMemberAdd`).
 * Verified against discord.js 14.28.1.
 */
export const EVENTS_ENUM: Readonly<Record<string, string>> = {
  ApplicationCommandPermissionsUpdate: "applicationCommandPermissionsUpdate",
  AutoModerationActionExecution: "autoModerationActionExecution",
  AutoModerationRuleCreate: "autoModerationRuleCreate",
  AutoModerationRuleDelete: "autoModerationRuleDelete",
  AutoModerationRuleUpdate: "autoModerationRuleUpdate",
  CacheSweep: "cacheSweep",
  ChannelCreate: "channelCreate",
  ChannelDelete: "channelDelete",
  ChannelPinsUpdate: "channelPinsUpdate",
  ChannelUpdate: "channelUpdate",
  ClientReady: "clientReady",
  Debug: "debug",
  EntitlementCreate: "entitlementCreate",
  EntitlementDelete: "entitlementDelete",
  EntitlementUpdate: "entitlementUpdate",
  Error: "error",
  GuildAuditLogEntryCreate: "guildAuditLogEntryCreate",
  GuildAvailable: "guildAvailable",
  GuildBanAdd: "guildBanAdd",
  GuildBanRemove: "guildBanRemove",
  GuildCreate: "guildCreate",
  GuildDelete: "guildDelete",
  GuildEmojiCreate: "emojiCreate",
  GuildEmojiDelete: "emojiDelete",
  GuildEmojiUpdate: "emojiUpdate",
  GuildIntegrationsUpdate: "guildIntegrationsUpdate",
  GuildMemberAdd: "guildMemberAdd",
  GuildMemberAvailable: "guildMemberAvailable",
  GuildMemberRemove: "guildMemberRemove",
  GuildMembersChunk: "guildMembersChunk",
  GuildMemberUpdate: "guildMemberUpdate",
  GuildRoleCreate: "roleCreate",
  GuildRoleDelete: "roleDelete",
  GuildRoleUpdate: "roleUpdate",
  GuildScheduledEventCreate: "guildScheduledEventCreate",
  GuildScheduledEventDelete: "guildScheduledEventDelete",
  GuildScheduledEventUpdate: "guildScheduledEventUpdate",
  GuildScheduledEventUserAdd: "guildScheduledEventUserAdd",
  GuildScheduledEventUserRemove: "guildScheduledEventUserRemove",
  GuildSoundboardSoundCreate: "guildSoundboardSoundCreate",
  GuildSoundboardSoundDelete: "guildSoundboardSoundDelete",
  GuildSoundboardSoundsUpdate: "guildSoundboardSoundsUpdate",
  GuildSoundboardSoundUpdate: "guildSoundboardSoundUpdate",
  GuildStickerCreate: "stickerCreate",
  GuildStickerDelete: "stickerDelete",
  GuildStickerUpdate: "stickerUpdate",
  GuildUnavailable: "guildUnavailable",
  GuildUpdate: "guildUpdate",
  InteractionCreate: "interactionCreate",
  Invalidated: "invalidated",
  InviteCreate: "inviteCreate",
  InviteDelete: "inviteDelete",
  MessageBulkDelete: "messageDeleteBulk",
  MessageCreate: "messageCreate",
  MessageDelete: "messageDelete",
  MessagePollVoteAdd: "messagePollVoteAdd",
  MessagePollVoteRemove: "messagePollVoteRemove",
  MessageReactionAdd: "messageReactionAdd",
  MessageReactionRemove: "messageReactionRemove",
  MessageReactionRemoveAll: "messageReactionRemoveAll",
  MessageReactionRemoveEmoji: "messageReactionRemoveEmoji",
  MessageUpdate: "messageUpdate",
  PresenceUpdate: "presenceUpdate",
  Raw: "raw",
  ShardDisconnect: "shardDisconnect",
  ShardError: "shardError",
  ShardReady: "shardReady",
  ShardReconnecting: "shardReconnecting",
  ShardResume: "shardResume",
  SoundboardSounds: "soundboardSounds",
  StageInstanceCreate: "stageInstanceCreate",
  StageInstanceDelete: "stageInstanceDelete",
  StageInstanceUpdate: "stageInstanceUpdate",
  SubscriptionCreate: "subscriptionCreate",
  SubscriptionDelete: "subscriptionDelete",
  SubscriptionUpdate: "subscriptionUpdate",
  ThreadCreate: "threadCreate",
  ThreadDelete: "threadDelete",
  ThreadListSync: "threadListSync",
  ThreadMemberUpdate: "threadMemberUpdate",
  ThreadMembersUpdate: "threadMembersUpdate",
  ThreadUpdate: "threadUpdate",
  TypingStart: "typingStart",
  UserUpdate: "userUpdate",
  VoiceChannelEffectSend: "voiceChannelEffectSend",
  VoiceServerUpdate: "voiceServerUpdate",
  VoiceStateUpdate: "voiceStateUpdate",
  Warn: "warn",
  WebhooksUpdate: "webhooksUpdate",
};

export interface EventIntentRequirement {
  /** discord.js event string, for example `guildMemberAdd`. */
  event: string;
  ruleId: string;
  /**
   * The event is delivered when at least one of these intents is set.
   * Guild/DM event pairs list both variants so a DM-only bot is not
   * reported as missing the guild intent, and vice versa.
   */
  requiredAnyOf: readonly string[];
  /** Extra documented caveat for this specific event, if any. */
  caveat?: string;
}

function requirement(
  ruleId: string,
  requiredAnyOf: readonly string[],
  events: readonly string[],
  caveats: Readonly<Record<string, string>> = {},
): EventIntentRequirement[] {
  return events.map((event) => {
    const caveat = caveats[event];
    return {
      event,
      ruleId,
      requiredAnyOf,
      ...(caveat !== undefined ? { caveat } : {}),
    };
  });
}

export const EVENT_REQUIREMENTS: readonly EventIntentRequirement[] = [
  // INTENT001 — privileged GuildMembers.
  ...requirement("INTENT001", ["GuildMembers"], [
    "guildMemberAdd",
    "guildMemberRemove",
    "guildMemberUpdate",
  ], {
    guildMemberUpdate:
      "Discord sends guildMemberUpdate for the bot's own member updates even without this intent; updates for other members require it.",
  }),
  // INTENT002 — message events, guild or DM variant.
  ...requirement("INTENT002", ["GuildMessages", "DirectMessages"], [
    "messageCreate",
    "messageUpdate",
    "messageDelete",
  ]),
  // INTENT004 — Guilds.
  ...requirement("INTENT004", ["Guilds"], [
    "guildCreate",
    "guildUpdate",
    "guildDelete",
    "roleCreate",
    "roleUpdate",
    "roleDelete",
    "channelCreate",
    "channelUpdate",
    "channelDelete",
    "threadCreate",
    "threadUpdate",
    "threadDelete",
    "threadListSync",
    "threadMemberUpdate",
    "threadMembersUpdate",
    "stageInstanceCreate",
    "stageInstanceUpdate",
    "stageInstanceDelete",
  ], {
    threadMembersUpdate:
      "Without the privileged GuildMembers intent, threadMembersUpdate only reports the bot's own thread membership changes, not other users'.",
  }),
  // INTENT005 — GuildModeration.
  ...requirement("INTENT005", ["GuildModeration"], [
    "guildAuditLogEntryCreate",
    "guildBanAdd",
    "guildBanRemove",
  ]),
  // INTENT006 — GuildExpressions.
  ...requirement("INTENT006", ["GuildExpressions"], [
    "emojiCreate",
    "emojiUpdate",
    "emojiDelete",
    "stickerCreate",
    "stickerUpdate",
    "stickerDelete",
    "guildSoundboardSoundCreate",
    "guildSoundboardSoundUpdate",
    "guildSoundboardSoundDelete",
    "guildSoundboardSoundsUpdate",
  ]),
  // INTENT007 — GuildIntegrations.
  ...requirement("INTENT007", ["GuildIntegrations"], [
    "guildIntegrationsUpdate",
  ]),
  // INTENT008 — GuildWebhooks.
  ...requirement("INTENT008", ["GuildWebhooks"], ["webhooksUpdate"]),
  // INTENT009 — GuildInvites.
  ...requirement("INTENT009", ["GuildInvites"], [
    "inviteCreate",
    "inviteDelete",
  ]),
  // INTENT010 — GuildVoiceStates.
  ...requirement("INTENT010", ["GuildVoiceStates"], [
    "voiceStateUpdate",
    "voiceChannelEffectSend",
  ]),
  // INTENT011 — privileged GuildPresences.
  ...requirement("INTENT011", ["GuildPresences"], ["presenceUpdate"]),
  // INTENT012 — message reactions, guild or DM variant.
  ...requirement(
    "INTENT012",
    ["GuildMessageReactions", "DirectMessageReactions"],
    [
      "messageReactionAdd",
      "messageReactionRemove",
      "messageReactionRemoveAll",
      "messageReactionRemoveEmoji",
    ],
  ),
  // INTENT013 — typing, guild or DM variant.
  ...requirement("INTENT013", ["GuildMessageTyping", "DirectMessageTyping"], [
    "typingStart",
  ]),
  // INTENT014 — GuildScheduledEvents.
  ...requirement("INTENT014", ["GuildScheduledEvents"], [
    "guildScheduledEventCreate",
    "guildScheduledEventUpdate",
    "guildScheduledEventDelete",
    "guildScheduledEventUserAdd",
    "guildScheduledEventUserRemove",
  ]),
  // INTENT015 — AutoModerationConfiguration.
  ...requirement("INTENT015", ["AutoModerationConfiguration"], [
    "autoModerationRuleCreate",
    "autoModerationRuleUpdate",
    "autoModerationRuleDelete",
  ]),
  // INTENT016 — AutoModerationExecution.
  ...requirement("INTENT016", ["AutoModerationExecution"], [
    "autoModerationActionExecution",
  ]),
  // INTENT017 — message polls, guild or DM variant.
  ...requirement("INTENT017", ["GuildMessagePolls", "DirectMessagePolls"], [
    "messagePollVoteAdd",
    "messagePollVoteRemove",
  ]),
  // INTENT018 — channel pins, guild or DM variant.
  ...requirement("INTENT018", ["Guilds", "DirectMessages"], [
    "channelPinsUpdate",
  ]),
  // INTENT019 — bulk message deletion only happens in guilds.
  ...requirement("INTENT019", ["GuildMessages"], ["messageDeleteBulk"]),
];

const REQUIREMENT_BY_EVENT = new Map(
  EVENT_REQUIREMENTS.map((entry) => [entry.event, entry]),
);

export function requirementForEvent(
  event: string,
): EventIntentRequirement | undefined {
  return REQUIREMENT_BY_EVENT.get(event);
}

/**
 * Message fields gated by the privileged MessageContent intent.
 * `messageCreate` alone never triggers INTENT003; only reading one of
 * these fields in a message handler does.
 */
export const MESSAGE_CONTENT_FIELDS: readonly string[] = [
  "content",
  "embeds",
  "attachments",
  "components",
  "poll",
];
