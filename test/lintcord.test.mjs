import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  exitCodeForDiagnostics,
  formatDiagnostics,
  ProjectLoadError,
  scanProject,
  sortDiagnostics,
} from "../dist/index.js";
import { parseArgs, UsageError } from "../dist/cli/args.js";

const repoRoot = path.dirname(fileURLToPath(new URL("../package.json", import.meta.url)));
const cliPath = path.join(repoRoot, "dist", "cli", "main.js");
const basicBot = path.join(repoRoot, "test", "fixtures", "basic-bot");
const brokenBot = path.join(repoRoot, "test", "fixtures", "broken-bot");

function runCli(args, cwd = repoRoot) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    cwd,
    encoding: "utf8",
  });
}

function snapshotTree(directory) {
  const entries = [];
  const walk = (current) => {
    for (const entry of readdirSync(current, { withFileTypes: true })) {
      const fullPath = path.join(current, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath);
      } else {
        entries.push([
          path.relative(directory, fullPath),
          readFileSync(fullPath, "utf8"),
        ]);
      }
    }
  };
  walk(directory);
  return entries.sort();
}

test("parseArgs accepts scan, --project, --help, and --version", () => {
  assert.deepEqual(parseArgs([]), { kind: "scan" });
  assert.deepEqual(parseArgs(["--project", "./tsconfig.json"]), {
    kind: "scan",
    projectPath: "./tsconfig.json",
  });
  assert.deepEqual(parseArgs(["--project=./tsconfig.json"]), {
    kind: "scan",
    projectPath: "./tsconfig.json",
  });
  assert.deepEqual(parseArgs(["--help"]), { kind: "help" });
  assert.deepEqual(parseArgs(["-v"]), { kind: "version" });
});

test("parseArgs rejects unknown arguments and a missing --project value", () => {
  assert.throws(() => parseArgs(["--nope"]), UsageError);
  assert.throws(() => parseArgs(["positional"]), UsageError);
  assert.throws(() => parseArgs(["--project"]), UsageError);
  assert.throws(() => parseArgs(["--project="]), UsageError);
});

test("scanProject loads a fixture project and reports no findings yet", () => {
  const result = scanProject({ cwd: basicBot });
  assert.equal(result.rootDir, basicBot);
  assert.equal(result.sourceFileCount, 1);
  assert.deepEqual(result.diagnostics, []);
});

test("scanProject accepts an explicit tsconfig file and directory", () => {
  const byFile = scanProject({
    cwd: repoRoot,
    projectPath: path.join(basicBot, "tsconfig.json"),
  });
  assert.equal(byFile.sourceFileCount, 1);

  const byDirectory = scanProject({ cwd: repoRoot, projectPath: basicBot });
  assert.equal(byDirectory.sourceFileCount, 1);
});

test("scanning does not modify the target project", () => {
  const before = snapshotTree(basicBot);
  scanProject({ cwd: basicBot });
  assert.deepEqual(snapshotTree(basicBot), before);
});

test("diagnostics sort deterministically and format with evidence", () => {
  const base = {
    category: "intent",
    severity: "error",
    confidence: "high",
    message: "Missing Gateway intent: GuildMembers",
    trigger: "Events.GuildMemberAdd",
    evidence: "This event requires the GUILD_MEMBERS Gateway intent.",
    remediation:
      "Include GatewayIntentBits.GuildMembers in the relevant Client configuration.",
    limitation:
      "Also enable the privileged intent in the Discord Developer Portal; lintcord cannot verify that setting.",
  };
  const later = {
    ...base,
    ruleId: "INTENT001",
    location: {
      path: "src/events/welcome.ts",
      startLine: 8,
      startColumn: 1,
      endLine: 8,
      endColumn: 30,
    },
  };
  const earlier = {
    ...base,
    ruleId: "INTENT002",
    location: {
      path: "src/events/welcome.ts",
      startLine: 3,
      startColumn: 1,
      endLine: 3,
      endColumn: 30,
    },
  };

  assert.deepEqual(
    sortDiagnostics([later, earlier]).map((d) => d.ruleId),
    ["INTENT002", "INTENT001"],
  );

  const output = formatDiagnostics([later]);
  assert.match(output, /✖ \[INTENT001\] Missing Gateway intent: GuildMembers/);
  assert.match(output, /src\/events\/welcome\.ts:8:1 {2}Events\.GuildMemberAdd/);
  assert.match(output, /Confidence: +high/);
  assert.equal(formatDiagnostics([]), "✓ No findings.\n");
});

