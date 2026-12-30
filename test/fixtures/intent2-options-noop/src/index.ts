import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

const c1 = new Client({ intents: [GatewayIntentBits.Guilds] });
c1.options.intents.add(GatewayIntentBits.GuildMembers);
c1.on(Events.GuildMemberAdd, () => {});

const c2 = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
c2.options.intents.remove(GatewayIntentBits.GuildMembers);
c2.on(Events.GuildMemberAdd, () => {});

const c3 = new Client({ intents: [GatewayIntentBits.Guilds] });
c3.options.intents = c3.options.intents.add(GatewayIntentBits.GuildMembers);
c3.on(Events.GuildMemberAdd, () => {});

const c4 = new Client({ intents: [GatewayIntentBits.Guilds] });
const added = c4.options.intents.add(GatewayIntentBits.GuildMembers);
void added;
c4.on(Events.GuildMemberAdd, () => {});

const c5 = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
const removed = c5.options.intents.remove(GatewayIntentBits.GuildMembers);
void removed;
c5.on(Events.GuildMemberAdd, () => {});

const c6 = new Client({ intents: [GatewayIntentBits.Guilds] });
await c6.login("token");
c6.options.intents = c6.options.intents.add(GatewayIntentBits.GuildMembers);
c6.on(Events.GuildMemberAdd, () => {});

const c7 = new Client({ intents: [GatewayIntentBits.Guilds] });
c7.on(Events.GuildMemberAdd, () => {});
c7.options.intents = c7.options.intents.add(GatewayIntentBits.GuildMembers);
void c7.login("token");
