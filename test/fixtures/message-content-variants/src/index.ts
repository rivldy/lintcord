import { Client, Events, GatewayIntentBits, Message } from "discord.js";

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

// Alias: const msg = message; msg.content — INTENT003.
client.on(Events.MessageCreate, (message) => {
  const msg = message;
  console.log(msg.content);
});

// Destructured parameter — INTENT003.
client.on(Events.MessageCreate, ({ content }: Message) => {
  console.log(content);
});

// Method handler on an object — INTENT003.
const handlers = {
  onMessage(message: Message) {
    console.log(message.content);
  },
};
client.on(Events.MessageCreate, handlers.onMessage);

// this.onMessage handler — INTENT003.
class Bot {
  onMessage(message: Message) {
    console.log(message.embeds);
  }
  register() {
    client.on(Events.MessageCreate, this.onMessage);
  }
}
void new Bot();

// Shadowed local with the same name: no finding.
client.on(Events.MessageCreate, (message) => {
  const local = { content: "hi" };
  const shadow = () => {
    const message = local;
    return message.content;
  };
  console.log(shadow(), message.id);
});

// for-of shadow: no finding.
client.on(Events.MessageCreate, (message) => {
  for (const message of [{ content: "x" }]) {
    console.log(message.content);
  }
  console.log(message.id);
});

// catch shadow: no finding.
client.on(Events.MessageCreate, (message) => {
  try {
    throw new Error("boom");
  } catch (message) {
    console.log((message as Error).message);
  }
  console.log(message.id);
});

// Plain write is not a read: no finding.
client.on(Events.MessageCreate, (message) => {
  message.content = "edited";
  console.log(message.id);
});
