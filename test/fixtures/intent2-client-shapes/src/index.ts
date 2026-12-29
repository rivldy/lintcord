import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

declare const cond: boolean;

const { client: destructured } = {
  client: new Client({ intents: [GatewayIntentBits.Guilds] }),
};
destructured.on(Events.GuildMemberAdd, () => {});

const ternary = cond
  ? new Client({ intents: [GatewayIntentBits.Guilds] })
  : new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
    });
ternary.on(Events.GuildMemberAdd, () => {});

const clients = [new Client({ intents: [GatewayIntentBits.Guilds] })];
clients[0]?.on(Events.GuildMemberAdd, () => {});
