import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

declare const cond: boolean;
declare function makeClient(): Client;

let bits = 2;
bits = 1;
const c1 = new Client({ intents: bits });
c1.on(Events.GuildMemberAdd, () => {});

let bits2 = 1;
bits2 = 2;
const c2 = new Client({ intents: bits2 });
c2.on(Events.GuildMemberAdd, () => {});

const eventClient = new Client({ intents: [GatewayIntentBits.Guilds] });
let eventName = "guildMemberAdd";
eventName = "clientReady";
eventClient.on(eventName, () => {});
let eventName2 = "clientReady";
eventName2 = "guildMemberAdd";
eventClient.on(eventName2, () => {});

let reassigned = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
reassigned = new Client({ intents: [GatewayIntentBits.Guilds] });
reassigned.on(Events.GuildMemberAdd, () => {});

let reassignedFull = new Client({ intents: [GatewayIntentBits.Guilds] });
reassignedFull = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
reassignedFull.on(Events.GuildMemberAdd, () => {});

let beforeReassign = new Client({ intents: [GatewayIntentBits.Guilds] });
beforeReassign.on(Events.GuildMemberAdd, () => {});
beforeReassign = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});

const a = new Client({ intents: [GatewayIntentBits.Guilds] });
let b = a;
b = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
a.on(Events.GuildMemberAdd, () => {});
b.on(Events.GuildMemberAdd, () => {});

const a2 = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
let b2 = a2;
b2 = makeClient();
a2.on(Events.GuildMemberAdd, () => {});
b2.on(Events.GuildMemberAdd, () => {});

let conditionalClient = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
if (cond) {
  conditionalClient = new Client({ intents: [GatewayIntentBits.Guilds] });
}
conditionalClient.on(Events.GuildMemberAdd, () => {});
