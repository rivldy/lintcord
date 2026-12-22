/**
 * Package smoke test (PLANS.md Week 4): pack the package, install the
 * tarball into a clean sample-bot project, and run the installed
 * `lintcord` binary against it. Proves a clean install can run the CLI
 * and report supported findings reproducibly, with the documented exit
 * code. Requires network access for the install step (the TypeScript
 * dependency), like any real `npx lintcord` first run.
 */
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
  mkdirSync,
} from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);
const packageJson = JSON.parse(
  readFileSync(path.join(repoRoot, "package.json"), "utf8"),
);

function fail(message) {
  console.error(`smoke: ${message}`);
  process.exit(1);
}

if (!existsSync(path.join(repoRoot, "dist", "cli", "main.js"))) {
  fail("dist/ is not built; run `pnpm run build` first");
}

const workDir = mkdtempSync(path.join(tmpdir(), "lintcord-smoke-"));
try {
  const packOutput = execFileSync(
    "npm",
    ["pack", "--pack-destination", workDir, "--json"],
    { cwd: repoRoot, encoding: "utf8" },
  );
  const [{ filename }] = JSON.parse(packOutput);
  const tarball = path.join(workDir, filename);

  const sampleDir = path.join(workDir, "sample-bot");
  mkdirSync(path.join(sampleDir, "src"), { recursive: true });
  writeFileSync(
    path.join(sampleDir, "package.json"),
    JSON.stringify({ name: "sample-bot", private: true, type: "module" }),
  );
  writeFileSync(
    path.join(sampleDir, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: {
        target: "ES2022",
        module: "NodeNext",
        moduleResolution: "NodeNext",
        strict: true,
        skipLibCheck: true,
      },
      include: ["src"],
    }),
  );
  writeFileSync(
    path.join(sampleDir, "src", "index.ts"),
    [
      'import { Client, GatewayIntentBits, GuildMember } from "discord.js";',
      "",
      "const client = new Client({ intents: [GatewayIntentBits.Guilds] });",
      "",
      'client.on("guildMemberAdd", async (member: GuildMember) => {',
      "  await member.timeout(60_000);",
      "});",
      "",
      "export async function moderate(member: GuildMember) {",
      "  await member.kick();",
      "}",
      "",
    ].join("\n"),
  );

  execFileSync(
    "npm",
    ["install", "--no-audit", "--no-fund", tarball],
    { cwd: sampleDir, encoding: "utf8" },
  );

  const bin = path.join(
    sampleDir,
    "node_modules",
    ".bin",
    process.platform === "win32" ? "lintcord.cmd" : "lintcord",
  );
  if (!existsSync(bin)) {
    fail("installed package did not provide a lintcord binary");
  }

  const version = spawnSync(bin, ["--version"], {
    cwd: sampleDir,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (version.stdout.trim() !== packageJson.version) {
    fail(
      `--version printed ${JSON.stringify(version.stdout.trim())}, expected ${packageJson.version}`,
    );
  }

  const scan = spawnSync(bin, [], {
    cwd: sampleDir,
    encoding: "utf8",
    shell: process.platform === "win32",
  });
  if (scan.status !== 1) {
    fail(`scan exit code ${scan.status}, expected 1\n${scan.stdout}${scan.stderr}`);
  }
  for (const expected of ["INTENT001", "PERM001", "PERM002", "findings"]) {
    if (!scan.stdout.includes(expected)) {
      fail(`scan output is missing ${expected}\n${scan.stdout}`);
    }
  }

  console.log(
    `smoke: clean install of lintcord@${packageJson.version} reported INTENT001, PERM001, PERM002 with exit code 1`,
  );
} finally {
  rmSync(workDir, { recursive: true, force: true });
}
