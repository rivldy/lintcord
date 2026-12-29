import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";
import { ImportedEvents } from "./constants.js";

const E = { MemberAdd: "guildMemberAdd" } as const;
const client = new Client({ intents: [GatewayIntentBits.Guilds] });
client.on(E.MemberAdd, () => {});

enum EventNames {
  MemberAdd = "guildMemberAdd",
}
client.on(EventNames.MemberAdd, () => {});

const E2 = { MemberAdd: Events.GuildMemberAdd } as const;
client.on(E2.MemberAdd, () => {});

client.on(ImportedEvents.MemberAdd, () => {});

const { MemberAdd } = E;
client.on(MemberAdd, () => {});

const G = E;
client.on(G.MemberAdd, () => {});
