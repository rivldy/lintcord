import { Client as DClient, GatewayIntentBits as G } from "discord.js";
import { baseIntents } from "./config.js";

const client = new DClient({ intents: [...baseIntents, G.GuildMessages] });

client.once("guildMemberRemove", (member) => {
  console.log(`${member.user.tag} left`);
});
