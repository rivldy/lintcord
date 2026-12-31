import { EmbedBuilder, MessagePayload } from "discord.js";
import type { MessageCreateOptions, TextChannel } from "discord.js";

declare const text: TextChannel;
declare const embed: EmbedBuilder;
declare const cache: Record<string, number>;

export async function run() {
  // The extra argument of MessagePayload.create must not leak into
  // later uses of the shared base payload: only the first send
  // carries embeds.
  const shared: MessageCreateOptions = { content: "hi" };
  await text.send(MessagePayload.create(text, shared, { embeds: [embed] }));
  await text.send(shared);

  // Reading a payload variable as an index expression is not a
  // write to it: the embeds stay known.
  const indexed: MessageCreateOptions = { embeds: [embed] };
  cache[JSON.stringify(indexed)] = 1;
  await text.send(indexed);
}
