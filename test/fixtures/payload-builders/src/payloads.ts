import { EmbedBuilder, MessageCreateOptions, MessagePayload, TextChannel } from "discord.js";

export function reportPayload(embed: EmbedBuilder) {
  const payload = { embeds: [embed], files: ["chart.png"] };
  return payload;
}

export const noticePayload = (embed: EmbedBuilder) => ({ embeds: [embed] });

export function emptyPayload() {
  return { embeds: [], files: [] };
}

export function conditionalPayload(embed: EmbedBuilder, withFile: boolean) {
  if (withFile) {
    return { files: ["chart.png"] };
  }
  return { embeds: [embed] };
}

export function passthroughPayload(payload: MessageCreateOptions) {
  return { ...payload, content: "report" };
}

export const payloads = {
  filePayload() {
    return { files: ["chart.png"] };
  },
};

export class PayloadFactory {
  static embedPayload(embed: EmbedBuilder) {
    return { embeds: [embed] };
  }
}

export function messagePayload(channel: TextChannel, embed: EmbedBuilder) {
  return new MessagePayload(channel, { embeds: [embed], files: ["chart.png"] });
}
