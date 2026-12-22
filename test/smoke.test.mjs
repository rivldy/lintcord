import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const repoRoot = path.dirname(
  fileURLToPath(new URL("../package.json", import.meta.url)),
);

test(
  "package smoke test: clean install runs on a sample bot",
  { timeout: 180_000 },
  () => {
    const output = execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts", "smoke.mjs")],
      { cwd: repoRoot, encoding: "utf8" },
    );
    assert.match(output, /smoke: clean install/);
  },
);
