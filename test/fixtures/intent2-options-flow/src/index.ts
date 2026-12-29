import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

declare const cond: boolean;
declare const dynamicOptions: Record<string, unknown>;
declare const dynamicFlag: GatewayIntentBits;

const replaced = {
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
};
replaced.intents = [GatewayIntentBits.Guilds];
const c1 = new Client(replaced);
c1.on(Events.GuildMemberAdd, () => {});

let spreadReassigned = {
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
};
spreadReassigned = { intents: [GatewayIntentBits.Guilds] };
const c2 = new Client({ ...spreadReassigned });
c2.on(Events.GuildMemberAdd, () => {});

const spreadMutated = {
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
};
spreadMutated.intents = [GatewayIntentBits.Guilds];
const c3 = new Client({ ...spreadMutated });
c3.on(Events.GuildMemberAdd, () => {});

const assigned = {
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
};
Object.assign(assigned, { intents: [GatewayIntentBits.Guilds] });
const c4 = new Client(assigned);
c4.on(Events.GuildMemberAdd, () => {});

const deleted: { intents?: GatewayIntentBits[] } = {
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
};
delete deleted.intents;
const c5 = new Client(deleted as { intents: GatewayIntentBits[] });
c5.on(Events.GuildMemberAdd, () => {});

const c6 = new Client({
  get intents() {
    if (cond) {
      return [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers];
    }
    return [GatewayIntentBits.Guilds];
  },
});
c6.on(Events.GuildMemberAdd, () => {});

const c7 = new Client({
  get intents() {
    return [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers];
  },
});
c7.on(Events.GuildMemberAdd, () => {});

const c8 = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  ...dynamicOptions,
});
c8.on(Events.GuildMemberAdd, () => {});

const c9 = new Client({
  intents: new IntentsBitField([
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
  ]).remove(dynamicFlag),
});
c9.on(Events.GuildMemberAdd, () => {});

const c10 = new Client({
  intents: [GatewayIntentBits.GuildMembers, dynamicFlag],
});
c10.on(Events.GuildMemberAdd, () => {});

const c11 = new Client({
  intents: [GatewayIntentBits.Guilds, dynamicFlag],
});
c11.on(Events.GuildMemberAdd, () => {});
