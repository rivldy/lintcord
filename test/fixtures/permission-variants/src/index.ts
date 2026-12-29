import {
  ChannelType,
  DMChannel,
  EmbedBuilder,
  ForumChannel,
  Guild,
  GuildMember,
  Message,
  MessageReaction,
  NewsChannel,
  StageChannel,
  TextChannel,
  VoiceChannel,
} from "discord.js";

declare const dynamicOptions: Record<string, unknown>;

export async function run(
  member: GuildMember,
  guild: Guild,
  text: TextChannel,
  forum: ForumChannel,
  dm: DMChannel,
  message: Message,
  reaction: MessageReaction,
  news: NewsChannel,
  voice: VoiceChannel,
  stage: StageChannel,
) {
  const embed = new EmbedBuilder().setTitle("x");
  // GuildMember.edit argument-sensitive fields.
  await member.edit({ nick: "n" });
  await member.edit({ communicationDisabledUntil: new Date() });
  await member.edit({ roles: [] });
  await member.edit({ channel: voice });
  await member.edit({ reason: "only" });
  await member.edit(dynamicOptions);
  // Forum thread starter payload.
  await forum.threads.create({
    name: "t",
    message: { content: "hi", embeds: [embed], files: ["a.png"] },
  });
  // DM message manager: no guild permission, no ViewChannel from this.
  await dm.messages.fetch();
  await dm.messages.pin("123");
  // Payload mutation and reassignment.
  const payload: { content?: string; embeds?: EmbedBuilder[] } = {
    content: "hi",
  };
  payload.embeds = [embed];
  await text.send(payload);
  let reassigned: { content?: string; embeds?: EmbedBuilder[] } = {
    embeds: [embed],
  };
  reassigned = { content: "plain" };
  await text.send(reassigned);
  // Numeric thread types.
  await text.threads.create({ name: "a", type: 12 });
  await text.threads.create({ name: "b", type: 11 });
  await text.threads.create({ name: "c", type: ChannelType.PrivateThread });
  // Element-access send.
  await text["send"]("hello");
  // Catalogue additions.
  await message.crosspost();
  await message.suppressEmbeds();
  await message.reactions.removeAll();
  await reaction.users.remove("123");
  await message.startThread({ name: "thread" });
  await guild.bans.fetch();
  await guild.fetchWebhooks();
  await guild.fetchVanityData();
  await guild.autoModerationRules.fetch();
  await guild.disableInvites();
  await guild.editOnboarding({ enabled: true });
  await guild.editWelcomeScreen({ enabled: true });
  await text.clone();
  await guild.channels.setPositions([]);
  await voice.bulkDelete(10);
  await stage.bulkDelete(10);
  await news.addFollower(text);
  await guild.stageInstances.create(stage, { topic: "live" });
  await guild.stageInstances.edit(stage, { topic: "live2" });
  await guild.stageInstances.delete(stage);
  await member.voice.setSuppressed(true);
  await text.messages.react("123", "👍");
  await text.messages.crosspost("123");
  // message.channel annotation fallback (any-of send).
  await message.channel.send("hi");
  // guild.soundboardSounds manager.
  await guild.soundboardSounds.create({
    name: "horn",
    sound: Buffer.from(""),
  });
}

// Annotation-only receivers.
class Announcer {
  private channel!: TextChannel;
  async announce() {
    await this.channel.send("hello");
  }
}
void new Announcer();

declare function getChannel(): TextChannel;
export async function viaReturn() {
  await getChannel().send("hello");
}
