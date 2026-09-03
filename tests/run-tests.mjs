import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

/**
 * Why a runner instead of `node --test tests/*.test.mjs` in the npm script: no single argument
 * form works on every supported Node on every OS.
 *   - Node 18/20 expand a *directory* argument but not a glob pattern.
 *   - Node 22+ treat the argument as a glob and refuse a bare directory ("Cannot find module").
 *   - On Windows the npm script shell (cmd.exe) never expands `tests/*.test.mjs` itself, so the
 *     literal pattern is what reaches node.
 * Enumerating the files here is the one invocation that behaves identically from Node 18.18
 * through 24, on Windows and POSIX, which is exactly the matrix .github/workflows/test.yml runs.
 */

const testsDir = path.dirname(fileURLToPath(import.meta.url));

const files = fs
  .readdirSync(testsDir)
  .filter((name) => name.endsWith(".test.mjs"))
  .sort()
  .map((name) => path.join(testsDir, name));

// Fail loud: an empty list would otherwise be reported by `node --test` as a green run with
// zero tests, which is how a broken test script turns into a permanently passing CI.
if (files.length === 0) {
  process.stderr.write(`no *.test.mjs files found in ${testsDir}\n`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...files], {
  stdio: "inherit",
  windowsHide: true
});

if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}

process.exit(result.status ?? 1);
