import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { scanProject } from "../dist/index.js";

const repoRoot = path.dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);

function scanFixture(name) {
  return scanProject({
    cwd: repoRoot,
    projectPath: path.join(repoRoot, "test", "fixtures", name),
  }).diagnostics;
}

function ruleIds(diagnostics) {
  return diagnostics.map((diagnostic) => diagnostic.ruleId);
}

test("moderation calls report their required permissions", () => {
  const diagnostics = scanFixture("moderation-permissions");
  assert.deepEqual(ruleIds(diagnostics), [
    "PERM001",
    "PERM002",
    "PERM003",
    "PERM004",
    "PERM005",
    "PERM003",
  ]);
  assert.ok(
    diagnostics.every(
      (diagnostic) =>
        diagnostic.severity === "warning" &&
        diagnostic.category === "permission",
    ),
  );
  const [timeout] = diagnostics;
  assert.equal(timeout.confidence, "high");
  assert.equal(timeout.trigger, "GuildMember.timeout(...)");
  assert.match(timeout.message, /ModerateMembers/);
  assert.match(timeout.limitation, /live roles and channel overwrites are not verified/);
  assert.match(timeout.limitation, /Role hierarchy/);
  // setNickname is context-dependent: own nickname needs less.
  assert.equal(diagnostics[4].confidence, "medium");
});

test("message and send calls distinguish guild, thread, and DM context", () => {
  const diagnostics = scanFixture("message-permissions");
  assert.deepEqual(ruleIds(diagnostics), [
    "PERM006",
    "PERM008",
    "PERM007",
    "PERM023",
    "PERM031",
    "PERM024",
    "PERM006",
  ]);
  assert.match(diagnostics[3].message, /SendMessages$/);
  assert.match(diagnostics[5].message, /SendMessagesInThreads/);
});

test("channel, role, overwrite, webhook, and guild management calls", () => {
  const diagnostics = scanFixture("channel-role-permissions");
  assert.deepEqual(ruleIds(diagnostics), [
    "PERM010",
    "PERM015",
    "PERM013",
    "PERM011",
    "PERM004",
    "PERM004",
    "PERM012",
    "PERM010",
  ]);
});

test("voice, event, expression, and thread calls", () => {
  const diagnostics = scanFixture("voice-event-permissions");
  assert.deepEqual(ruleIds(diagnostics), [
    "PERM017",
    "PERM018",
    "PERM019",
    "PERM020",
    "PERM014",
    "PERM021",
    "PERM022",
  ]);
  // Argument-sensitive: type: ChannelType.PrivateThread.
  assert.match(diagnostics[6].message, /CreatePrivateThreads/);
  assert.equal(diagnostics[6].confidence, "high");
  // Any-of requirements are stated as such.
  assert.match(diagnostics[3].message, /one of ManageEvents, CreateEvents/);
});

test("same-named methods on unrelated objects are never reported", () => {
  assert.deepEqual(scanFixture("unknown-methods"), []);
});

test("explicit discord.js type annotations resolve without the package", () => {
  const diagnostics = scanFixture("annotation-only");
  assert.deepEqual(ruleIds(diagnostics), ["PERM001", "PERM004"]);
});

test("message payload options and history fetching", () => {
  const diagnostics = scanFixture("message-options");
  assert.deepEqual(ruleIds(diagnostics), [
    "PERM023",
    "PERM028",
    "PERM029",
    "PERM031",
    "PERM023",
    "PERM028",
    "PERM030",
    "PERM023",
    "PERM023",
  ]);
  // embeds: [] is statically empty and must not report EmbedLinks;
  // the two alias-channel sends are any-of SendMessages(InThreads).
  const embedFindings = diagnostics.filter(
    (diagnostic) => diagnostic.ruleId === "PERM028",
  );
  assert.equal(embedFindings.length, 2);
});


