import {
  ChatInputCommandInteraction,
  GuildMember,
  User,
} from "discord.js";

const fake = {
  timeout: async () => {},
  ban: async () => {},
  send: async () => {},
  delete: async () => {},
};

export async function handle(
  user: User,
  member: GuildMember,
  interaction: ChatInputCommandInteraction,
) {
  await fake.timeout();
  await fake.ban();
  await fake.send();
  await fake.delete();
  await user.send("dm");
  await member.send("dm");
  await interaction.reply("pong");
}
