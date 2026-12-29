import { Client, Events, GatewayIntentBits } from "discord.js";
import {
  Client as BarrelClient,
  Events as BarrelEvents,
  GatewayIntentBits as BarrelBits,
} from "./barrel.js";
import {
  Client as StarClient,
  Events as StarEvents,
  GatewayIntentBits as StarBits,
} from "./barrel-star.js";
import { MyClient, MyEvents, MyBits } from "./barrel-alias.js";

const barrel = new BarrelClient({ intents: [BarrelBits.Guilds] });
barrel.on(BarrelEvents.GuildMemberAdd, () => {});

const star = new StarClient({ intents: [StarBits.Guilds] });
star.on(StarEvents.GuildMemberAdd, () => {});

const aliasedBarrel = new MyClient({ intents: [MyBits.Guilds] });
aliasedBarrel.on(MyEvents.GuildMemberAdd, () => {});

const RequireClient = require("discord.js").Client;
const RequireEvents = require("discord.js").Events;
const RequireBits = require("discord.js").GatewayIntentBits;
const required = new RequireClient({ intents: [RequireBits.Guilds] });
required.on(RequireEvents.GuildMemberAdd, () => {});

const C = Client;
new C({ intents: [GatewayIntentBits.Guilds] }).on(
  Events.GuildMemberAdd,
  () => {},
);

const Base = Client;
class Bot extends Base {
  constructor() {
    super({ intents: [GatewayIntentBits.Guilds] });
  }
}
new Bot().on(Events.GuildMemberAdd, () => {});

const G2 = GatewayIntentBits;
const bitsClient = new Client({ intents: [G2.Guilds] });
bitsClient.on(Events.GuildMemberAdd, () => {});

const E2 = Events;
const eventsClient = new Client({ intents: [GatewayIntentBits.Guilds] });
eventsClient.on(E2.GuildMemberAdd, () => {});

const { GuildMemberAdd } = Events;
const destructuredClient = new Client({
  intents: [GatewayIntentBits.Guilds],
});
destructuredClient.on(GuildMemberAdd, () => {});
