import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

const bot = { client: new Client({ intents: [GatewayIntentBits.Guilds] }) };
bot.client.on(Events.GuildMemberAdd, () => {});

class Bot {
  client = new Client({ intents: [GatewayIntentBits.Guilds] });
}
new Bot().client.on(Events.GuildMemberAdd, () => {});

class FullBot {
  client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  });
}
new FullBot().client.on(Events.GuildMemberAdd, () => {});

class ThisBot {
  client = new Client({ intents: [GatewayIntentBits.Guilds] });
  register() {
    this.client.on(Events.GuildMemberAdd, () => {});
  }
}
new ThisBot().register();

class ThisFullBot {
  client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  });
  register() {
    this.client.on(Events.GuildMemberAdd, () => {});
  }
}
new ThisFullBot().register();

class ParamPropertyHandler {
  constructor(private client: Client) {}
  register() {
    this.client.on(Events.GuildMemberAdd, () => {});
  }
}
new ParamPropertyHandler(
  new Client({ intents: [GatewayIntentBits.Guilds] }),
).register();

class ExplicitHandler {
  private client: Client;
  constructor(client: Client) {
    this.client = client;
  }
  register() {
    this.client.on(Events.GuildMemberAdd, () => {});
  }
}
new ExplicitHandler(new Client({ intents: [GatewayIntentBits.Guilds] })).register();
new ExplicitHandler(
  new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
  }),
).register();

class OrphanHandler {
  constructor(private client: Client) {}
  register() {
    this.client.on(Events.GuildMemberAdd, () => {});
  }
}
void OrphanHandler;
