import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";

import {
  FAKE_REVIEW_SUMMARY,
  MISSING_CONVERSATION_ID,
  ROGUE_WRITE_FILE,
  buildEnv,
  installFakeAgy
} from "./fake-agy-fixture.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";
import {
  generateJobId,
  listJobs,
  resolveStateDir,
  upsertJob,
  writeJobFile
} from "../plugins/agy/scripts/lib/state.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "agy");
const SCRIPT = path.join(PLUGIN_ROOT, "scripts", "agy-bridge.mjs");

function pluginDataEnv(pluginDataDir, binDir, extra = {}) {
  return buildEnv(binDir, {
    CLAUDE_PLUGIN_DATA: pluginDataDir,
    ...extra
  });
}

function withPluginData(pluginDataDir, fn) {
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;
  try {
    return fn();
  } finally {
    if (previous == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previous;
    }
  }
}

test("check reports ready when fake agy is installed and authenticated", () => {
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);

  const result = run("node", [SCRIPT, "check", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.agy.available, true);
  assert.equal(payload.auth.loggedIn, true);
  assert.equal(payload.sessionRuntime.mode, "plugin-owned");
  assert.equal(payload.reviewGateEnabled, undefined);
  // Why: if this ever reports the developer's real agy, every other test in this suite is
  // making real model calls without anyone noticing.
  assert.match(payload.agy.detail, /1\.1\.24-fake/);
});

test("check reports not ready when models probe fails", () => {
  // Why: an unauthenticated agy still answers --version. Only the models probe distinguishes
  // "installed" from "usable", and check must send the user to login instead of to a run.
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir, "not-logged-in");

  const result = run("node", [SCRIPT, "check", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.equal(payload.auth.loggedIn, false);
  assert.ok(payload.nextSteps.length > 0);
  assert.match(payload.nextSteps.join("\n"), /agy models/);
});

test("check does not print a Node deprecation warning to the user's terminal", () => {
  // Why: /agy:check is the first command a user runs, and its stderr is shown verbatim. Node 24
  // prints DEP0190 for every spawn that passes an args array together with shell: true, so the
  // bridge's own probes must not use a shell. The warning made `check` look broken and, more
  // importantly, marks a spawn whose argv the shell would re-parse — the exact hazard
  // CROSS-PLATFORM forbids for anything carrying user text. On Node < 24 nothing prints it, so
  // this test is a no-op there and a real guard on 24+.
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);

  const result = run("node", [SCRIPT, "check", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.doesNotMatch(result.stderr, /DEP0190/, result.stderr);
});

test("check ignores legacy review-gate flags as unknown options", () => {
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);

  const result = run("node", [SCRIPT, "check", "--enable-review-gate", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, true);
  assert.equal(payload.reviewGateEnabled, undefined);
  assert.match(result.stderr, /ignoring unknown option/);
});

test("review renders a no-findings style result from fake agy", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);
  fs.mkdirSync(path.join(repo, "src"));
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 1;\n");
  run("git", ["add", "src/app.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "src", "app.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Reviewed uncommitted changes|No material issues found/i);
  assert.match(result.stdout, /Antigravity Review|Target:/);
});

test("critique returns structured findings payload path", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  fs.writeFileSync(path.join(repo, "README.md"), "hello world\n");

  const result = run("node", [SCRIPT, "critique", "--json", "focus on docs"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.review, "Critique");
  assert.equal(payload.result?.verdict, "approve");
  assert.ok(Array.isArray(payload.result?.findings));
  // Why: `response` and `structured_output` disagree in the fixture exactly as they can in
  // reality (response carries unvalidated extra keys). The schema-pruned structured_output is
  // the only one agy validated, so it has to win.
  assert.equal(payload.result?.summary, FAKE_REVIEW_SUMMARY);
});

function setupReviewableRepo() {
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

test("review forwards --model and --effort to agy", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupReviewableRepo();

  const result = run(
    "node",
    [SCRIPT, "review", "--model", "gemini-3.6-flash-high", "--effort", "high"],
    {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.ok(argv.includes("--model"));
  assert.equal(argv[argv.indexOf("--model") + 1], "gemini-3.6-flash-high");
  assert.ok(argv.includes("--effort"));
  assert.equal(argv[argv.indexOf("--effort") + 1], "high");
});

test("critique forwards --model and --effort to agy", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupReviewableRepo();

  const result = run(
    "node",
    [SCRIPT, "critique", "--model", "gemini-3.6-flash-high", "--effort", "medium", "focus on race conditions"],
    {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
    }
  );

  assert.equal(result.status, 0, result.stderr);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.ok(argv.includes("--model"));
  assert.equal(argv[argv.indexOf("--model") + 1], "gemini-3.6-flash-high");
  assert.ok(argv.includes("--effort"));
  assert.equal(argv[argv.indexOf("--effort") + 1], "medium");
});

test("review rejects unsupported --effort values", () => {
  // Why: agy exits 2 on an invalid flag value with no envelope, so the bridge has to reject the
  // value up front instead of turning a typo into an unexplained failed run.
  const { repo, binDir, pluginDataDir } = setupReviewableRepo();

  for (const effort of ["extreme", "turbo", "ultra"]) {
    const result = run("node", [SCRIPT, "review", "--effort", effort], {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir)
    });

    assert.notEqual(result.status, 0, `expected rejection for --effort ${effort}`);
    assert.match(`${result.stdout}\n${result.stderr}`, /Unsupported reasoning effort/i);
  }
});

test("review accepts xhigh and max reasoning efforts and repeatable --add-dir", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupReviewableRepo();
  const extraDir = makeTempDir();

  for (const effort of ["xhigh", "max"]) {
    const result = run(
      "node",
      [SCRIPT, "review", "--effort", effort, "--add-dir", extraDir],
      {
        cwd: repo,
        env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
      }
    );
    assert.equal(result.status, 0, result.stderr);
    const argv = lastFakeAgyArgv(fakeAgyLog);
    assert.equal(argv[argv.indexOf("--effort") + 1], effort);
    const addDirs = argv.filter((_, index) => index > 0 && argv[index - 1] === "--add-dir");
    assert.equal(addDirs.length, 2, `expected primary + extra --add-dir: ${JSON.stringify(addDirs)}`);
  }
});

