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

test("missing GuildMembers intent is a high-confidence error (INTENT001)", () => {
  const diagnostics = scanFixture("missing-member-intent");
  assert.deepEqual(ruleIds(diagnostics), ["INTENT001"]);
  const [diagnostic] = diagnostics;
  assert.equal(diagnostic.severity, "error");
  assert.equal(diagnostic.confidence, "high");
  assert.equal(diagnostic.category, "intent");
  assert.equal(diagnostic.trigger, "guildMemberAdd");
  assert.equal(diagnostic.location.path, "src/index.ts");
  assert.equal(diagnostic.location.startLine, 5);
  assert.match(diagnostic.remediation, /GatewayIntentBits\.GuildMembers/);
  assert.match(diagnostic.limitation, /Developer Portal/);
  assert.match(diagnostic.evidence, /discord\.com\/developers\/docs/);
});

test("a client with the required intent produces no findings", () => {
  assert.deepEqual(scanFixture("basic-bot"), []);
  assert.deepEqual(scanFixture("imported-intents-ok"), []);
  assert.deepEqual(scanFixture("numeric-intents"), []);
});

test("reading message.content without MessageContent warns (INTENT003)", () => {
  const diagnostics = scanFixture("message-content");
  assert.deepEqual(ruleIds(diagnostics), ["INTENT003", "PERM023", "PERM031"]);
  assert.equal(diagnostics[0].severity, "warning");
  assert.equal(diagnostics[0].confidence, "medium");
  assert.equal(diagnostics[0].location.startLine, 8);
  assert.match(diagnostics[0].limitation, /mentioning the app/);
});

test("messageCreate without reading gated fields is not a finding", () => {
  assert.deepEqual(scanFixture("message-no-content"), []);
});

test("a DM-only client needs neither GuildMessages nor MessageContent", () => {
  assert.deepEqual(scanFixture("dm-only"), []);
});

test("import aliases, string events, and imported intent constants resolve", () => {
  const diagnostics = scanFixture("aliases");
  assert.deepEqual(ruleIds(diagnostics), ["INTENT001"]);
  assert.equal(diagnostics[0].trigger, "guildMemberRemove");
});

test("registrations in a separate file associate with the imported client", () => {
  const diagnostics = scanFixture("separate-files");
  assert.deepEqual(ruleIds(diagnostics), ["INTENT001"]);
  assert.equal(diagnostics[0].location.path, "src/events.ts");
});

test("multiple clients are checked against their own intents", () => {
  const diagnostics = scanFixture("multiple-clients");
  assert.deepEqual(ruleIds(diagnostics), ["INTENT001"]);
  assert.equal(diagnostics[0].location.startLine, 13);
});

test("dynamic intents produce an info note, never a definite error", () => {
  const diagnostics = scanFixture("dynamic-intents");
  assert.deepEqual(ruleIds(diagnostics), ["INTENT000"]);
  assert.equal(diagnostics[0].severity, "info");
  assert.equal(diagnostics[0].confidence, "low");
});

test("dynamic event names produce no findings", () => {
  assert.deepEqual(scanFixture("dynamic-event"), []);
});

test("a local class named Client is not mistaken for discord.js", () => {
  assert.deepEqual(scanFixture("unknown-receiver"), []);
});

test("catalogue rules fire per intent; intent-free events never do", () => {
  const diagnostics = scanFixture("many-missing");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT011",
    "INTENT010",
    "INTENT005",
  ]);
  assert.ok(
    diagnostics.every((diagnostic) => diagnostic.severity === "error"),
  );
});

test("subclass, spread, getter, mutation, and reassign intent configs", () => {
  const diagnostics = scanFixture("intent-config-variants");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // subclass of subclass missing GuildMembers
    "INTENT000", // unresolvable spread after intents: unknown
    "INTENT001", // IntentsBitField.remove applied
    // options.intents.add(...) on the frozen bitfield is a no-op;
    // straight-line reassigned client/intents resolve to the last
    // assignment (full intents), so they produce no finding.
    "INTENT001",
    "INTENT000", // dynamic intents
  ]);
  assert.ok(
    diagnostics
      .filter((diagnostic) => diagnostic.ruleId === "INTENT000")
      .every((diagnostic) => diagnostic.severity === "info"),
  );
});

test("message content aliases, destructuring, methods, and shadows", () => {
  const diagnostics = scanFixture("message-content-variants");
  // Alias, destructured parameter, object method, this.method.
  // Shadowed locals/for-of/catch and plain writes produce nothing.
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT003",
    "INTENT003",
    "INTENT003",
    "INTENT003",
  ]);
});

test("discarded options.intents.add/remove are no-ops; assignment applies", () => {
  const diagnostics = scanFixture("intent2-options-noop");
  // add-noop, discarded add, and assignment after login are missing;
  // remove-noop, discarded remove, assignment-add, and assignment
  // after registration but before login are clean.
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001",
    "INTENT001",
    "INTENT001",
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.location.startLine),
    [5, 20, 32],
  );
});

test("source mutations only count before construction, conditionally unknown", () => {
  const diagnostics = scanFixture("intent2-source-mutations");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // push after construction
    "INTENT001", // bits.add after construction
    // bits.remove after construction and push before are clean;
    // conditional push/remove, dead-function push, pop, and splice
    // are unknown, never definite.
    "INTENT000",
    "INTENT000",
    "INTENT000",
    "INTENT000",
    "INTENT000",
  ]);
});

