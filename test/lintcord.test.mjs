import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  exitCodeForDiagnostics,
  formatDiagnostics,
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
  assert.match(output, /│ Evidence: {3}TextChannel\.send/);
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
