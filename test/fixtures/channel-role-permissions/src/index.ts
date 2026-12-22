import { Guild, Role, TextChannel } from "discord.js";

export async function manage(channel: TextChannel, role: Role, guild: Guild) {
  await channel.setTopic("new topic");
  await channel.createInvite({ maxAge: 3600 });
  await channel.createWebhook({ name: "hook" });
  await channel.permissionOverwrites.edit(role, { SendMessages: false });
  await role.edit({ name: "moderator" });
  await guild.roles.create({ name: "helper" });
  await guild.edit({ name: "new guild name" });
  await channel.delete();
}