test("review honors AGY_PRINT_TIMEOUT", () => {
  // Why: agy's own 5m default kills large reviews with a "timeout waiting for response" ERROR
  // envelope. The env override is the escape hatch and has to reach the argv.
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupReviewableRepo();

  const result = run("node", [SCRIPT, "review"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog, AGY_PRINT_TIMEOUT: "1h30m" })
  });

  assert.equal(result.status, 0, result.stderr);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.equal(argv[argv.indexOf("--print-timeout") + 1], "1h30m");
});

test("run delegates through fake agy and stores a finished job", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "run", "check auth preflight"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task/);

  withPluginData(pluginDataDir, () => {
    const jobs = listJobs(repo);
    assert.ok(jobs.length >= 1);
    assert.equal(jobs[0].jobClass, "task");
    assert.equal(jobs[0].status, "completed");
    // Why: the conversation id only exists after the run. If it is not stored, --resume-last
    // and the resume hint have nothing to continue.
    assert.ok(jobs[0].threadId, "a completed run must record its agy conversation id");
  });
});

test("a run that fails with an ERROR envelope is stored as failed with the agy error text", () => {
  // Why: the failure arrives as exit 1 plus an ERROR envelope on stdout and an EMPTY stderr.
  // A bridge that only reads stderr would store a failed run with no explanation, and a bridge
  // that only reads the exit code of a status:"ERROR" envelope would store it as completed.
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir, "fail-print");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "run", "do the thing"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /fake agy failed the print run/);

  withPluginData(pluginDataDir, () => {
    const jobs = listJobs(repo);
    assert.equal(jobs[0].status, "failed");
    // The stored record must carry the reason, or /agy:runs and /agy:show show a blank failure.
    assert.match(
      `${jobs[0].errorMessage ?? ""}
${jobs[0].summary ?? ""}`,
      /fake agy failed the print run/
    );
  });
});

