import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";
import type { Message } from "discord.js";

function logContent(m: Message) {
  console.log(m.content);
}
function identity(m: Message) {
  return m;
}
const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});
client.on(Events.MessageCreate, logContent);
client.on(Events.MessageCreate, (message) => logContent(message));
client.on(Events.MessageCreate, (message) => {
  const helper = (m: Message) => console.log(m.content);
  helper(message);
});
client.on(Events.MessageCreate, (message) => {
  console.log(identity(message).content);
});
client.on(Events.MessageCreate, (message) => {
  [message].forEach((m) => console.log(m.content));
});
