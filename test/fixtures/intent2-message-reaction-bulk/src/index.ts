import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

const reactionClient = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessageReactions],
});
reactionClient.on(Events.MessageReactionAdd, (reaction) => {
  console.log(reaction.message.content);
});
reactionClient.on(Events.MessageReactionRemove, (reaction) => {
  console.log(reaction.message.embeds);
});

const dmReactionClient = new Client({
  intents: [GatewayIntentBits.DirectMessageReactions],
});
dmReactionClient.on(Events.MessageReactionAdd, (reaction) => {
  console.log(reaction.message.content);
});

const bulkClient = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});
bulkClient.on(Events.MessageBulkDelete, (messages) => {
  console.log(messages.first()?.content);
  messages.forEach((m) => console.log(m.content));
});

const bulkFullClient = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.MessageContent,
  ],
});
bulkFullClient.on(Events.MessageBulkDelete, (messages) => {
  console.log(messages.first()?.content);
});
