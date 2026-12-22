import { Client, GatewayIntentBits } from "discord.js";

declare function pickEvent(): string;

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.on(pickEvent(), () => {
  console.log("something happened");
});