test("options replace, mutated spreads, getters, and revocable unknowns", () => {
  const diagnostics = scanFixture("intent2-options-flow");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // opts.intents = [...] replaces, not unions
    "INTENT000", // spread of reassigned opts
    "INTENT000", // spread of property-mutated opts
    "INTENT000", // Object.assign(opts, ...)
    "INTENT000", // delete opts.intents
    "INTENT000", // branching getter intents
    // single-return getter and dynamic element after a complete
    // intents list are clean (additive unknown).
    "INTENT000", // dynamic spread after complete intents (revocable)
    "INTENT000", // IntentsBitField.remove(dynamic) (revocable)
    "INTENT000", // dynamic element with missing intent
  ]);
});

test("straight-line reassignments resolve to the last assignment", () => {
  const diagnostics = scanFixture("intent2-reassign-flow");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // numeric bits 2 -> 1
    // numeric bits 1 -> 2 and event guildMemberAdd -> clientReady clean
    "INTENT001", // event clientReady -> guildMemberAdd
    "INTENT001", // client full -> Guilds only
    // client Guilds -> full clean
    "INTENT001", // registration before reassignment to full
    "INTENT001", // alias a stays missing while b becomes full
    // b full clean; a2 full clean
    "INTENT000", // b2 = makeClient() dynamic
    "INTENT000", // conditional client reassignment
  ]);
});

test("subclass shorthand, conditional super, and parameter shapes", () => {
  const diagnostics = scanFixture("intent2-subclass");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // shorthand super({ intents }) missing
    // shorthand full clean
    "INTENT001", // explicit super({ intents: intents }) missing
    // explicit full clean
    "INTENT000", // conditional super, Bot(false)
    "INTENT000", // conditional super, Bot(true)
    // parameter mutation before super, default options, and
    // spread-before-explicit-opts full are clean.
    "INTENT001", // destructured constructor parameter
    "INTENT001", // rest constructor parameter
    "INTENT001", // explicit intents after spread wins
    "INTENT000", // dynamic spread after intents
  ]);
});

test("parameter clients and factories follow call sites and returns", () => {
  const diagnostics = scanFixture("intent2-param-factory");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // registerEvents Guilds call site (full call site clean)
    "INTENT001", // arrow-function parameter client
    "INTENT000", // typed parameter with no resolved call site
    "INTENT001", // function factory
    "INTENT001", // arrow factory
    "INTENT001", // Factory.create()
    "INTENT001", // makeWith([Guilds]); makeWith(full) clean
    "INTENT000", // declared dynamic factory
  ]);
});

test("bot.client and constructor injection associate with constructions", () => {
  const diagnostics = scanFixture("intent2-bot-client-injection");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // object literal bot.client
    "INTENT001", // class property bot.client (full clean)
    "INTENT001", // this.client property initializer (full clean)
    "INTENT001", // constructor parameter property injection
    "INTENT001", // explicit this.client = client injection (full clean)
    "INTENT000", // injection with no instantiation
  ]);
});

test("barrel re-exports, require members, and plain aliases resolve", () => {
  const diagnostics = scanFixture("intent2-alias-barrel-require");
  // Barrel, export *, barrel alias, require(...).Client, const C =
  // Client, class Bot extends Base, const G2 = GatewayIntentBits,
  // const E2 = Events, and const { GuildMemberAdd } = Events.
  assert.deepEqual(ruleIds(diagnostics), Array(9).fill("INTENT001"));
});

test("custom event constants resolve like Events members", () => {
  const diagnostics = scanFixture("intent2-custom-events");
  // Object constant, enum, Events-valued object, imported constant,
  // destructured constant, and aliased constant object.
  assert.deepEqual(ruleIds(diagnostics), Array(6).fill("INTENT001"));
});

test("message forwarding to helpers reads gated fields", () => {
  const diagnostics = scanFixture("intent2-message-forwarding");
  // Direct handler, forwarding call, inline helper, identity(message)
  // .content, and [message].forEach.
  assert.deepEqual(ruleIds(diagnostics), Array(5).fill("INTENT003"));
});

test("reaction and bulk-delete message content need MessageContent", () => {
  const diagnostics = scanFixture("intent2-message-reaction-bulk");
  // reaction.message.content, reaction.message.embeds, and one
  // finding for the bulk handler (first() + forEach). DM-only
  // reactions and a MessageContent bulk client are clean.
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT003",
    "INTENT003",
    "INTENT003",
  ]);
  assert.deepEqual(
    diagnostics.map((diagnostic) => diagnostic.trigger),
    ["messageReactionAdd", "messageReactionRemove", "messageDeleteBulk"],
  );
});

test("message flow: dead closures, conditional aliases, bound and guarded handlers", () => {
  const diagnostics = scanFixture("intent2-message-flow");
  // Never-called closure and DM/mention-guarded reads are clean;
  // conditional alias, bound handler, and conditional handler warn.
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT003",
    "INTENT003",
    "INTENT003",
  ]);
});

test("parameter-callee recursion terminates and still reports findings", () => {
  // Resolving a parameter's call sites scans every callee in the
  // project; a self-recursive helper (ensureUniqueNames) used to loop
  // param -> callsite -> param until stack overflow. The scan must
  // terminate and still report what it finds.
  const diagnostics = scanFixture("parameter-callee-recursion");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // guildMemberAdd via a parameter client missing GuildMembers
    "PERM023", // message.channel.send needs SendMessages
    "PERM031", // ...and ViewChannel
    "INTENT002", // messageCreate needs GuildMessages
  ]);
});

test("destructured, ternary, and array-element clients", () => {
  const diagnostics = scanFixture("intent2-client-shapes");
  assert.deepEqual(ruleIds(diagnostics), [
    "INTENT001", // const { client } = { client: new Client(...) }
    "INTENT000", // ternary between missing and full clients
    "INTENT001", // clients[0]
  ]);
});
