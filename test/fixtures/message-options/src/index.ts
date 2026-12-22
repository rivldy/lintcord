import {
  EmbedBuilder,
  GuildTextBasedChannel,
  Message,
  TextBasedChannel,
  TextChannel,
} from "discord.js";

export async function handle(
  channel: TextChannel,
  message: Message,
  anyChannel: TextBasedChannel,
  guildChannel: GuildTextBasedChannel,
) {
  const embed = new EmbedBuilder().setTitle("report");
  await channel.send({ embeds: [embed], files: ["chart.png"] });
  await message.reply({ embeds: [embed] });
  await channel.messages.fetch({ limit: 50 });
  await anyChannel.send("hello");
  await guildChannel.send({ content: "hi", embeds: [] });
}