test("a run that crashes without an envelope is stored as failed", () => {
  // Why: no envelope at all must not be read as "an empty successful answer".
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir, "crash-print");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "README.md"), "hello\n");
  run("git", ["add", "README.md"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const result = run("node", [SCRIPT, "run", "do the thing"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.notEqual(result.status, 0);

  withPluginData(pluginDataDir, () => {
    const jobs = listJobs(repo);
    assert.equal(jobs[0].status, "failed");
    assert.equal(jobs[0].threadId ?? null, null);
  });
});

test("--resume-last against a conversation agy no longer has fails instead of silently starting a new one", () => {
  // Why: agy answers an unknown --conversation id with a warning and a BRAND NEW conversation.
  // Adopting it would tell the user "resumed" while every bit of prior context is gone, and
  // would then store the new id as if the old thread still existed.
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const jobId = withPluginData(pluginDataDir, () => {
    const id = generateJobId("run");
    const job = {
      id,
      kind: "task",
      kindLabel: "delegate",
      title: "Antigravity Delegate",
      workspaceRoot: repo,
      jobClass: "task",
      summary: "earlier delegate run",
      status: "completed",
      phase: "done",
      threadId: MISSING_CONVERSATION_ID,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    writeJobFile(repo, id, job);
    upsertJob(repo, job);
    return id;
  });

  const result = run("node", [SCRIPT, "run", "--resume-last", "keep going"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.notEqual(result.status, 0, "resuming a missing conversation must not be reported as success");
  assert.match(`${result.stdout}\n${result.stderr}`, /was not found/i);

  withPluginData(pluginDataDir, () => {
    const jobs = listJobs(repo);
    const resumeJob = jobs.find((job) => job.id !== jobId);
    assert.ok(resumeJob, "the resume attempt should be recorded as its own run");
    assert.equal(resumeJob.status, "failed");
    assert.equal(resumeJob.threadId ?? null, null, "the new conversation id must not be adopted");
  });
});

test("runs and show surface the latest finished run", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const task = run("node", [SCRIPT, "run", "--json", "do a small thing"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(task.status, 0, task.stderr);

  const status = run("node", [SCRIPT, "runs", "--json"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(status.status, 0, status.stderr);
  const statusPayload = JSON.parse(status.stdout);
  assert.ok(statusPayload.latestFinished);
  assert.equal(statusPayload.latestFinished.status, "completed");
  assert.equal(statusPayload.needsReview, undefined);

  const result = run("node", [SCRIPT, "show"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /Handled the requested task|conversation ID|Run:/i);
});

// Post-run change detection (PORT-MAP "Post-run change detection", AGY-CLI-CONTRACT "Read-only is
// NOT enforced by agy"). agy answers SUCCESS whether or not it wrote to the repository, and the
// `rogue-write` fixture reproduces exactly that: a normal SUCCESS envelope plus a file the run
// was never allowed to create. Comparing the working tree before and after the run is the only
// feedback loop that tells a user their read-only review touched the repo.
const CHANGE_WARNING = /Warning: this read-only run modified files:/;
const CHANGE_WARNING_SECOND_LINE =
  "Something else may have written them during the run; check git diff before trusting the result.";
const MODIFIED_SUMMARY_PREFIX = "[modified files] ";

function setupRogueRepo(scenario = "rogue-write") {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir, scenario);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "src.js"), "export const value = 1;\n");
  run("git", ["add", "src.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });
  return { repo, binDir, pluginDataDir };
}

test("a read-only run warns about files agy wrote behind its back and records them on the job", () => {
  const { repo, binDir, pluginDataDir } = setupRogueRepo();

  const result = run("node", [SCRIPT, "run", "audit the auth boundary"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    fs.existsSync(path.join(repo, ROGUE_WRITE_FILE)),
    true,
    "the rogue-write fixture must actually have written the file the run is warned about"
  );
  assert.match(result.stdout, CHANGE_WARNING);
  assert.match(result.stdout, new RegExp(ROGUE_WRITE_FILE.replace(".", "\\.")));
  // Why the ordering: the answer reads like a clean success ("Handled the requested task"). If
  // the warning came after it, a user skimming the top of the output would never learn that a
  // read-only run edited the repository.
  assert.ok(
    result.stdout.indexOf("Warning: this read-only run modified files:") <
      result.stdout.indexOf("Handled the requested task"),
    `the warning must precede the model answer:\n${result.stdout}`
  );
  // Why the second line: detection compares the whole working tree, so an editor save, a watcher
  // or a concurrent /agy:delegate --write lands in this list too. Stating only "this run modified
  // files" would be an accusation the bridge cannot back up; the user has to be sent to `git
  // diff` rather than to a conclusion.
  assert.ok(
    result.stdout.includes(CHANGE_WARNING_SECOND_LINE),
    `the warning must qualify what it observed:\n${result.stdout}`
  );
  assert.ok(
    result.stdout.indexOf(CHANGE_WARNING_SECOND_LINE) < result.stdout.indexOf("Handled the requested task"),
    `the qualification belongs with the warning, above the answer:\n${result.stdout}`
  );

  withPluginData(pluginDataDir, () => {
    const indexed = listJobs(repo)[0];
    // The stored job record is what /agy:show reads, so it has to name the files.
    const stored = readStoredJobFromDisk(repo, indexed.id);
    assert.ok(
      Array.isArray(stored.unexpectedChanges),
      `expected unexpectedChanges array, got ${JSON.stringify(stored.unexpectedChanges)}`
    );
    assert.ok(
      stored.unexpectedChanges.some((entry) => String(entry).includes(ROGUE_WRITE_FILE)),
      `unexpectedChanges must name the written file: ${JSON.stringify(stored.unexpectedChanges)}`
    );
    // Why the summary prefix: /agy:runs renders the run index, which carries the summary but not
    // the file list. Without the prefix a run that silently modified the tree is
    // indistinguishable there from a clean one.
    assert.ok(
      String(indexed.summary ?? "").startsWith(MODIFIED_SUMMARY_PREFIX),
      `summary must start with "${MODIFIED_SUMMARY_PREFIX}", got ${JSON.stringify(indexed.summary)}`
    );
  });
});

test("a --write run does not warn about the files it was asked to change", () => {
  // Why: /agy:delegate --write exists to change the repository. Warning about its own edits (or
  // tagging the summary "[modified files]") would train users to ignore the warning that matters.
  const { repo, binDir, pluginDataDir } = setupRogueRepo();

  const result = run("node", [SCRIPT, "run", "--write", "make the change"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(repo, ROGUE_WRITE_FILE)), true);
  assert.doesNotMatch(result.stdout, CHANGE_WARNING);

  withPluginData(pluginDataDir, () => {
    const indexed = listJobs(repo)[0];
    const stored = readStoredJobFromDisk(repo, indexed.id);
    assert.equal(stored.unexpectedChanges ?? null, null, JSON.stringify(stored.unexpectedChanges));
    assert.ok(
      !String(indexed.summary ?? "").startsWith(MODIFIED_SUMMARY_PREFIX),
      `a write run must not be tagged as unexpectedly modified: ${JSON.stringify(indexed.summary)}`
    );
  });
});

test("review --wait warns when the reviewed repository was modified by the review itself", () => {
  // Why: /agy:review is the command users pick precisely because they believe it cannot touch
  // their tree. It is the read-only path with the largest prompt, so it is the one where the
  // preamble is most likely to be ignored by the model.
  const { repo, binDir, pluginDataDir } = setupRogueRepo();
  fs.writeFileSync(path.join(repo, "src.js"), "export const value = 2;\n");

  const result = run("node", [SCRIPT, "review", "--wait"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(path.join(repo, ROGUE_WRITE_FILE)), true);
  assert.match(result.stdout, CHANGE_WARNING);
  assert.match(result.stdout, new RegExp(ROGUE_WRITE_FILE.replace(".", "\\.")));
});

test("a read-only review does not warn about changes that were already in the tree", () => {
  // Why: the warning is only useful if it means "this run did it". A review of a dirty working
  // tree is the normal case, so blaming pre-existing edits on the run would make the warning
  // noise and hide the real event.
  const { repo, binDir, pluginDataDir } = setupRogueRepo("default");
  fs.writeFileSync(path.join(repo, "src.js"), "export const value = 2;\n");
  fs.writeFileSync(path.join(repo, "untracked-before.txt"), "mine\n");

  const result = run("node", [SCRIPT, "review", "--wait"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stdout, CHANGE_WARNING);
});

test("runs --json reports the same unexpectedChanges as the stored job", () => {
  // Why: /agy:runs is the list view and the only thing an automation reads to decide whether a
  // run can be trusted. The stored job file (what /agy:show reads) already names the files, so an
  // index that reports null for the same run makes the two views disagree: a run whose summary is
  // tagged "[modified files]" would look clean to anything reading the index.
  const { repo, binDir, pluginDataDir } = setupRogueRepo();

  const runResult = run("node", [SCRIPT, "run", "audit the auth boundary"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(runResult.status, 0, runResult.stderr);

  const listed = run("node", [SCRIPT, "runs", "--json"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(listed.status, 0, listed.stderr);

  const payload = JSON.parse(listed.stdout);
  const indexed = payload.latestFinished;
  assert.ok(indexed, `expected a finished run in ${listed.stdout}`);
  assert.ok(
    Array.isArray(indexed.unexpectedChanges),
    `runs --json must carry the file list, got ${JSON.stringify(indexed.unexpectedChanges)}`
  );
  assert.ok(
    indexed.unexpectedChanges.some((entry) => String(entry).includes(ROGUE_WRITE_FILE)),
    `runs --json must name the written file: ${JSON.stringify(indexed.unexpectedChanges)}`
  );

  withPluginData(pluginDataDir, () => {
    const stored = readStoredJobFromDisk(repo, indexed.id);
    assert.deepEqual(
      indexed.unexpectedChanges,
      stored.unexpectedChanges,
      "the index and the job file must not disagree about what the run touched"
    );
  });
});

test("change detection ignores the plugin's own state directory inside the workspace", () => {
  // Why: CLAUDE_PLUGIN_DATA is host-provided and can point inside the repository. The bridge
  // writes state.json, the job record and the run log while the run is in flight, so those files
  // appear in `git status` during every read-only run. Blaming them on agy would make /agy:review
  // warn about itself every single time, and a warning that always fires is a warning nobody
  // reads when agy really does write. The fake writes into the state directory here to stand in
  // for that self-inflicted churn (and for a second bridge command running concurrently).
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = path.join(repo, ".agy-plugin-data");
  installFakeAgy(binDir, "rogue-write");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "src.js"), "export const value = 1;\n");
  run("git", ["add", "src.js"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const stateDir = withPluginData(pluginDataDir, () => resolveStateDir(repo));
  const stateFileWrittenDuringRun = path.join(stateDir, "jobs", "concurrent-writer.json");

  const result = run("node", [SCRIPT, "run", "audit the auth boundary"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, {
      FAKE_AGY_ROGUE_PATH: stateFileWrittenDuringRun
    })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(
    fs.existsSync(stateFileWrittenDuringRun),
    true,
    "the fixture must have written into the state directory for this test to mean anything"
  );
  // The file has to be visible to the detector in the first place, otherwise this test would
  // pass even with the exclusion removed.
  const porcelain = run("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: repo });
  assert.match(
    porcelain.stdout.replace(/\\/g, "/"),
    /\.agy-plugin-data\/state\/.*concurrent-writer\.json/,
    `git must see the state file as a working-tree change: ${porcelain.stdout}`
  );

  assert.doesNotMatch(result.stdout, CHANGE_WARNING);
  assert.doesNotMatch(result.stdout, /concurrent-writer\.json/);

  withPluginData(pluginDataDir, () => {
    const indexed = listJobs(repo)[0];
    const stored = readStoredJobFromDisk(repo, indexed.id);
    assert.equal(stored.unexpectedChanges ?? null, null, JSON.stringify(stored.unexpectedChanges));
    assert.ok(
      !String(indexed.summary ?? "").startsWith(MODIFIED_SUMMARY_PREFIX),
      `the run must not be tagged for the plugin's own writes: ${JSON.stringify(indexed.summary)}`
    );
  });
});

/** A copy of `env` whose only PATH entry is `dir`, whatever case the host spells PATH in. */
function envWithPathOnly(env, dir) {
  const next = {};
  for (const [key, value] of Object.entries(env)) {
    if (!/^path$/i.test(key)) {
      next[key] = value;
    }
  }
  next.PATH = dir;
  return next;
}

test("check reports that node itself is reachable on PATH", () => {
  // Why: the bridge always runs under node, so probing process.execPath can never fail — but
  // hooks/hooks.json launches the session hooks as a bare `node`. If check only reported the
  // version it would say "ready" on a machine where every hook silently dies, which is the one
  // node problem /agy:check exists to catch.
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);

  const result = run(process.execPath, [SCRIPT, "check", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.ok(payload.node.detail.includes("(on PATH)"), `node detail: ${payload.node.detail}`);
  assert.doesNotMatch(payload.node.detail, /WARNING/);
  assert.equal(payload.ready, true);
});

test("check warns and is not ready when node is missing from PATH", () => {
  // Why: this is the failure the version probe cannot see. The hooks (SessionStart/SessionEnd)
  // are spawned as `node`, so without it on PATH the plugin loses its session lifecycle while
  // every other probe still looks healthy. `ready: true` there would send the user straight into
  // a run whose bookkeeping never fires.
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  // The fake agy is pinned to its .mjs form on purpose: the POSIX launcher is a `#!/usr/bin/env
  // node` script, so with node off PATH the fixture itself would stop working and the test would
  // "pass" because agy went missing rather than because node did.
  const { scriptPath } = installFakeAgy(binDir);

  const result = run(process.execPath, [SCRIPT, "check", "--json"], {
    cwd: ROOT,
    env: envWithPathOnly(pluginDataEnv(pluginDataDir, binDir, { AGY_BINARY: scriptPath }), binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.node.detail, /WARNING: 'node' not found on PATH/);
  assert.equal(payload.ready, false);
  // The rest of the report must still be healthy, otherwise this test would pass for the wrong
  // reason (an agy that also went missing with PATH).
  assert.equal(payload.agy.available, true, JSON.stringify(payload.agy));
  assert.equal(payload.auth.loggedIn, true, JSON.stringify(payload.auth));
});

function processAlive(pid) {
  if (process.platform === "win32") {
    const tasklist = run("tasklist", ["/FI", `PID eq ${pid}`, "/NH"]);
    return String(tasklist.stdout ?? "").includes(String(pid));
  }
  try {
    process.kill(pid, 0);
  } catch (error) {
    return error?.code !== "ESRCH";
  }
  // Zombies still accept kill(0); treat them as not running.
  const ps = run("ps", ["-p", String(pid), "-o", "stat="]);
  const stat = String(ps.stdout ?? "").trim().toUpperCase();
  if (!stat || stat.includes("Z")) {
    return false;
  }
  return true;
}

test("stop terminates a tracked sleeper process and marks run cancelled", () => {
  // Why: a background run owns two processes (the Node worker and the agy child). Stopping only
  // the bookkeeping would leave a real agy run alive, still editing the repository.
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const agent = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], {
    cwd: repo,
    stdio: "ignore",
    detached: true
  });
  agent.unref();
  const bridge = spawn(process.execPath, ["-e", "setInterval(()=>{}, 1000)"], {
    cwd: repo,
    stdio: "ignore",
    detached: true
  });
  bridge.unref();
  const agentPid = agent.pid;
  const bridgePid = bridge.pid;

  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;
  try {
    const jobId = generateJobId("run");
    const jobsDir = path.join(resolveStateDir(repo), "jobs");
    fs.mkdirSync(jobsDir, { recursive: true });
    const logFile = path.join(jobsDir, `${jobId}.log`);
    fs.writeFileSync(logFile, "", "utf8");
    const job = {
      id: jobId,
      kind: "task",
      kindLabel: "delegate",
      title: "Antigravity Delegate",
      workspaceRoot: repo,
      jobClass: "task",
      summary: "fake running",
      status: "running",
      phase: "running",
      bridgePid,
      pid: bridgePid,
      agentPid,
      logFile,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString()
    };
    writeJobFile(repo, jobId, job);
    upsertJob(repo, job);

    const result = run("node", [SCRIPT, "stop", jobId, "--json"], {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir)
    });

    assert.equal(result.status, 0, result.stderr);
    const payload = JSON.parse(result.stdout);
    assert.equal(payload.status, "cancelled");
    assert.equal(payload.jobId, jobId);
    assert.equal(payload.killDelivered, true);
    assert.ok(payload.killTargets?.includes(agentPid));
    assert.ok(payload.killTargets?.includes(bridgePid));

    const jobs = listJobs(repo);
    const cancelled = jobs.find((entry) => entry.id === jobId);
    assert.equal(cancelled?.status, "cancelled");

    // Both process trees must actually be dead.
    assert.equal(processAlive(agentPid), false);
    assert.equal(processAlive(bridgePid), false);
  } finally {
    if (previous == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previous;
    }
    for (const pid of [agentPid, bridgePid]) {
      try {
        process.kill(-pid, "SIGKILL");
      } catch {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // already dead
        }
      }
    }
  }
});

function killPidTree(pid) {
  if (!Number.isFinite(pid) || pid <= 0) {
    return;
  }
  if (process.platform === "win32") {
    run("taskkill", ["/PID", String(pid), "/T", "/F"]);
    return;
  }
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already dead
    }
  }
}

async function waitForStoredJob(repo, pluginDataDir, jobId, predicate, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs;
  let stored = null;
  for (;;) {
    stored = withPluginData(pluginDataDir, () => readStoredJobFromDisk(repo, jobId));
    if (stored && predicate(stored)) {
      return stored;
    }
    if (Date.now() >= deadline) {
      return stored;
    }
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

test("stop on a live background run leaves the workspace usable", async () => {
  // Why: this is the /agy:stop defect found in the Phase 4 DoD run. stop kills the agy child,
  // the detached run-worker wakes up to record its own terminal status and takes the state
  // lock, and stop's next kill removes the worker while it holds the lock. The leftover
  // state.json.lock is not cosmetic: every later state write in that workspace then fails with
  // "Timed out acquiring state lock" until a human deletes the file by hand, so one stop
  // bricks the repository's run history.
  //
  // The race is real but not deterministic — the fake agy sleeps, so which of the two kills
  // lands first is up to the OS scheduler. The assertions are kept regardless: they are the
  // guard for the stale-lock recovery path, and they fail loudly if stop ever leaves a lock.
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir, "slow-print");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const env = pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_SLEEP_MS: "30000" });

  const launch = run("node", [SCRIPT, "run", "--background", "--json", "write a long essay"], {
    cwd: repo,
    env
  });
  assert.equal(launch.status, 0, `${launch.stdout}\n${launch.stderr}`);
  const jobId = JSON.parse(launch.stdout).jobId;

  const pids = [];
  try {
    // Stop must race a worker that is actually mid-run, which is only true once the worker has
    // recorded the pid of the agy child it spawned.
    const running = await waitForStoredJob(
      repo,
      pluginDataDir,
      jobId,
      (job) => job.status === "running" && Number.isFinite(job.agentPid)
    );
    assert.ok(running, `background job ${jobId} never wrote a job file`);
    assert.equal(running.status, "running", JSON.stringify(running));
    assert.ok(Number.isFinite(running.agentPid), `no agy child pid recorded: ${JSON.stringify(running)}`);
    pids.push(running.agentPid, running.bridgePid);

    const stopResult = run("node", [SCRIPT, "stop", jobId], { cwd: repo, env });
    assert.equal(stopResult.status, 0, `${stopResult.stdout}\n${stopResult.stderr}`);
    assert.match(stopResult.stdout, /Stopped/);

    const runsResult = run("node", [SCRIPT, "runs", "--json"], { cwd: repo, env });
    assert.equal(runsResult.status, 0, `${runsResult.stdout}\n${runsResult.stderr}`);
    const runsPayload = JSON.parse(runsResult.stdout);
    const stopped = [...runsPayload.running, runsPayload.latestFinished, ...runsPayload.recent]
      .filter(Boolean)
      .find((job) => job.id === jobId);
    assert.equal(stopped?.status, "cancelled", JSON.stringify(runsPayload));

    const lockPath = withPluginData(pluginDataDir, () =>
      path.join(resolveStateDir(repo), "state.json.lock")
    );
    assert.equal(
      fs.existsSync(lockPath),
      false,
      `stop left a state lock behind; every later run in this workspace would fail: ${lockPath}`
    );
  } finally {
    for (const pid of pids) {
      killPidTree(pid);
    }
  }
});

test("enqueueBackgroundJob writes the job file before spawning the worker", async () => {
  // Why: if the worker starts first it can finish and claim a terminal status before the job
  // record exists, and the completed result is then written to nothing.
  const { enqueueBackgroundJob } = await import("../plugins/agy/scripts/agy-bridge.mjs");
  const repo = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;

  try {
    const events = [];
    const job = {
      id: generateJobId("run"),
      kind: "task",
      kindLabel: "delegate",
      title: "Antigravity Delegate",
      workspaceRoot: repo,
      jobClass: "task",
      summary: "bg order",
      write: false
    };

    const result = enqueueBackgroundJob(
      repo,
      job,
      { kind: "task", cwd: repo, prompt: "hello", write: false, resumeLast: false, jobId: job.id },
      {
        spawnWorker(cwd, jobId) {
          events.push("spawn");
          const stored = readStoredJobFromDisk(repo, jobId);
          events.push(stored ? "job-present-at-spawn" : "job-missing-at-spawn");
          assert.ok(stored, "job file must exist before worker spawn");
          assert.equal(stored.status, "queued");
          assert.equal(stored.pid, null);
          return { pid: 424242 };
        }
      }
    );

    assert.deepEqual(events, ["spawn", "job-present-at-spawn"]);
    assert.equal(result.payload.status, "queued");
    assert.equal(result.payload.pid, 424242);
    assert.equal(result.payload.bridgePid, 424242);
    const jobs = listJobs(repo);
    assert.equal(jobs[0].pid, 424242);
    // Why: agy assigns the conversation id only during the run, so a queued job has none.
    // Anything that renders a queued job must tolerate that instead of printing a resume hint.
    assert.equal(jobs[0].threadId ?? null, null);
  } finally {
    if (previous == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previous;
    }
  }
});

function readStoredJobFromDisk(workspaceRoot, jobId) {
  const jobFile = path.join(resolveStateDir(workspaceRoot), "jobs", `${jobId}.json`);
  if (!fs.existsSync(jobFile)) {
    return null;
  }
  return JSON.parse(fs.readFileSync(jobFile, "utf8"));
}

test("import transfers the Claude transcript and prints the agy resume command", () => {
  // Why: agy has no session import, so /agy:import is only useful if it hands back a real
  // conversation id the user can resume with `agy --conversation <id>`.
  const configDir = makeTempDir();
  const projects = path.join(configDir, "projects", "demo");
  fs.mkdirSync(projects, { recursive: true });
  const sessionPath = path.join(projects, "sess-transfer.jsonl");
  fs.writeFileSync(
    sessionPath,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "port the plugin" } }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: "runtime is ported" }] }
      })
    ].join("\n") + "\n",
    "utf8"
  );

  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const fakeAgyLog = path.join(pluginDataDir, "fake-agy.log");
  installFakeAgy(binDir);
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "import", "--source", sessionPath, "--json"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, {
      CLAUDE_CONFIG_DIR: configDir,
      FAKE_AGY_LOG: fakeAgyLog
    })
  });

  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const payload = JSON.parse(result.stdout);
  assert.match(payload.threadId, /^[0-9a-f-]{36}$/i);
  assert.equal(payload.resumeCommand, `agy --conversation ${payload.threadId}`);
  assert.match(payload.summary, /Loaded the transcript/);

  // The transfer must be read-only: it is loading context, not authorising edits.
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.equal(argv[argv.indexOf("--mode") + 1], "plan");
  assert.ok(!argv.includes("--dangerously-skip-permissions"), argv.join(" "));
  assert.match(argv[argv.indexOf("-p") + 1], /transcript of a Claude Code session/);
});

test("import refuses a transcript outside the Claude projects directory", () => {
  // Why: --source is user-supplied. Without containment, /agy:import becomes a way to ship any
  // file on disk into an external CLI.
  const configDir = makeTempDir();
  fs.mkdirSync(path.join(configDir, "projects"), { recursive: true });
  const strayPath = path.join(makeTempDir(), "stray.jsonl");
  fs.writeFileSync(strayPath, '{"type":"user","message":{"role":"user","content":"secret"}}\n', "utf8");

  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "import", "--source", strayPath, "--json"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { CLAUDE_CONFIG_DIR: configDir })
  });

  assert.notEqual(result.status, 0);
  assert.match(`${result.stdout}\n${result.stderr}`, /only from|not found/i);
});

