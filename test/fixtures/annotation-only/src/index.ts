import { GuildMember } from "discord.js";

export async function moderate(member: GuildMember) {
  await member.timeout(60_000);
  await member.roles.add("123456789");
}
