import { Client, Events, GatewayIntentBits } from "discord.js";

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.on(Events.GuildMemberAdd, (member) => {
  console.log(`Welcome, ${member.user.tag}!`);
});
