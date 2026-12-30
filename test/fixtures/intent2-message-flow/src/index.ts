import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";
import type { Message } from "discord.js";

declare const cond: boolean;
declare const other: Message;
const client = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
  ],
});

client.on(Events.MessageCreate, (message) => {
  const neverCalled = () => message.content;
  void neverCalled;
});

client.on(Events.MessageCreate, (message) => {
  let msg = other;
  if (cond) msg = message;
  console.log(msg.content);
});

const handlers = {
  onMessage(message: Message) {
    console.log(message.content);
  },
};
client.on(Events.MessageCreate, handlers.onMessage.bind(handlers));

const h1 = (message: Message) => console.log(message.content);
const h2 = (message: Message) => console.log(message.id);
client.on(Events.MessageCreate, cond ? h1 : h2);

client.on(Events.MessageCreate, (message) => {
  if (message.guild) return;
  console.log(message.content);
});

client.on(Events.MessageCreate, (message) => {
  if (!message.mentions.has(message.client.user.id)) return;
  console.log(message.content);
});
