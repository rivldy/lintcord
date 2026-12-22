import {
  ChannelType,
  Guild,
  GuildMember,
  TextChannel,
  ThreadChannel,
} from "discord.js";

export async function manage(
  member: GuildMember,
  guild: Guild,
  channel: TextChannel,
  thread: ThreadChannel,
) {
  await member.voice.setMute(true);
  await member.voice.setDeafen(true);
  await member.voice.setChannel(null);
  await guild.scheduledEvents.create({
    name: "event",
    scheduledStartTime: Date.now() + 60_000,
    privacyLevel: 2,
    entityType: 3,
    entityMetadata: { location: "here" },
  });
  await guild.emojis.create({ attachment: "x.png", name: "wave" });
  await thread.setArchived(true);
  await channel.threads.create({
    name: "private",
    type: ChannelType.PrivateThread,
  });
}
