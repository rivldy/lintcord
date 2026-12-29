import { Client, Events, GatewayIntentBits, IntentsBitField } from "discord.js";

declare const dynamicOptions: Record<string, unknown>;

class ShorthandBot extends Client {
  constructor(intents: GatewayIntentBits[]) {
    super({ intents });
  }
}
new ShorthandBot([GatewayIntentBits.Guilds]).on(
  Events.GuildMemberAdd,
  () => {},
);
new ShorthandBot([
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMembers,
]).on(Events.GuildMemberAdd, () => {});

class ExplicitBot extends Client {
  constructor(intents: GatewayIntentBits[]) {
    super({ intents: intents });
  }
}
new ExplicitBot([GatewayIntentBits.Guilds]).on(Events.GuildMemberAdd, () => {});
new ExplicitBot([
  GatewayIntentBits.Guilds,
  GatewayIntentBits.GuildMembers,
]).on(Events.GuildMemberAdd, () => {});

class ConditionalBot extends Client {
  constructor(full: boolean) {
    if (full) {
      super({
        intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
      });
    } else {
      super({ intents: [GatewayIntentBits.Guilds] });
    }
  }
}
new ConditionalBot(false).on(Events.GuildMemberAdd, () => {});
new ConditionalBot(true).on(Events.GuildMemberAdd, () => {});

class MutatingBot extends Client {
  constructor(opts: { intents: GatewayIntentBits[] }) {
    opts.intents.push(GatewayIntentBits.GuildMembers);
    super(opts);
  }
}
new MutatingBot({ intents: [GatewayIntentBits.Guilds] }).on(
  Events.GuildMemberAdd,
  () => {},
);

class DefaultBot extends Client {
  constructor(
    opts: { intents: GatewayIntentBits[] } = {
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
    },
  ) {
    super(opts);
  }
}
new DefaultBot().on(Events.GuildMemberAdd, () => {});

class DestructuredBot extends Client {
  constructor({ intents }: { intents: GatewayIntentBits[] }) {
    super({ intents });
  }
}
new DestructuredBot({ intents: [GatewayIntentBits.Guilds] }).on(
  Events.GuildMemberAdd,
  () => {},
);

class RestBot extends Client {
  constructor(...args: [{ intents: GatewayIntentBits[] }]) {
    super(...args);
  }
}
new RestBot({ intents: [GatewayIntentBits.Guilds] }).on(
  Events.GuildMemberAdd,
  () => {},
);

class SpreadAfterBot extends Client {
  constructor(opts: { intents: GatewayIntentBits[] }) {
    super({ ...opts, intents: [GatewayIntentBits.Guilds] });
  }
}
new SpreadAfterBot({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
}).on(Events.GuildMemberAdd, () => {});

class SpreadBeforeBot extends Client {
  constructor(opts: { intents: GatewayIntentBits[] }) {
    super({ intents: [GatewayIntentBits.Guilds], ...opts });
  }
}
new SpreadBeforeBot({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMembers],
}).on(Events.GuildMemberAdd, () => {});

class DynamicSpreadBot extends Client {
  constructor(opts: Record<string, unknown>) {
    super({ intents: [GatewayIntentBits.Guilds], ...opts });
  }
}
new DynamicSpreadBot(dynamicOptions).on(Events.GuildMemberAdd, () => {});
