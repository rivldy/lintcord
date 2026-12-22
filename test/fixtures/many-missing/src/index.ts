import { Client, Events, GatewayIntentBits } from "discord.js";

const client = new Client({ intents: [GatewayIntentBits.Guilds] });

client.on(Events.PresenceUpdate, () => {});
client.on(Events.VoiceStateUpdate, () => {});
client.on(Events.GuildBanAdd, () => {});
client.on(Events.InteractionCreate, () => {});
client.once(Events.ClientReady, () => {});
