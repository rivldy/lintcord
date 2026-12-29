import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

declare function loadClient(): Client;

function registerEvents(client: Client) {
  client.on(Events.GuildMemberAdd, () => {});
}
registerEvents(new Client({ intents: [GatewayIntentBits.Guilds] }));
registerEvents(
  new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  }),
);

const registerArrow = (client: Client) =>
  client.on(Events.GuildMemberAdd, () => {});
registerArrow(new Client({ intents: [GatewayIntentBits.Guilds] }));

export function registerExternal(client: Client) {
  client.on(Events.GuildMemberAdd, () => {});
}

function makeClient() {
  return new Client({ intents: [GatewayIntentBits.Guilds] });
}
const made = makeClient();
made.on(Events.GuildMemberAdd, () => {});

const makeArrow = () => new Client({ intents: [GatewayIntentBits.Guilds] });
makeArrow().on(Events.GuildMemberAdd, () => {});

class Factory {
  static create() {
    return new Client({ intents: [GatewayIntentBits.Guilds] });
  }
}
Factory.create().on(Events.GuildMemberAdd, () => {});

function makeWith(intents: GatewayIntentBits[]) {
  return new Client({ intents });
}
makeWith([GatewayIntentBits.Guilds]).on(Events.GuildMemberAdd, () => {});
makeWith([GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers]).on(
  Events.GuildMemberAdd,
  () => {},
);

const loaded = loadClient();
loaded.on(Events.GuildMemberAdd, () => {});