test("run-resume-candidate reports available after a completed run with conversation id", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const sessionId = "claude-session-1";
  const task = run("node", [SCRIPT, "run", "first task"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, {
      AGY_CC_SESSION_ID: sessionId
    })
  });
  assert.equal(task.status, 0, task.stderr);

  const candidate = run("node", [SCRIPT, "run-resume-candidate", "--json"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, {
      AGY_CC_SESSION_ID: sessionId
    })
  });
  assert.equal(candidate.status, 0, candidate.stderr);
  const payload = JSON.parse(candidate.stdout);
  assert.equal(payload.available, true);
  assert.ok(payload.candidate?.threadId);
});

test("run-resume-candidate reports unavailable when the only run has no conversation id", () => {
  // Why: a failed or in-flight run has threadId null. Offering it as a resume candidate would
  // build `agy --conversation null` and start an unrelated conversation.
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir, "fail-print");
  initGitRepo(repo);
  fs.writeFileSync(path.join(repo, "a.txt"), "a\n");
  run("git", ["add", "a.txt"], { cwd: repo });
  run("git", ["commit", "-m", "init"], { cwd: repo });

  const sessionId = "claude-session-2";
  run("node", [SCRIPT, "run", "first task"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { AGY_CC_SESSION_ID: sessionId })
  });

  const candidate = run("node", [SCRIPT, "run-resume-candidate", "--json"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { AGY_CC_SESSION_ID: sessionId })
  });
  assert.equal(candidate.status, 0, candidate.stderr);
  assert.equal(JSON.parse(candidate.stdout).available, false);
});

