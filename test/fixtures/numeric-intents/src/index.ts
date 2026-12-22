import { Client, Events } from "discord.js";

const client = new Client({ intents: (1 << 0) | (1 << 1) });

client.on(Events.GuildMemberAdd, (member) => {
  console.log(member.user.tag);
});
