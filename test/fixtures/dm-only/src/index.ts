import { Client, Events, GatewayIntentBits } from "discord.js";

const client = new Client({
  intents: [GatewayIntentBits.DirectMessages],
});

client.on(Events.MessageCreate, (message) => {
  console.log(message.content);
});