test("bridge CLI supports --help, -h, subcommand --help, and --version without invoking agy", () => {
  const topHelp = run("node", [SCRIPT, "-h"], { cwd: ROOT });
  assert.equal(topHelp.status, 0, topHelp.stderr);
  assert.match(topHelp.stdout, /Usage:/);
  assert.match(topHelp.stdout, /--prompt-file/);
  assert.match(topHelp.stdout, /--timeout-ms/);

  const reviewHelp = run("node", [SCRIPT, "review", "--help"], { cwd: ROOT });
  assert.equal(reviewHelp.status, 0, reviewHelp.stderr);
  assert.match(reviewHelp.stdout, /agy-bridge\.mjs review/);

  const runHelp = run("node", [SCRIPT, "run", "-h"], { cwd: ROOT });
  assert.equal(runHelp.status, 0, runHelp.stderr);
  assert.match(runHelp.stdout, /agy-bridge\.mjs run/);

  const version = run("node", [SCRIPT, "--version"], { cwd: ROOT });
  assert.equal(version.status, 0, version.stderr);
  assert.match(version.stdout.trim(), /^\d+\.\d+\.\d+/);

  const unknown = run("node", [SCRIPT, "no-such-cmd"], { cwd: ROOT });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /--help/);
});

test("run accepts --wait without warning and does not mistake --help inside a prompt for CLI help", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupReviewableRepo();

  const result = run("node", [SCRIPT, "run", "--wait", "explain the --help flag"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.doesNotMatch(result.stderr, /ignoring unknown option --wait/);
  assert.match(result.stdout, /Handled the requested task/);
});

test("run --background --resume-last fails fast when no prior delegate session exists", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);

  const result = run("node", [SCRIPT, "run", "--background", "--resume-last", "keep going"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /No previous Antigravity delegate session was found/);
  withPluginData(pluginDataDir, () => {
    assert.deepEqual(listJobs(repo), []);
  });
});