test("payload builders are followed for channel sends", () => {
  const diagnostics = scanFixture("payload-builders");
  assert.deepEqual(ruleIds(diagnostics), [
    "PERM023", "PERM028", "PERM029", "PERM031", // imported builder function
    "PERM023", "PERM028", // spread of an arrow-function builder
    "PERM023", "PERM028", "PERM029", // builder result stored in a variable
    "PERM023", "PERM029", // later embeds: [] overrides the builder
    "PERM023", // later empty builder overrides explicit embeds
    "PERM023", "PERM029", // object method builder
    "PERM023", "PERM028", // static class method builder
    "PERM023", "PERM028", "PERM029", // conditional builder returns
    "PERM023", "PERM029", // payload passed through a builder parameter
    "PERM023", "PERM028", "PERM029", // discord.js MessagePayload builder
    "PERM023", // dynamic payload stays unknown
    "PERM023", // unknown builder result stays unknown
    // interaction.editReply with the same builder is not reported:
    // interaction responses go through the interaction webhook.
  ]);
});

test("argument-sensitive member edit, forum payloads, DM, and catalogue additions", () => {
  const diagnostics = scanFixture("permission-variants");
  assert.deepEqual(ruleIds(diagnostics), [
    "PERM005", // member.edit nick
    "PERM001", // member.edit communicationDisabledUntil
    "PERM004", // member.edit roles
    "PERM019", // member.edit channel
    "PERM023", "PERM028", "PERM029", "PERM031", // forum thread payload
    // dm.messages.fetch/pin: no guild permission, no ViewChannel
    "PERM023", "PERM028", // payload.embeds mutation
    "PERM023", // reassigned payload without embeds
    "PERM022", "PERM022", "PERM022", // numeric + enum thread types
    "PERM023", // text["send"]
    "PERM009", // message.crosspost
    "PERM006", // suppressEmbeds
    "PERM006", // reactions.removeAll
    "PERM006", // reaction.users.remove
    "PERM022", // message.startThread
    "PERM003", // guild.bans.fetch
    "PERM013", // guild.fetchWebhooks
    "PERM012", // guild.fetchVanityData
    "PERM027", // autoModerationRules.fetch
    "PERM012", "PERM012", "PERM012", // disableInvites/onboarding/welcome
    "PERM010", // channel.clone
    "PERM010", // channels.setPositions
    "PERM006", "PERM006", // voice/stage bulkDelete
    "PERM013", // news.addFollower
    "PERM010", "PERM010", "PERM010", // stageInstances create/edit/delete
    "PERM017", // voice.setSuppressed
    "PERM008", // messages.react
    "PERM009", // messages.crosspost
    "PERM023", // message.channel.send
    "PERM014", // guild.soundboardSounds.create
    "PERM023", // this.channel annotated
    "PERM023", // annotated return type
  ]);
  assert.match(diagnostics[11].message, /CreatePrivateThreads/);
  assert.match(diagnostics[12].message, /CreatePublicThreads/);
});

function summaries(diagnostics) {
  return diagnostics.map(
    (diagnostic) =>
      `${diagnostic.ruleId} ${diagnostic.confidence} ${diagnostic.message}`,
  );
}

test("destructured and aliased methods keep their receiver", () => {
  const diagnostics = scanFixture("perm2-destructured-methods");
  assert.deepEqual(summaries(diagnostics), [
    // const { send } = text; send.call(text, { embeds })
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    "PERM031 medium Required bot permission: ViewChannel",
    // send({ embeds }) bare
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // send.apply(text, [{ embeds }])
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // const { send: alias } = text; alias.call(text, { embeds })
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // const chained = alias; chained({ embeds })
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // const extracted = text.send; extracted.call(text, { embeds })
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // extracted({ content })
    "PERM023 high Required bot permission: SendMessages",
    // text.send.bind(text, { embeds }) then bound()
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // Catalogue methods generally: timeout, kick, edit.
    "PERM001 high Required bot permission: ModerateMembers",
    "PERM002 high Required bot permission: KickMembers",
    "PERM004 high Required bot permission: ManageRoles",
    // DM receiver, unknown origin, and reassigned alias: nothing.
  ]);
});

