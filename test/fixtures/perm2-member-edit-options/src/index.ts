import type { GuildMember, GuildMemberEditOptions } from "discord.js";

declare const member: GuildMember;
declare const dynamic: GuildMemberEditOptions;
declare const cond: boolean;

export async function run() {
  // A field set to undefined is absent.
  await member.edit({ roles: undefined });
  await member.edit({ nick: undefined });

  // Conditional options report both branches.
  await member.edit(cond ? { roles: [] } : { nick: "x" });

  // Computed keys with a constant name resolve.
  const key = "roles" as const;
  await member.edit({ [key]: [] });
  await member.edit({ ["nick"]: "x" });

  // Known spreads are followed, including an explicit undefined
  // overwriting an earlier field.
  const base = { roles: [] };
  await member.edit({ ...base });
  await member.edit({ nick: "x", ...{ nick: undefined } });

  // A dynamic spread after a static field may overwrite it with
  // undefined, so the finding drops to medium confidence; a static
  // field after the dynamic spread stays high. A fully dynamic
  // options object reports nothing.
  await member.edit({ roles: [], ...dynamic });
  await member.edit({ ...dynamic, roles: [] });
  await member.edit(dynamic);
  await member.edit({ ...dynamic });

  // Mutation and reassignment timing, as with message payloads.
  const added: GuildMemberEditOptions = {};
  await member.edit(added);
  added.roles = [];
  await member.edit(added);

  const cleared: GuildMemberEditOptions = { roles: [] };
  await member.edit(cleared);
  cleared.roles = undefined;
  await member.edit(cleared);

  let replaced: GuildMemberEditOptions = { roles: [] };
  await member.edit(replaced);
  replaced = { nick: "x" };
  await member.edit(replaced);

  const deleted: GuildMemberEditOptions = { roles: [], nick: "x" };
  delete deleted.roles;
  await member.edit(deleted);

  // Mutation inside another (uncalled) function is ignored.
  const never: GuildMemberEditOptions = {};
  function later() {
    never.roles = [];
  }
  await member.edit(never);
  void later;

  // A conditional delete may not run, so roles may still be edited.
  const conditional: GuildMemberEditOptions = { roles: [] };
  if (cond) {
    delete conditional.roles;
  }
  await member.edit(conditional);

  // Conditional options stored in a variable.
  const branched = cond ? { roles: [] } : { mute: true };
  await member.edit(branched);

  // Spread variable timing: before the mutation the known spread
  // has no nick key, after it explicitly clears nick.
  const spread: GuildMemberEditOptions = {};
  await member.edit({ nick: "x", ...spread });
  spread.nick = undefined;
  await member.edit({ nick: "x", ...spread });
}
