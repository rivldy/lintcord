import { DMChannel, EmbedBuilder, TextChannel } from "discord.js";
import type { ThreadChannel } from "discord.js";

declare const textOrDm: TextChannel | DMChannel;
declare const threadOrDm: ThreadChannel | DMChannel;
declare const textOrThread: TextChannel | ThreadChannel;
declare const dm: DMChannel;
declare const embed: EmbedBuilder;

export async function run() {
  // Only one guild kind in the union: that kind's permission alone,
  // not an any-of with the other kind.
  await textOrDm.send({ embeds: [embed] });
  await threadOrDm.send({ embeds: [embed] });

  // Both guild kinds: a genuine any-of.
  await textOrThread.send("hi");

  // DM alone needs no guild permission.
  await dm.send({ embeds: [embed] });
}

export async function narrowedToDm(channel: TextChannel | DMChannel) {
  if (channel instanceof TextChannel) {
    return;
  }
  await channel.send({ embeds: [embed] });
}

export async function narrowedToGuild(channel: TextChannel | DMChannel) {
  if (channel instanceof DMChannel) {
    return;
  }
  await channel.send({ embeds: [embed] });
}

export async function narrowedToThread(channel: ThreadChannel | DMChannel) {
  if (channel instanceof DMChannel) {
    return;
  }
  await channel.send("hi");
}
