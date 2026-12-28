import * as Discord from "discord.js";
import {
  Client,
  Events,
  GatewayIntentBits,
  IntentsBitField,
} from "discord.js";

declare const dynamicOptions: Record<string, unknown>;
declare const dynamicIntents: GatewayIntentBits[];

// Subclass setting intents through super({...}): no false INTENT001.
class Bot extends Client {
  constructor() {
    super({ intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers] });
  }
}
const bot = new Bot();
bot.on(Events.GuildMemberAdd, () => {});

// Subclass of a subclass, missing the intent: INTENT001.
class BareBot extends Client {
  constructor() {
    super({ intents: [GatewayIntentBits.Guilds] });
  }
}
class SubBot extends BareBot {}
const subBot = new SubBot();
subBot.on(Events.GuildMemberAdd, () => {});

// Subclass forwarding constructor options.
class ForwardBot extends Client {
  constructor(options: { intents: GatewayIntentBits[] }) {
    super(options);
  }
}
const forwardBot = new ForwardBot({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
forwardBot.on(Events.GuildMemberAdd, () => {});

// Unresolvable spread after intents: unknown, not an error.
const spreadClient = new Client({
  intents: [GatewayIntentBits.Guilds],
  ...dynamicOptions,
});
spreadClient.on(Events.GuildMemberAdd, () => {});

// Quoted key and nested spread.
const nested = { inner: { intents: [GatewayIntentBits.GuildMembers] } };
const quotedClient = new Client({
  "intents": [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
quotedClient.on(Events.GuildMemberAdd, () => {});
const nestedSpreadClient = new Client({ ...{ ...nested.inner } });
nestedSpreadClient.on(Events.GuildMemberAdd, () => {});

// Getter intents.
const getterClient = new Client({
  get intents() {
    return [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers];
  },
});
getterClient.on(Events.GuildMemberAdd, () => {});

// Element access on Events and GatewayIntentBits.
const elementClient = new Client({
  intents: [GatewayIntentBits["Guilds"], GatewayIntentBits["GuildMembers"]],
});
elementClient.on(Events["GuildMemberAdd"], () => {});

// Namespace IntentsBitField, and .remove() applied.
const namespaceClient = new Client({
  intents: new Discord.IntentsBitField([
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
  ]),
});
namespaceClient.on(Events.GuildMemberAdd, () => {});
const removedClient = new Client({
  intents: new IntentsBitField([
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMembers,
  ]).remove(GatewayIntentBits.GuildMembers),
});
removedClient.on(Events.GuildMemberAdd, () => {});

// Mutations after declaration.
const pushedIntents = [GatewayIntentBits.Guilds];
pushedIntents.push(GatewayIntentBits.GuildMembers);
const pushedClient = new Client({ intents: pushedIntents });
pushedClient.on(Events.GuildMemberAdd, () => {});

const bits = new IntentsBitField([GatewayIntentBits.Guilds]);
bits.add(GatewayIntentBits.GuildMembers);
const bitsClient = new Client({ intents: bits });
bitsClient.on(Events.GuildMemberAdd, () => {});

const optionsClient = new Client({ intents: [GatewayIntentBits.Guilds] });
optionsClient.options.intents.add(GatewayIntentBits.GuildMembers);
optionsClient.on(Events.GuildMemberAdd, () => {});

// Reassigned client: ambiguous, unknown instead of a definite error.
let reassigned = new Client({ intents: [GatewayIntentBits.Guilds] });
reassigned = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
});
reassigned.on(Events.GuildMemberAdd, () => {});

// Reassigned intents: union can satisfy, still not a definite error.
let mutableIntents: GatewayIntentBits[] = [GatewayIntentBits.Guilds];
mutableIntents = [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers];
const mutableClient = new Client({ intents: mutableIntents });
mutableClient.on(Events.GuildMemberAdd, () => {});

// Dynamic intents stay unknown.
const dynamicClient = new Client({ intents: dynamicIntents });
dynamicClient.on(Events.GuildMemberAdd, () => {});
