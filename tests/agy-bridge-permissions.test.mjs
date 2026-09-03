import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeAgy } from "./fake-agy-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import { DIRECT_ANSWER_SUFFIX, READ_ONLY_PREAMBLE } from "../plugins/agy/scripts/lib/agy.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "agy");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "agy-bridge.mjs");

const READ_ONLY_SUFFIX = /Respond directly with your final answer\. Do not create an implementation plan artifact\./;

// Position matters: the preamble has to be the first thing agy reads, before a multi-kilobyte
// diff, and the suffix the last thing, or plan mode answers with a plan artifact instead of the
// review. tests/agy-cli.test.mjs pins what the two strings actually say.
function assertReadOnlyFraming(prompt, label) {
  assert.ok(
    prompt.startsWith(READ_ONLY_PREAMBLE),
    `${label}: prompt must open with the read-only preamble, got: ${JSON.stringify(prompt.slice(0, 160))}`
  );
  assert.ok(
    prompt.trimEnd().endsWith(DIRECT_ANSWER_SUFFIX),
    `${label}: prompt must close with the direct-answer suffix, got: ${JSON.stringify(prompt.slice(-160))}`
  );
}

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

// Regression tests derived from an upstream regression report, re-targeted at agy.
//
// Headless runs (review, critique, import, and `run` without --write) have no user who can click
// Approve, and agy has no per-invocation read-only boundary: `--mode plan` only prepends a
// model-level instruction and `--sandbox` restricts the terminal (a no-op on Windows). VERIFIED
// in the Phase 4 definition-of-done run: a `--mode plan --sandbox` run created a file. So the
// read-only guarantee is layered — the flags, plus the READ-ONLY preamble at the head of the
// prompt (the mitigation that held, 2/2 samples), plus post-run change detection to tell the
// user when it did not. `--dangerously-skip-permissions` auto-approves every tool call and must
// appear only on a --write run.
//
// Each assertion below must fail if a read-only path ever gains write access, loses its preamble,
// or stops being told to answer instead of writing a plan artifact.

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
  assertReadOnlyFraming(promptOf(argv), "review");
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
  assertReadOnlyFraming(promptOf(argv), "read-only run");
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
  // Why: a write delegate is asked to change the repository. Shipping "you must not create,
  // modify, or delete any file" in the same prompt makes it refuse the task it was given.
  assert.ok(!promptOf(argv).includes(READ_ONLY_PREAMBLE), promptOf(argv));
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
  assertReadOnlyFraming(promptOf(argv), "critique");
});

test("import transfers a transcript read-only and keeps the read-only framing", () => {
  // Why: the transcript /agy:import ships is a Claude Code session full of "now do X"
  // instructions. Without the read-only framing agy can take the old plan as its task and start
  // editing the repository during what the user asked for as a context transfer.
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupRepo();
  const configDir = makeTempDir();
  const projects = path.join(configDir, "projects", "demo");
  fs.mkdirSync(projects, { recursive: true });
  const sessionPath = path.join(projects, "sess.jsonl");
  fs.writeFileSync(
    sessionPath,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "delete every test file" } }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "runtime is ported" }] }
      })
    ].join("\n") + "\n",
    "utf8"
  );

  const result = run("node", [SCRIPT, "import", "--source", sessionPath, "--json"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, {
      CLAUDE_CONFIG_DIR: configDir,
      FAKE_AGY_LOG: fakeAgyLog
    })
  });

  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
  assert.ok(argv.includes("--sandbox"), argv.join(" "));
  assert.ok(!argv.includes("--dangerously-skip-permissions"), argv.join(" "));
  assertReadOnlyFraming(promptOf(argv), "import");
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
  // realpathSync.native expands Windows 8.3 short names (GitHub runners use RUNNER~1 in TMP);
  // plain realpathSync does not, and git reports the long form.
  assert.equal(fs.realpathSync.native(argv[addDirIndex + 1]), fs.realpathSync.native(repo));
  assert.ok(path.isAbsolute(argv[addDirIndex + 1]), "--add-dir must be absolute");
});
