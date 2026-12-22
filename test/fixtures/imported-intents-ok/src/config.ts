import { GatewayIntentBits } from "discord.js";

const base = [GatewayIntentBits.Guilds];
export const intents = [...base, GatewayIntentBits.GuildMembers];
