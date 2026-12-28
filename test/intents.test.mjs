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
    "INTENT000", // reassigned client: ambiguous
    "INTENT000", // reassigned intents: ambiguous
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
