import { EmbedBuilder } from "discord.js";
import type { DMChannel, GuildMember, TextChannel } from "discord.js";

declare const text: TextChannel;
declare const dm: DMChannel;
declare const member: GuildMember;
declare const embed: EmbedBuilder;
declare const unknownObject: {
  send(options: { embeds: EmbedBuilder[] }): Promise<void>;
};

export async function run() {
  const { send } = text;
  await send.call(text, { embeds: [embed] });
  await send({ embeds: [embed] });
  await send.apply(text, [{ embeds: [embed] }]);

  const { send: alias } = text;
  await alias.call(text, { embeds: [embed] });
  const chained = alias;
  await chained({ embeds: [embed] });

  const extracted = text.send;
  await extracted.call(text, { embeds: [embed] });
  await extracted({ content: "hi" });

  const bound = text.send.bind(text, { embeds: [embed] });
  await bound();

  // The catalogue generally, not just send.
  const { timeout } = member;
  await timeout.call(member, 60_000);
  const kick = member.kick;
  await kick();
  const { edit } = member;
  await edit({ roles: [] });

  // The explicit receiver decides: calling on a DM needs no guild
  // permission, even for a method extracted from a guild channel.
  const { send: dmSend } = dm;
  await dmSend.call(dm, { embeds: [embed] });
  await send.call(dm, { embeds: [embed] });

  // Unknown origin and reassigned aliases are not reported.
  const { send: unknownSend } = unknownObject;
  await unknownSend({ embeds: [embed] });
  let reassigned = text.send;
  reassigned = unknownObject.send as typeof text.send;
  await reassigned({ embeds: [embed] });
}
