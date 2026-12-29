import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

declare const cond: boolean;

const pushedAfter = [GatewayIntentBits.Guilds];
const c1 = new Client({ intents: pushedAfter });
pushedAfter.push(GatewayIntentBits.GuildMembers);
c1.on(Events.GuildMemberAdd, () => {});

const bitsAfter = new IntentsBitField([GatewayIntentBits.Guilds]);
const c2 = new Client({ intents: bitsAfter });
bitsAfter.add(GatewayIntentBits.GuildMembers);
c2.on(Events.GuildMemberAdd, () => {});

const bitsRemovedAfter = new IntentsBitField([
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMembers,
]);
const c3 = new Client({ intents: bitsRemovedAfter });
bitsRemovedAfter.remove(GatewayIntentBits.GuildMembers);
c3.on(Events.GuildMemberAdd, () => {});

const conditionalPush = [GatewayIntentBits.Guilds];
if (cond) conditionalPush.push(GatewayIntentBits.GuildMembers);
const c4 = new Client({ intents: conditionalPush });
c4.on(Events.GuildMemberAdd, () => {});

const conditionalRemove = new IntentsBitField([
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMembers,
]);
if (cond) conditionalRemove.remove(GatewayIntentBits.GuildMembers);
const c5 = new Client({ intents: conditionalRemove });
c5.on(Events.GuildMemberAdd, () => {});

const deadPush = [GatewayIntentBits.Guilds];
function neverCalled() {
  deadPush.push(GatewayIntentBits.GuildMembers);
}
void neverCalled;
const c6 = new Client({ intents: deadPush });
c6.on(Events.GuildMemberAdd, () => {});

const pushedBefore = [GatewayIntentBits.Guilds];
pushedBefore.push(GatewayIntentBits.GuildMembers);
const c7 = new Client({ intents: pushedBefore });
c7.on(Events.GuildMemberAdd, () => {});

const popped = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers];
popped.pop();
const c8 = new Client({ intents: popped });
c8.on(Events.GuildMemberAdd, () => {});

const spliced = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers];
spliced.splice(1, 1);
const c9 = new Client({ intents: spliced });
c9.on(Events.GuildMemberAdd, () => {});
