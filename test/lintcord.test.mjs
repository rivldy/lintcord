import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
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
