import { Client, Events, GatewayIntentBits } from "discord.js";

const welcomeBot = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
const loggerBot = new Client({
  intents: [GatewayIntentBits.Guilds],
});

welcomeBot.on(Events.GuildMemberAdd, (member) => {
  console.log(`welcome ${member.user.tag}`);
});
loggerBot.on(Events.GuildMemberAdd, (member) => {
  console.log(`log ${member.user.tag}`);
});
