import { Guild, GuildMember } from "discord.js";

export async function moderate(member: GuildMember, guild: Guild) {
  await member.timeout(60_000, "spam");
  await member.kick("spam");
  await member.ban({ reason: "spam" });
  await member.roles.add("123456789");
  await member.setNickname("timed out");
  await guild.bans.create("987654321", { reason: "raid" });
}