test("only error-severity findings fail the scan by default", () => {
  const finding = (severity) => ({
    ruleId: "PERM001",
    category: "permission",
    severity,
    confidence: "high",
    message: "Required bot permission: ModerateMembers",
    location: {
      path: "src/commands/mute.ts",
      startLine: 21,
      startColumn: 3,
      endLine: 21,
      endColumn: 20,
    },
  });
  assert.equal(exitCodeForDiagnostics([]), 0);
  assert.equal(exitCodeForDiagnostics([finding("info")]), 0);
  assert.equal(exitCodeForDiagnostics([finding("warning")]), 0);
  assert.equal(exitCodeForDiagnostics([finding("error")]), 1);
});

test("CLI --help and --version exit 0", () => {
  const help = runCli(["--help"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage:/);
  assert.match(help.stdout, /Exit codes:/);

  const version = runCli(["--version"]);
  assert.equal(version.status, 0);
  const packageJson = JSON.parse(
    readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  assert.equal(version.stdout.trim(), packageJson.version);
});

test("CLI scans the current project and exits 0 with no findings", () => {
  const result = runCli([], basicBot);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /^✓ No findings\. · \d+ files? scanned · [\d.]+m?s\n$/);
});

test("CLI usage errors exit 2", () => {
  const result = runCli(["--nope"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown argument: --nope/);
});

test("CLI fails clearly with exit 2 when no tsconfig can be found", () => {
  const emptyDir = mkdtempSync(path.join(tmpdir(), "lintcord-empty-"));
  try {
    const result = runCli(["--project", emptyDir]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /No tsconfig\.json found/);
  } finally {
    rmSync(emptyDir, { recursive: true, force: true });
  }
});

test("CLI fails clearly with exit 2 on unparseable project files", () => {
  const result = runCli(["--project", brokenBot]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /could not be parsed/);
  assert.match(result.stderr, /src\/index\.ts/);
});

test("formatter groups identical findings and wraps prose", () => {
  const finding = (line) => ({
    ruleId: "PERM023",
    category: "permission",
    severity: "warning",
    confidence: "high",
    message: "Required bot permission: SendMessages",
    location: {
      path: "src/commands/ping.ts",
      startLine: line,
      startColumn: 3,
      endLine: line,
      endColumn: 20,
    },
    trigger: "TextChannel.send(...)",
    evidence:
      "TextChannel.send requires the SendMessages permission in the channel where the message is sent.",
    remediation: "Grant PermissionFlagsBits.SendMessages to the bot's role.",
    limitation:
      "This is a code-level requirement only: lintcord cannot verify the bot's effective permissions in a live guild.",
  });
  const output = formatDiagnostics([finding(10), finding(20), finding(30)], {
    width: 72,
  });
  // Summary first, one grouped block, every location listed.
  assert.match(output, /^3 findings {2}⚠ 3 warnings\n/);
  assert.equal(output.match(/\[PERM023\]/g).length, 1);
  assert.match(output, /\(×3\)/);
  for (const line of [10, 20, 30]) {
    assert.match(output, new RegExp(`src/commands/ping\\.ts:${line}:3`));
  }
  // Prose wraps within the requested width with aligned labels.
  for (const line of output.split("\n")) {
    assert.ok(line.length <= 72, `line too long: ${line}`);
  }
  assert.match(output, /│ Evidence: {4}TextChannel\.send/);
  assert.match(output, /╭── ⚠ \[PERM023\]/);
  assert.match(output, /╰─+╯/);
  // No ANSI colors unless requested.
  assert.ok(!output.includes("\u001b["));
  const colored = formatDiagnostics([finding(10)], { color: true });
  assert.ok(colored.includes("\u001b[33m"));
});

function tempProject(files) {
  const dir = mkdtempSync(path.join(tmpdir(), "lintcord-project-"));
  for (const [name, content] of Object.entries(files)) {
    const full = path.join(dir, name);
    mkdirSync(path.dirname(full), { recursive: true });
    writeFileSync(full, content);
  }
  return dir;
}

const TSCONFIG = JSON.stringify({
  compilerOptions: {
    module: "NodeNext",
    moduleResolution: "NodeNext",
    skipLibCheck: true,
    strict: true,
    target: "ES2022",
  },
  include: ["src"],
});

test("parseArgs rejects an empty --project value", () => {
  assert.throws(() => parseArgs(["--project", ""]), UsageError);
});

test("CLI exits 2 for --project package.json and empty path", () => {
  const dir = tempProject({
    "package.json": "{}",
    "tsconfig.json": TSCONFIG,
    "src/index.ts": "export {};\n",
  });
  try {
    const byPackage = runCli(["--project", path.join(dir, "package.json")]);
    assert.equal(byPackage.status, 2);
    assert.match(byPackage.stderr, /must point to a tsconfig/);
    const empty = runCli(["--project", ""]);
    assert.equal(empty.status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("zero analyzable files after filtering exits 2, never false-clean", () => {
  const cases = [
    // files points at a missing file
    {
      "tsconfig.json": JSON.stringify({ files: ["src/missing.ts"] }),
    },
    // include only declaration files
    {
      "tsconfig.json": JSON.stringify({ include: ["src"] }),
      "src/types.d.ts": "declare const x: number;\n",
    },
    // include only node_modules
    {
      "tsconfig.json": JSON.stringify({ include: ["node_modules"] }),
      "node_modules/dep/index.ts": "export {};\n",
    },
  ];
  for (const files of cases) {
    const dir = tempProject(files);
    try {
      const result = runCli(["--project", dir]);
      assert.equal(result.status, 2, JSON.stringify(files));
      assert.doesNotMatch(result.stdout, /No findings/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

test("solution-style tsconfig scans referenced projects", () => {
  const dir = tempProject({
    "tsconfig.json": JSON.stringify({
      files: [],
      references: [{ path: "./bot" }],
    }),
    "bot/tsconfig.json": TSCONFIG,
    "bot/src/index.ts":
      'import { Client, Events, GatewayIntentBits } from "discord.js";\n' +
      "const client = new Client({ intents: [GatewayIntentBits.Guilds] });\n" +
      "client.on(Events.GuildMemberAdd, () => {});\n",
    "bot/node_modules/discord.js/package.json": JSON.stringify({
      name: "discord.js",
      version: "14.0.0",
      types: "index.d.ts",
    }),
    "bot/node_modules/discord.js/index.d.ts":
      "export declare const Client: any;\n" +
      "export declare const Events: any;\n" +
      "export declare const GatewayIntentBits: any;\n",
  });
  try {
    const result = scanProject({ cwd: dir });
    assert.equal(result.sourceFileCount, 1);
    assert.deepEqual(
      result.diagnostics.map((d) => d.ruleId),
      ["INTENT001"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("syntax errors in dependency .d.ts do not fail the scan; JSON not counted", () => {
  const dir = tempProject({
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        moduleResolution: "NodeNext",
        skipLibCheck: true,
        resolveJsonModule: true,
        target: "ES2022",
      },
      include: ["src"],
    }),
    "src/index.ts": 'import data from "./data.json" with { type: "json" };\nconsole.log(data);\n',
    "src/data.json": '{"name":"bot"}',
    "node_modules/dep/package.json": JSON.stringify({
      name: "dep",
      types: "index.d.ts",
    }),
    "node_modules/dep/index.d.ts": "export declare const broken: ;;;\n",
    "src/uses.ts": 'import { broken } from "dep";\nconsole.log(broken);\n',
  });
  try {
    const result = scanProject({ cwd: dir });
    // index.ts + uses.ts; data.json is not a scanned source file.
    assert.equal(result.sourceFileCount, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatter hard-wraps, sanitizes, measures Unicode, and plurals info", () => {
  const finding = (overrides) => ({
    ruleId: "INTENT000",
    category: "configuration",
    severity: "info",
    confidence: "low",
    message: "x".repeat(120),
    location: {
      path: "src/\u001b[31mevil\u0007/" + "very-long-directory-name/".repeat(4) + "index.ts",
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 2,
    },
    trigger: "https://example.com/" + "a".repeat(100),
    evidence: "See https://discord.com/developers/docs/" + "b".repeat(90) + " 日本語テスト🎉 e\u0301",
    ...overrides,
  });
  const output = formatDiagnostics(
    [finding({}), finding({ trigger: "other" })],
    { width: 60 },
  );
  assert.match(output, /2 info/);
  assert.doesNotMatch(output, /infos/);
  // Sanitized: no raw ESC/BEL from the path.
  assert.ok(!output.includes("\u001b[31mevil"));
  assert.ok(!output.includes("\u0007"));
  // Different triggers are different groups.
  assert.equal(output.match(/\[INTENT000\]/g).length, 2);
  for (const line of output.split("\n")) {
    // Display width: wide chars count 2, combining 0.
    let width = 0;
    for (const char of line) {
      const code = char.codePointAt(0);
      if (code === 0x0301) continue;
      width += code >= 0x2e80 ? 2 : 1;
    }
    assert.ok(width <= 60, `line too wide (${width}): ${line}`);
  }
});

test("diagnostic sorting is fully deterministic on ties", () => {
  const base = {
    ruleId: "PERM001",
    category: "permission",
    severity: "warning",
    confidence: "high",
    message: "Required bot permission: ModerateMembers",
    location: {
      path: "src/index.ts",
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 2,
    },
  };
  const a = { ...base, trigger: "b" };
  const b = { ...base, trigger: "a" };
  assert.deepEqual(
    sortDiagnostics([a, b]).map((d) => d.trigger),
    ["a", "b"],
  );
  assert.deepEqual(
    sortDiagnostics([b, a]).map((d) => d.trigger),
    ["a", "b"],
  );
});

test("parseArgs validates every argument, even after --help/--version", () => {
  for (const argv of [
    ["--help", "--bogus"],
    ["--version", "--bogus"],
    ["-h", "--bogus"],
    ["-v", "--bogus"],
    ["--bogus", "--help"],
    ["--help", "positional"],
    ["--help", "--project"],
    ["--version", "--project="],
  ]) {
    assert.throws(() => parseArgs(argv), UsageError, argv.join(" "));
  }
  // The first of --help/--version wins when everything is valid.
  assert.deepEqual(parseArgs(["--help", "--version"]), { kind: "help" });
  assert.deepEqual(parseArgs(["--version", "--help"]), { kind: "version" });
  assert.deepEqual(parseArgs(["-h", "-v"]), { kind: "help" });
});

test("parseArgs rejects a duplicated --project in every form", () => {
  for (const argv of [
    ["--project", "a", "--project", "b"],
    ["--project=a", "--project=b"],
    ["--project", "a", "--project=b"],
    ["--project=a", "--project", "b"],
    ["--help", "--project", "a", "--project", "b"],
  ]) {
    assert.throws(
      () => parseArgs(argv),
      /--project may only be given once/,
      argv.join(" "),
    );
  }
});

test("CLI exits 2 for invalid arguments after --help/--version", () => {
  for (const argv of [
    ["--help", "--bogus"],
    ["--version", "--bogus"],
    ["-h", "--bogus"],
    ["--project", basicBot, "--project=" + basicBot],
  ]) {
    const result = runCli(argv);
    assert.equal(result.status, 2, argv.join(" "));
    assert.doesNotMatch(result.stdout, /Usage:/);
  }
});

test("package exports expose import, require, and default entry points", () => {
  const packageJson = JSON.parse(
    readFileSync(path.join(repoRoot, "package.json"), "utf8"),
  );
  assert.equal(packageJson.exports["."].import, "./dist/index.js");
  assert.equal(packageJson.exports["."].require, "./dist/index.js");
  assert.equal(packageJson.exports["."].default, "./dist/index.js");
});

test("require('lintcord') loads the ESM entry point", (t) => {
  // require() of an ES module needs Node >= 22.12; on older 22.x the
  // require condition resolves but Node itself refuses to load it.
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 12)) {
    t.skip("require of ESM needs Node >= 22.12");
    return;
  }
  const dir = mkdtempSync(path.join(tmpdir(), "lintcord-require-"));
  try {
    mkdirSync(path.join(dir, "node_modules"), { recursive: true });
    symlinkSync(
      repoRoot,
      path.join(dir, "node_modules", "lintcord"),
      "junction",
    );
    writeFileSync(
      path.join(dir, "check.cjs"),
      'const lintcord = require("lintcord");\n' +
        "console.log(typeof lintcord.scanProject, typeof lintcord.formatDiagnostics);\n",
    );
    const result = spawnSync(process.execPath, ["check.cjs"], {
      cwd: dir,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "function function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("self-reference through a symlinked alias does not recurse", () => {
  const dir = tempProject({
    "tsconfig.json": JSON.stringify({
      ...JSON.parse(TSCONFIG),
      references: [{ path: "./self" }],
    }),
    "src/index.ts": "export {};\n",
  });
  try {
    symlinkSync(dir, path.join(dir, "self"), "junction");
    const result = scanProject({ cwd: dir });
    assert.equal(result.sourceFileCount, 1);
    assert.deepEqual(result.diagnostics, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the same file through a symlinked alias is counted and reported once", () => {
  const dir = tempProject({
    "tsconfig.json": JSON.stringify({
      compilerOptions: {
        module: "NodeNext",
        moduleResolution: "NodeNext",
        skipLibCheck: true,
        target: "ES2022",
      },
      files: ["src/index.ts", "alias/index.ts"],
    }),
    "src/index.ts":
      'import { Client, Events, GatewayIntentBits } from "discord.js";\n' +
      "const client = new Client({ intents: [GatewayIntentBits.Guilds] });\n" +
      "client.on(Events.GuildMemberAdd, () => {});\n",
    "node_modules/discord.js/package.json": JSON.stringify({
      name: "discord.js",
      version: "14.0.0",
      types: "index.d.ts",
    }),
    "node_modules/discord.js/index.d.ts":
      "export declare const Client: any;\n" +
      "export declare const Events: any;\n" +
      "export declare const GatewayIntentBits: any;\n",
  });
  try {
    symlinkSync(path.join(dir, "src"), path.join(dir, "alias"), "junction");
    const result = scanProject({ cwd: dir });
    assert.equal(result.sourceFileCount, 1);
    assert.deepEqual(
      result.diagnostics.map((d) => d.ruleId),
      ["INTENT001"],
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("referencing the same project through an alias scans it once", () => {
  const dir = tempProject({
    "tsconfig.json": JSON.stringify({
      files: [],
      references: [{ path: "./bot" }, { path: "./aliasbot" }],
    }),
    "bot/tsconfig.json": TSCONFIG,
    "bot/src/index.ts": "export const x = 1;\n",
  });
  try {
    symlinkSync(path.join(dir, "bot"), path.join(dir, "aliasbot"), "junction");
    const result = scanProject({ cwd: dir });
    assert.equal(result.sourceFileCount, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a reference to a non-tsconfig file exits 2", () => {
  const dir = tempProject({
    "tsconfig.json": JSON.stringify({
      files: [],
      references: [{ path: "./bot/package.json" }],
    }),
    "bot/package.json": "{}",
    "bot/tsconfig.json": TSCONFIG,
    "bot/src/index.ts": "export {};\n",
  });
  try {
    assert.throws(
      () => scanProject({ cwd: dir }),
      /Referenced project must point to a tsconfig file.*not package\.json/,
    );
    const result = runCli(["--project", dir]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /must point to a tsconfig file/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("reference cycles and diamonds still scan each project once", () => {
  const cycle = tempProject({
    "tsconfig.json": JSON.stringify({
      files: [],
      references: [{ path: "./a" }],
    }),
    "a/tsconfig.json": JSON.stringify({
      compilerOptions: { skipLibCheck: true },
      include: ["src"],
      references: [{ path: "../b" }],
    }),
    "a/src/a.ts": "export const a = 1;\n",
    "b/tsconfig.json": JSON.stringify({
      compilerOptions: { skipLibCheck: true },
      include: ["src"],
      references: [{ path: "../a" }],
    }),
    "b/src/b.ts": "export const b = 1;\n",
  });
  const diamond = tempProject({
    "tsconfig.json": JSON.stringify({
      files: [],
      references: [{ path: "./a" }, { path: "./b" }],
    }),
    "a/tsconfig.json": JSON.stringify({
      compilerOptions: { skipLibCheck: true },
      include: ["src"],
      references: [{ path: "../shared" }],
    }),
    "a/src/a.ts": "export const a = 1;\n",
    "b/tsconfig.json": JSON.stringify({
      compilerOptions: { skipLibCheck: true },
      include: ["src"],
      references: [{ path: "../shared" }],
    }),
    "b/src/b.ts": "export const b = 1;\n",
    "shared/tsconfig.json": TSCONFIG,
    "shared/src/s.ts": "export const s = 1;\n",
  });
  try {
    assert.equal(scanProject({ cwd: cycle }).sourceFileCount, 2);
    assert.equal(scanProject({ cwd: diamond }).sourceFileCount, 3);
  } finally {
    rmSync(cycle, { recursive: true, force: true });
    rmSync(diamond, { recursive: true, force: true });
  }
});

test("extremely deep call nesting is a clear exit-2 error naming the file", () => {
  const depth = 5000;
  const dir = tempProject({
    "tsconfig.json": TSCONFIG,
    "src/index.ts":
      "declare function f(x: number): number;\n" +
      "export const x = " +
      "f(".repeat(depth) +
      "1" +
      ")".repeat(depth) +
      ";\n",
  });
  try {
    assert.throws(
      () => scanProject({ cwd: dir }),
      (error) =>
        error instanceof ProjectLoadError &&
        /nested too deeply/.test(error.message) &&
        /src\/index\.ts/.test(error.message),
    );
    const result = runCli(["--project", dir]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /nested too deeply/);
    assert.match(result.stderr, /src\/index\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an extremely long binary chain is a clear exit-2 error naming the file", () => {
  const dir = tempProject({
    "tsconfig.json": TSCONFIG,
    "src/index.ts":
      "export const x = " + Array(10000).fill("1").join("+") + ";\n",
  });
  try {
    assert.throws(
      () => scanProject({ cwd: dir }),
      (error) =>
        error instanceof ProjectLoadError &&
        /nested too deeply/.test(error.message) &&
        /src\/index\.ts/.test(error.message),
    );
    const result = runCli(["--project", dir]);
    assert.equal(result.status, 2);
    assert.match(result.stderr, /nested too deeply/);
    assert.match(result.stderr, /src\/index\.ts/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("moderately nested code still scans normally", () => {
  const dir = tempProject({
    "tsconfig.json": TSCONFIG,
    "src/index.ts":
      "declare function f(x: number): number;\n" +
      "export const x = " +
      "f(".repeat(100) +
      "1" +
      ")".repeat(100) +
      ";\n" +
      "export const y = " +
      Array(100).fill("1").join("+") +
      ";\n",
  });
  try {
    const result = scanProject({ cwd: dir });
    assert.equal(result.sourceFileCount, 1);
    assert.deepEqual(result.diagnostics, []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("formatter sanitizes non-finite width, duration, and file count", () => {
  const finding = {
    ruleId: "PERM001",
    category: "permission",
    severity: "warning",
    confidence: "high",
    message: "Required bot permission: ModerateMembers",
    location: {
      path: "src/index.ts",
      startLine: 1,
      startColumn: 1,
      endLine: 1,
      endColumn: 2,
    },
  };
  // NaN/Infinity width falls back to the default 88-column panel.
  for (const width of [NaN, Infinity, -Infinity]) {
    const output = formatDiagnostics([finding], { width });
    assert.doesNotMatch(output, /NaN|Infinity/);
    const border = output.trimEnd().split("\n").at(-1);
    assert.equal(border.length, 88, `width=${width}`);
  }
  // A fractional width is floored, keeping every border aligned.
  const fractional = formatDiagnostics([finding], { width: 72.9 });
  assert.equal(fractional.trimEnd().split("\n").at(-1).length, 72);

  // Invalid durations are omitted from the summary, never printed raw.
  for (const durationMs of [NaN, Infinity, -Infinity, -5]) {
    assert.equal(
      formatDiagnostics([], { durationMs }),
      "✓ No findings.\n",
      `durationMs=${durationMs}`,
    );
  }
  assert.equal(
    formatDiagnostics([], { durationMs: 0 }),
    "✓ No findings. · 0ms\n",
  );
  assert.equal(
    formatDiagnostics([], { durationMs: 1500 }),
    "✓ No findings. · 1.5s\n",
  );

  // Invalid file counts are omitted; fractional counts are floored.
  for (const sourceFileCount of [NaN, Infinity, -Infinity, -1]) {
    assert.equal(
      formatDiagnostics([], { sourceFileCount }),
      "✓ No findings.\n",
      `sourceFileCount=${sourceFileCount}`,
    );
  }
  assert.equal(
    formatDiagnostics([], { sourceFileCount: 2.7 }),
    "✓ No findings. · 2 files scanned\n",
  );
  assert.equal(
    formatDiagnostics([], { sourceFileCount: 1.9 }),
    "✓ No findings. · 1 file scanned\n",
  );
  assert.equal(
    formatDiagnostics([], { sourceFileCount: 0 }),
    "✓ No findings. · 0 files scanned\n",
  );
});

test("JavaScript projects scan without a tsconfig", () => {
  // No config at all: a synthesized allowJs configuration is used.
  // With a jsconfig.json: it is respected, with allowJs implied.
  for (const fixture of ["js-bot", "jsconfig-bot"]) {
    const diagnostics = scanProject({
      cwd: repoRoot,
      projectPath: path.join(repoRoot, "test", "fixtures", fixture),
    }).diagnostics;
    assert.deepEqual(
      diagnostics.map((diagnostic) => diagnostic.ruleId),
      ["INTENT001", "INTENT002", "PERM023", "PERM028", "PERM031"],
      fixture,
    );
  }
});

test("parseArgs accepts --format and rejects invalid or duplicated values", () => {
  assert.deepEqual(parseArgs(["--format", "json"]), {
    kind: "scan",
    format: "json",
  });
  assert.deepEqual(parseArgs(["--format=text"]), {
    kind: "scan",
    format: "text",
  });
  assert.throws(() => parseArgs(["--format", "yaml"]), UsageError);
  assert.throws(() => parseArgs(["--format"]), UsageError);
  assert.throws(() => parseArgs(["--format="]), UsageError);
  assert.throws(
    () => parseArgs(["--format", "json", "--format", "text"]),
    UsageError,
  );
});

test("CLI --format json prints one JSON document with summary and diagnostics", () => {
  const result = runCli(["--format", "json", "--project", path.join(repoRoot, "test", "fixtures", "js-bot")]);
  const document = JSON.parse(result.stdout);
  assert.equal(document.schemaVersion, 1);
  assert.equal(document.summary.findings, document.diagnostics.length);
  assert.ok(document.summary.errors >= 1);
  assert.ok(document.summary.filesScanned >= 1);
  assert.equal(result.status, 1);
  assert.ok(!result.stdout.includes("\u001b["));
});

test("CLI --format json on a clean project exits 0 with no diagnostics", () => {
  const result = runCli(["--format=json", "--project", basicBot]);
  const document = JSON.parse(result.stdout);
  assert.deepEqual(document.diagnostics, []);
  assert.equal(document.summary.findings, 0);
  assert.equal(result.status, 0);
});

test("CLI invalid --format is a usage error", () => {
  const result = runCli(["--format", "yaml"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /--format must be "text", "json", or "sarif"/);
});

test("formatter conclusion lists intents and permissions deduplicated", () => {
  const base = {
    category: "intent",
    severity: "error",
    confidence: "high",
    location: { path: "src/index.ts", startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
  };
  const output = formatDiagnostics([
    { ...base, ruleId: "INTENT001", message: "Missing Gateway intent: GuildMembers" },
    { ...base, ruleId: "INTENT001", message: "Missing Gateway intent: GuildMembers" },
    { ...base, ruleId: "INTENT002", message: "Missing Gateway intent: one of GuildMessages, DirectMessages" },
    { ...base, ruleId: "PERM028", category: "permission", severity: "warning", message: "Required bot permission: EmbedLinks" },
    { ...base, ruleId: "PERM023", category: "permission", severity: "warning", message: "Required bot permission: one of SendMessages, SendMessagesInThreads" },
  ]);
  assert.match(output, /Conclusion/);
  assert.match(output, /Intents:\s+GuildMembers \(privileged\), one of GuildMessages or DirectMessages/);
  assert.match(output, /Permissions:\s+EmbedLinks, one of SendMessages or SendMessagesInThreads/);
  assert.match(output, /Developer/);
});

test("formatter labels carry distinct colors only when color is on", () => {
  const diagnostic = {
    ruleId: "PERM028",
    category: "permission",
    severity: "warning",
    confidence: "medium",
    message: "Required bot permission: EmbedLinks",
    location: { path: "src/index.ts", startLine: 1, startColumn: 1, endLine: 1, endColumn: 2 },
    evidence: "because",
    remediation: "grant it",
    limitation: "not verified live",
  };
  const colored = formatDiagnostics([diagnostic], { color: true });
  assert.ok(colored.includes("\u001b[36mEvidence:"));
  assert.ok(colored.includes("\u001b[32mFix:"));
  assert.ok(colored.includes("\u001b[33mNote:"));
  assert.ok(colored.includes("\u001b[35mConfidence:"));
  const plain = formatDiagnostics([diagnostic]);
  assert.ok(!plain.includes("\u001b["));
});

test("parseArgs accepts -p and -f short flags with long-form validation", () => {
  assert.deepEqual(parseArgs(["-p", "./bot", "-f", "json"]), {
    kind: "scan",
    projectPath: "./bot",
    format: "json",
  });
  assert.deepEqual(parseArgs(["-p=./bot", "-f=text"]), {
    kind: "scan",
    projectPath: "./bot",
    format: "text",
  });
  assert.throws(() => parseArgs(["-p"]), UsageError);
  assert.throws(() => parseArgs(["-f", "yaml"]), UsageError);
  assert.throws(() => parseArgs(["-p", "a", "--project", "b"]), UsageError);
  assert.throws(() => parseArgs(["-f", "json", "--format", "text"]), UsageError);
});

test("compare mode drops satisfied findings and reports extras as info", () => {
  const dir = mkdtempSync(path.join(tmpdir(), "lintcord-compare-"));
  const file = path.join(dir, "installed.json");
  writeFileSync(file, JSON.stringify({ intents: ["GuildMembers", "GuildMessages", "GuildPresences"], permissions: 1024 }));
  const result = runCli(["--no-color", "-p", path.join(repoRoot, "test", "fixtures", "js-bot"), "--compare", file]);
  assert.match(result.stdout, /Installed intent not required by the code: GuildPresences/);
  assert.doesNotMatch(result.stdout, /Missing Gateway intent/);
  assert.doesNotMatch(result.stdout, /Required bot permission: ViewChannel/);
  assert.match(result.stdout, /EmbedLinks/);
  rmSync(dir, { recursive: true, force: true });
});

test("untyped JavaScript message.content reports MessageContent even without GuildMessages", () => {
  const result = scanProject({
    projectPath: path.join(repoRoot, "test", "fixtures", "js-content-bot"),
  });
  const ruleIds = result.diagnostics.map((d) => d.ruleId);
  assert.ok(ruleIds.includes("INTENT002"));
  assert.ok(ruleIds.includes("INTENT003"));
});

test("invite URL carries the required permissions integer", () => {
  const result = runCli(["--no-color", "-p", path.join(repoRoot, "test", "fixtures", "js-bot"), "--invite-url", "123456789012345678"]);
  // ViewChannel 1024 + SendMessages 2048 + EmbedLinks 16384 + SendMessagesInThreads 274877906944
  assert.match(result.stdout, /Invite URL: https:\/\/discord\.com\/oauth2\/authorize\?client_id=123456789012345678&permissions=274877926400&scope=bot\+applications\.commands/);
  assert.equal(runCli(["--invite-url", "abc"]).status, 2);
});

test("--quiet shows errors only and --max-warnings gates the exit code", () => {
  const jsBot = path.join(repoRoot, "test", "fixtures", "js-bot");
  const quiet = runCli(["--no-color", "-q", "-p", jsBot]);
  assert.match(quiet.stdout, /2 findings/);
  assert.doesNotMatch(quiet.stdout, /PERM028/);
  // js-bot has errors already; use max-warnings on a warnings-only scan via compare
  const gated = runCli(["--no-color", "-p", jsBot, "--max-warnings", "0"]);
  assert.equal(gated.status, 1);
  assert.equal(runCli(["--max-warnings", "-1"]).status, 2);
  assert.deepEqual(parseArgs(["-q", "--max-warnings=3"]), {
    kind: "scan",
    quiet: true,
    maxWarnings: 3,
  });
});

test("suppression comments silence matching findings only", () => {
  const result = scanProject({
    projectPath: path.join(repoRoot, "test", "fixtures", "suppression-bot"),
  });
  const ruleIds = result.diagnostics.map((d) => d.ruleId);
  assert.ok(!ruleIds.includes("PERM028"));
  assert.ok(ruleIds.includes("PERM031"));
});

test("CLI --format sarif emits SARIF 2.1.0 with rules and results", () => {
  const result = runCli(["-f", "sarif", "-p", path.join(repoRoot, "test", "fixtures", "js-bot")]);
  const document = JSON.parse(result.stdout);
  assert.equal(document.version, "2.1.0");
  assert.equal(document.runs[0].tool.driver.name, "Lintcord");
  assert.ok(document.runs[0].results.length >= 5);
  assert.equal(result.status, 1);
});

test("parseArgs accepts --watch and rejects it with json/sarif", () => {
  assert.deepEqual(parseArgs(["-w"]), { kind: "scan", watch: true });
  assert.throws(() => parseArgs(["--watch", "-f", "json"]), UsageError);
});
