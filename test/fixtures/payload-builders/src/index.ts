import {
  ChatInputCommandInteraction,
  EmbedBuilder,
  MessageCreateOptions,
  TextChannel,
} from "discord.js";
import {
  conditionalPayload,
  emptyPayload,
  messagePayload,
  noticePayload,
  passthroughPayload,
  payloads,
  PayloadFactory,
  reportPayload,
} from "./payloads.js";

function unknownPayload(payload: MessageCreateOptions) {
  return payload;
}

export async function handle(
  channel: TextChannel,
  interaction: ChatInputCommandInteraction,
  dynamicPayload: MessageCreateOptions,
) {
  const embed = new EmbedBuilder().setTitle("report");
  await channel.send(reportPayload(embed));
  await channel.send({ ...noticePayload(embed) });
  const payload = reportPayload(embed);
  await channel.send(payload);
  await channel.send({ ...reportPayload(embed), embeds: [] });
  await channel.send({ embeds: [embed], ...emptyPayload() });
  await channel.send(payloads.filePayload());
  await channel.send(PayloadFactory.embedPayload(embed));
  await channel.send(conditionalPayload(embed, true));
  await channel.send(passthroughPayload({ files: ["chart.png"] }));
  await channel.send(messagePayload(channel, embed));
  await channel.send(dynamicPayload);
  await channel.send(unknownPayload(dynamicPayload));
  await interaction.editReply({ ...reportPayload(embed) });
}
