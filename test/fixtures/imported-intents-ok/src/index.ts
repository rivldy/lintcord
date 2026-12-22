import { Client, Events } from "discord.js";
import { intents } from "./config.js";

const client = new Client({ intents });

client.on(Events.GuildMemberAdd, (member) => {
  console.log(member.user.tag);
});
