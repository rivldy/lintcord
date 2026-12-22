import { Message, TextChannel, ThreadChannel } from "discord.js";

export async function handle(
  message: Message,
  channel: TextChannel,
  thread: ThreadChannel,
) {
  await message.delete();
  await message.react("👍");
  await message.pin();
  await channel.send("hello");
  await thread.send("hello thread");
  await channel.bulkDelete(10);
}