test("check provides actionable nextSteps when node is missing from PATH", () => {
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const { scriptPath } = installFakeAgy(binDir);

  const result = run(process.execPath, [SCRIPT, "check", "--json"], {
    cwd: ROOT,
    env: envWithPathOnly(pluginDataEnv(pluginDataDir, binDir, { AGY_BINARY: scriptPath }), binDir)
  });

  assert.equal(result.status, 0, result.stderr);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.ready, false);
  assert.ok(payload.nextSteps.some((step) => /Node\.js/i.test(step) && /PATH/.test(step)));
});

test("show preserves unexpectedChanges warning for a read-only run that modified files", () => {
  const { repo, binDir, pluginDataDir } = setupRogueRepo();

  const runResult = run("node", [SCRIPT, "run", "audit the auth boundary"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(runResult.status, 0, runResult.stderr);

  const shown = run("node", [SCRIPT, "show"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(shown.status, 0, shown.stderr);
  assert.match(shown.stdout, CHANGE_WARNING);
  assert.match(shown.stdout, new RegExp(ROGUE_WRITE_FILE.replace(".", "\\.")));
});

test("import forwards optional --model and --effort to agy", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupReviewableRepo();
  const configDir = makeTempDir();
  const projects = path.join(configDir, "projects", "demo");
  fs.mkdirSync(projects, { recursive: true });
  const sessionPath = path.join(projects, "sess.jsonl");
  fs.writeFileSync(
    sessionPath,
    JSON.stringify({ type: "user", message: { role: "user", content: "hi" } }) + "\n",
    "utf8"
  );

  const result = run(
    "node",
    [SCRIPT, "import", "--source", sessionPath, "--model", "gemini-3.6-flash-high", "--effort", "high", "--json"],
    {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir, {
        CLAUDE_CONFIG_DIR: configDir,
        FAKE_AGY_LOG: fakeAgyLog
      })
    }
  );

  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.equal(argv[argv.indexOf("--model") + 1], "gemini-3.6-flash-high");
  assert.equal(argv[argv.indexOf("--effort") + 1], "high");
});

test("models lists and filters available model slugs", () => {
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);

  const jsonResult = run("node", [SCRIPT, "models", "--query", "gemini 3.8", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(jsonResult.status, 0, jsonResult.stderr);
  const payload = JSON.parse(jsonResult.stdout);
  assert.equal(payload.total, 8);
  assert.equal(payload.matched, 2);
  assert.ok(payload.models.every((model) => model.id.includes("3.8")));

  const rendered = run("node", [SCRIPT, "models"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(rendered.status, 0, rendered.stderr);
  assert.match(rendered.stdout, /# Antigravity Models/);
  assert.match(rendered.stdout, /gemini-3\.8-flash-high/);
});

test("conversations searches saved sessions across workspaces with optional --deep", () => {
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const agyHome = makeTempDir();
  installFakeAgy(binDir);

  const transcriptDir = path.join(
    agyHome,
    "brain",
    "22222222-2222-4222-8222-222222222222",
    ".system_generated",
    "logs"
  );
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.writeFileSync(
    path.join(transcriptDir, "transcript.jsonl"),
    JSON.stringify({ role: "assistant", text: "found cross-repo-needle-99" }) + "\n",
    "utf8"
  );

  const byTitle = run("node", [SCRIPT, "conversations", "--query", "floor plans", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir, { AGY_HOME: agyHome })
  });
  assert.equal(byTitle.status, 0, byTitle.stderr);
  const titlePayload = JSON.parse(byTitle.stdout);
  assert.equal(titlePayload.matched, 1);
  assert.equal(titlePayload.conversations[0].id, "11111111-1111-4111-8111-111111111111");

  const deepRendered = run("node", [SCRIPT, "conversations", "--query", "cross-repo-needle-99", "--deep"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir, { AGY_HOME: agyHome })
  });
  assert.equal(deepRendered.status, 0, deepRendered.stderr);
  assert.match(deepRendered.stdout, /# Antigravity Conversations/);
  assert.match(deepRendered.stdout, /22222222-2222-4222-8222-222222222222/);
  assert.match(deepRendered.stdout, /cross-repo-needle-99/);
});

test("run --conversation resumes an explicit conversation ID and supports cross-workspace --cwd", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupReviewableRepo();
  const otherRepo = makeTempDir();
  initGitRepo(otherRepo);
  const explicitId = "11111111-1111-4111-8111-111111111111";

  const result = run(
    "node",
    [SCRIPT, "run", "--conversation", explicitId, "--cwd", otherRepo, "continue the work"],
    {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
    }
  );
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.equal(argv[argv.indexOf("--conversation") + 1], explicitId);
  assert.equal(
    fs.realpathSync.native(argv[argv.indexOf("--add-dir") + 1]),
    fs.realpathSync.native(otherRepo)
  );

  // Explicit --conversation cannot be combined with --resume-last or --fresh.
  const conflict = run(
    "node",
    [SCRIPT, "run", "--conversation", explicitId, "--fresh", "hi"],
    {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir)
    }
  );
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /Choose only one of --conversation/);

  // Explicit --conversation with an unknown ID still fails instead of adopting a fresh thread.
  const missing = run(
    "node",
    [SCRIPT, "run", "--conversation", MISSING_CONVERSATION_ID, "continue"],
    {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir)
    }
  );
  assert.notEqual(missing.status, 0);
  assert.match(`${missing.stdout}\n${missing.stderr}`, /was not found/i);
});

test("usage and agents subcommands render Markdown and structured JSON", () => {
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  installFakeAgy(binDir);

  const usageJson = run("node", [SCRIPT, "usage", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(usageJson.status, 0, usageJson.stderr);
  const usagePayload = JSON.parse(usageJson.stdout);
  assert.equal(usagePayload.groups[0].buckets[0].remainingPercent, 93);

  const usageRendered = run("node", [SCRIPT, "usage"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(usageRendered.status, 0, usageRendered.stderr);
  assert.match(usageRendered.stdout, /# Antigravity Quota Usage/);
  assert.match(usageRendered.stdout, /93%/);

  const agentsJson = run("node", [SCRIPT, "agents", "--json"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(agentsJson.status, 0, agentsJson.stderr);
  assert.equal(JSON.parse(agentsJson.stdout).total, 2);

  const agentsRendered = run("node", [SCRIPT, "agents"], {
    cwd: ROOT,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.equal(agentsRendered.status, 0, agentsRendered.stderr);
  assert.match(agentsRendered.stdout, /# Antigravity Agents/);
  assert.match(agentsRendered.stdout, /`reviewer`/);
});

test("run supports --json-schema, repeatable --add-dir, --agent, --remote-agent, and --project", () => {
  const { repo, binDir, pluginDataDir, fakeAgyLog } = setupReviewableRepo();
  const extraDir = makeTempDir();
  const schemaFile = path.join(makeTempDir(), "custom-schema.json");
  fs.writeFileSync(
    schemaFile,
    JSON.stringify({ type: "object", properties: { summary: { type: "string" } } }),
    "utf8"
  );

  const result = run(
    "node",
    [
      SCRIPT,
      "run",
      "--json",
      "--json-schema",
      schemaFile,
      "--add-dir",
      extraDir,
      "--agent",
      "architect",
      "--project",
      "proj-9",
      "--remote-agent",
      "extract summary"
    ],
    {
      cwd: repo,
      env: pluginDataEnv(pluginDataDir, binDir, { FAKE_AGY_LOG: fakeAgyLog })
    }
  );
  assert.equal(result.status, 0, `${result.stderr}\n${result.stdout}`);
  const payload = JSON.parse(result.stdout);
  assert.equal(payload.structuredOutput?.summary, FAKE_REVIEW_SUMMARY);

  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.ok(argv.includes("--json-schema"));
  assert.equal(argv[argv.indexOf("--agent") + 1], "architect");
  assert.equal(argv[argv.indexOf("--project") + 1], "proj-9");
  assert.ok(argv.includes("--remote-agent"));
  const addDirs = argv.filter((_, index) => index > 0 && argv[index - 1] === "--add-dir");
  assert.equal(addDirs.length, 2);

  const badSchema = run("node", [SCRIPT, "run", "--json-schema", "{not-json", "hi"], {
    cwd: repo,
    env: pluginDataEnv(pluginDataDir, binDir)
  });
  assert.notEqual(badSchema.status, 0);
  assert.match(badSchema.stderr, /Invalid inline --json-schema/);
});
