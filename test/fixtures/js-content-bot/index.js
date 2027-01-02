const { Client, GatewayIntentBits, Events } = require("discord.js");

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.on(Events.MessageCreate, (message) => {
  if (message.content === "!ping") {
    message.channel.send("pong");
  }
});
