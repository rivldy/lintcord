import { Client, Events, GatewayIntentBits } from "discord.js";

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});

client.on(Events.GuildMemberAdd, (member) => {
  console.log(`Welcome, ${member.user.tag}!`);
});

void client.login(process.env.DISCORD_TOKEN);
