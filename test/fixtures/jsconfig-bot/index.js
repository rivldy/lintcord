const { Client, GatewayIntentBits, Events } = require("discord.js");

const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.on(Events.GuildMemberAdd, () => {});
client.on(Events.MessageCreate, async (message) => {
  await message.channel.send({ embeds: [{}] });
});
