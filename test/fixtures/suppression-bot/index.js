const { Client, GatewayIntentBits, Events } = require("discord.js");

const client = new Client({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages] });
client.on(Events.MessageCreate, async (message) => {
  // lintcord-disable-next-line PERM028
  await message.channel.send({ embeds: [{}] });
  await message.channel.send({ embeds: [{}] }); // lintcord-disable-line
});
