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
