class Client {
  constructor(private options: { intents: string[] }) {}
  on(event: string, handler: () => void): void {
    void event;
    void handler;
    void this.options;
  }
}

const client = new Client({ intents: [] });
client.on("guildMemberAdd", () => {
  console.log("not a discord.js client");
});
