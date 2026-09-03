import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeAgy } from "./fake-agy-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "agy");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "agy-bridge.mjs");

const READ_ONLY_SUFFIX = /Respond directly with your final answer\. Do not create an implementation plan artifact\./;

function pluginDataEnv(pluginDataDir, binDir, extra = {}) {
  return buildEnv(binDir, {
    CLAUDE_PLUGIN_DATA: pluginDataDir,
    ...extra
  });
}

function lastFakeAgyArgv(logPath) {
  const lines = fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
  const printRun = [...lines].reverse().find((entry) => entry.argv?.includes("-p"));
  assert.ok(printRun, "expected a headless agy -p invocation");
  return printRun.argv;
}

function promptOf(argv) {
  return argv[argv.indexOf("-p") + 1];
}

function setupRepo() {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const fakeAgyLog = path.join(pluginDataDir, "fake-agy.log");
  installFakeAgy(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "src.js"), "export const value = 1;\n");
  run("git", ["add", "src.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src.js"), "export const value = 2;\n");
  return { repo, binDir, pluginDataDir, fakeAgyLog };
}

// Regression tests derived from https://github.com/xai-org/grok-build-plugin-cc/issues/5,
// re-targeted at agy.
//
// Headless runs (review, and `run` without --write) have no user who can click Approve. On agy
// the safety boundary is `--mode plan`: VERIFIED, plan mode refuses to write even on a machine
// whose settings say toolPermission=always-proceed, while `--dangerously-skip-permissions`
// auto-approves every tool call. `--sandbox` is accepted but is a no-op on Windows, so it can
// never be the thing a read-only run relies on.
//
// Each assertion below must fail if a read-only path ever gains write access.

test("review runs in plan mode with a sandbox and no skip-permissions", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupRepo();

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
  });

  assert.equal(result.status, 0, result.stderr);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.ok(argv.includes("--mode"), argv.join(" "));
  assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
  assert.ok(argv.includes("--sandbox"), argv.join(" "));
  assert.ok(!argv.includes("--dangerously-skip-permissions"), argv.join(" "));
  assert.match(promptOf(argv), READ_ONLY_SUFFIX);
});

test("run without --write runs in plan mode with a sandbox and no skip-permissions", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupRepo();

  const result = run("node", [SCRIPT, "run", "check auth preflight"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
  });

  assert.equal(result.status, 0, result.stderr);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.ok(argv.includes("--mode"), argv.join(" "));
  assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
  assert.ok(argv.includes("--sandbox"), argv.join(" "));
  assert.ok(!argv.includes("--dangerously-skip-permissions"), argv.join(" "));
  assert.match(promptOf(argv), READ_ONLY_SUFFIX);
});

test("run with --write passes --dangerously-skip-permissions without plan mode", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupRepo();

  const result = run("node", [SCRIPT, "run", "--write", "make the change"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
  });

  assert.equal(result.status, 0, result.stderr);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.ok(argv.includes("--dangerously-skip-permissions"), argv.join(" "));
  assert.ok(!argv.includes("--mode"), argv.join(" "));
  assert.doesNotMatch(promptOf(argv), READ_ONLY_SUFFIX);
});

test("critique runs read-only and asks for schema-validated output", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupRepo();

  const result = run("node", [SCRIPT, "critique", "--json"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
  });

  assert.equal(result.status, 0, result.stderr);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.ok(!argv.includes("--dangerously-skip-permissions"), argv.join(" "));
  assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
  assert.ok(argv.includes("--json-schema"), argv.join(" "));
});

test("every run scopes agy to the workspace with --add-dir", () => {
  // Why: without --add-dir the headless agent has no workspace and operates on
  // ~/.gemini/antigravity-cli instead of the repository (VERIFIED). A "review" would then
  // review nothing, and a --write delegate would write outside the repo.
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupRepo();

  const result = run("node", [SCRIPT, "run", "--write", "touch the repo"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
  });

  assert.equal(result.status, 0, result.stderr);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  const addDirIndex = argv.indexOf("--add-dir");
  assert.notEqual(addDirIndex, -1, argv.join(" "));
  assert.equal(fs.realpathSync(argv[addDirIndex + 1]), fs.realpathSync(repo));
  assert.ok(path.isAbsolute(argv[addDirIndex + 1]), "--add-dir must be absolute");
});