test("payload mutations apply only from when they run", () => {
  const diagnostics = scanFixture("perm2-payload-timing");
  assert.deepEqual(summaries(diagnostics), [
    // send(after) before after.embeds is set
    "PERM023 high Required bot permission: SendMessages",
    "PERM031 medium Required bot permission: ViewChannel",
    // send(after) after the mutation
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // send(fileAfter) before/after fileAfter.files is set
    "PERM023 high Required bot permission: SendMessages",
    "PERM023 high Required bot permission: SendMessages",
    "PERM029 medium Required bot permission: AttachFiles",
    // Mutation before the send
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // Reassignment after the first send; second send is plain
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    "PERM023 high Required bot permission: SendMessages",
    // Mutation in an uncalled function is ignored
    "PERM023 high Required bot permission: SendMessages",
    // delete before the send
    "PERM023 high Required bot permission: SendMessages",
    // delete after the first send; second send has no embeds
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    "PERM023 high Required bot permission: SendMessages",
    // Conditional delete may not run
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // Known spread without embeds does not erase embeds
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // Explicit embeds: [] spread and dynamic spread overwrite
    "PERM023 high Required bot permission: SendMessages",
    "PERM023 high Required bot permission: SendMessages",
    // Static embeds after a dynamic spread
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // Spread variable before/after spread.embeds = []
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    "PERM023 high Required bot permission: SendMessages",
  ]);
});

test("member edit options: undefined, conditional, computed, timing", () => {
  const diagnostics = scanFixture("perm2-member-edit-options");
  assert.deepEqual(summaries(diagnostics), [
    // roles: undefined and nick: undefined report nothing.
    // cond ? { roles } : { nick }
    "PERM004 high Required bot permission: ManageRoles",
    "PERM005 medium Required bot permission: ManageNicknames",
    // { [key]: [] } with key = "roles" as const, { ["nick"]: "x" }
    "PERM004 high Required bot permission: ManageRoles",
    "PERM005 medium Required bot permission: ManageNicknames",
    // { ...base } with base = { roles: [] }
    "PERM004 high Required bot permission: ManageRoles",
    // { nick: "x", ...{ nick: undefined } } reports nothing.
    // { roles: [], ...dynamic } may be overwritten: medium.
    "PERM004 medium Required bot permission: ManageRoles",
    // { ...dynamic, roles: [] } stays high.
    "PERM004 high Required bot permission: ManageRoles",
    // Fully dynamic options report nothing.
    // added.roles = [] between the two edits
    "PERM004 high Required bot permission: ManageRoles",
    // cleared.roles = undefined between the two edits
    "PERM004 high Required bot permission: ManageRoles",
    // replaced = { nick } between the two edits
    "PERM004 high Required bot permission: ManageRoles",
    "PERM005 medium Required bot permission: ManageNicknames",
    // delete deleted.roles leaves nick
    "PERM005 medium Required bot permission: ManageNicknames",
    // Mutation in an uncalled function is ignored.
    // Conditional delete may not run
    "PERM004 high Required bot permission: ManageRoles",
    // cond ? { roles } : { mute } stored in a variable
    "PERM004 high Required bot permission: ManageRoles",
    "PERM017 high Required bot permission: MuteMembers",
    // { nick: "x", ...spread } before spread.nick = undefined;
    // the second edit reports nothing.
    "PERM005 medium Required bot permission: ManageNicknames",
  ]);
});

test("DM/guild union composition decides the send permission", () => {
  const diagnostics = scanFixture("perm2-dm-union-send");
  assert.deepEqual(summaries(diagnostics), [
    // TextChannel | DMChannel: SendMessages alone
    "PERM023 medium Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    "PERM031 medium Required bot permission: ViewChannel",
    // ThreadChannel | DMChannel: SendMessagesInThreads alone
    "PERM024 medium Required bot permission: SendMessagesInThreads",
    "PERM028 medium Required bot permission: EmbedLinks",
    // TextChannel | ThreadChannel: genuine any-of
    "PERM023 high Required bot permission: one of SendMessages, SendMessagesInThreads",
    // DM alone and narrowed-to-DM report nothing.
    // Narrowed to guild
    "PERM023 high Required bot permission: SendMessages",
    "PERM028 medium Required bot permission: EmbedLinks",
    // Narrowed to thread
    "PERM024 high Required bot permission: SendMessagesInThreads",
  ]);
});

test("memoized payload results are not mutated by other uses", () => {
  const diagnostics = scanFixture("perm2-memo-isolation");
  assert.deepEqual(ruleIds(diagnostics), [
    // MessagePayload.create(text, shared, { embeds }): EmbedLinks.
    "PERM023",
    "PERM028",
    "PERM031",
    // shared alone carries no embeds: the create extra must not
    // leak through the memo into this send.
    "PERM023",
    // indexed read as an index expression is not a write to it:
    // its embeds stay known.
    "PERM023",
    "PERM028",
  ]);
});
