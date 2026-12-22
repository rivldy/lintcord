import { Events } from "discord.js";
import { client } from "./client.js";

client.on(Events.GuildMemberAdd, (member) => {
  console.log(member.user.tag);
});
