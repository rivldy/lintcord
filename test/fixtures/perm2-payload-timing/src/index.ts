import { EmbedBuilder } from "discord.js";
import type { MessageCreateOptions, TextChannel } from "discord.js";

declare const text: TextChannel;
declare const embed: EmbedBuilder;
declare const dynamic: MessageCreateOptions;
declare const cond: boolean;

export async function run() {
  // Mutation after a send only affects the next send.
  const after: MessageCreateOptions = { content: "hi" };
  await text.send(after);
  after.embeds = [embed];
  await text.send(after);

  const fileAfter: MessageCreateOptions = { content: "hi" };
  await text.send(fileAfter);
  fileAfter.files = ["a.png"];
  await text.send(fileAfter);

  // Mutation before the send is seen.
  const before: MessageCreateOptions = { content: "hi" };
  before.embeds = [embed];
  await text.send(before);

  // Reassignment after a send does not erase that send, and the
  // next send sees the new payload.
  let reassigned: MessageCreateOptions = { embeds: [embed] };
  await text.send(reassigned);
  reassigned = { content: "plain" };
  await text.send(reassigned);

  // Mutation inside another (uncalled) function is ignored, even
  // though it is written before the send.
  const never: MessageCreateOptions = { content: "hi" };
  function later() {
    never.embeds = [embed];
  }
  await text.send(never);
  void later;

  // Delete before the send removes the field; delete after does not
  // affect the earlier send.
  const deleted: MessageCreateOptions = { embeds: [embed] };
  delete deleted.embeds;
  await text.send(deleted);

  const deletedAfter: MessageCreateOptions = { embeds: [embed] };
  await text.send(deletedAfter);
  delete deletedAfter.embeds;
  await text.send(deletedAfter);

  // A conditional delete may not run, so embeds may still be sent.
  const conditional: MessageCreateOptions = { embeds: [embed] };
  if (cond) {
    delete conditional.embeds;
  }
  await text.send(conditional);

  // Spread of a known payload without embeds does not erase embeds;
  // an explicit empty embeds or a dynamic spread does overwrite.
  await text.send({ embeds: [embed], ...{ content: "hi" } });
  await text.send({ embeds: [embed], ...{ embeds: [] } });
  await text.send({ embeds: [embed], ...dynamic });
  await text.send({ ...dynamic, embeds: [embed] });

  // The same timing through a spread variable: before the mutation
  // the known spread has no embeds key, after it explicitly clears.
  const spread: MessageCreateOptions = { content: "hi" };
  await text.send({ embeds: [embed], ...spread });
  spread.embeds = [];
  await text.send({ embeds: [embed], ...spread });
}
