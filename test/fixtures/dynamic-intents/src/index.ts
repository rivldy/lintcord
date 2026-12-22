import { Client, Events } from "discord.js";

declare function loadIntents(): number[];

const client = new Client({ intents: loadIntents() });

client.on(Events.GuildMemberAdd, (member) => {
  console.log(member.user.tag);
});
