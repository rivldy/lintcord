import { Client, Events, GatewayIntentBits } from "discord.js";
import type { Message } from "discord.js";

function ensureUniqueNames(
  names: string[],
  visit: (name: string) => void,
): void {
  const [first, ...rest] = names;
  if (first === undefined) {
    return;
  }
  visit(first);
  ensureUniqueNames(rest, visit);
}

function registerMemberEvents(client: Client) {
  client.on(Events.GuildMemberAdd, () => {});
}

async function announce(message: Message) {
  await message.channel.send("hi");
}

function registerMessageEvents(client: Client) {
  ensureUniqueNames(["a", "b"], () => registerMessageEvents(client));
  client.on(Events.MessageCreate, announce);
}

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
registerMemberEvents(client);
registerMessageEvents(client);
