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
 *
 * Optional arguments:
 *   npm test -- codex                  # filter test files by substring
 *   npm test -- tests/args.test.mjs    # run a specific test file
 *   npm test -- --test-name-pattern=x  # forward node --test flags
 */

const testsDir = path.dirname(fileURLToPath(import.meta.url));

const allFiles = fs
  .readdirSync(testsDir)
  .filter((name) => name.endsWith(".test.mjs"))
  .sort()
  .map((name) => path.join(testsDir, name));

// Fail loud: an empty list would otherwise be reported by `node --test` as a green run with
// zero tests, which is how a broken test script turns into a permanently passing CI.
if (allFiles.length === 0) {
  process.stderr.write(`no *.test.mjs files found in ${testsDir}\n`);
  process.exit(1);
}

const rawArgs = process.argv.slice(2);
const testFlags = [];
const fileFilters = [];

for (let index = 0; index < rawArgs.length; index += 1) {
  const token = rawArgs[index];
  if (token.startsWith("-")) {
    testFlags.push(token);
    if (
      (token === "--test-name-pattern" || token === "--test-reporter" || token === "--test-reporter-destination") &&
      rawArgs[index + 1] !== undefined
    ) {
      testFlags.push(rawArgs[index + 1]);
      index += 1;
    }
  } else {
    fileFilters.push(token);
  }
}

const files =
  fileFilters.length === 0
    ? allFiles
    : allFiles.filter((filePath) => {
        const base = path.basename(filePath);
        const normalizedPath = filePath.replace(/\\/g, "/");
        return fileFilters.some((filter) => {
          const normalizedFilter = filter.replace(/\\/g, "/");
          return (
            base === normalizedFilter ||
            base.includes(normalizedFilter) ||
            normalizedPath.endsWith(`/${normalizedFilter}`) ||
            path.resolve(filter) === filePath
          );
        });
      });

if (files.length === 0) {
  process.stderr.write(`no test files matched: ${fileFilters.join(", ")}\n`);
  process.exit(1);
}

const result = spawnSync(process.execPath, ["--test", ...testFlags, ...files], {
  stdio: "inherit",
  windowsHide: true
});

if (result.error) {
  process.stderr.write(`${result.error.message}\n`);
  process.exit(1);
}

process.exit(result.status ?? 1);
