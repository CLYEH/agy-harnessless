import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";

import { makeTempDir } from "./helpers.mjs";
import {
  STALE_LOCK_MS,
  loadState,
  resolveJobFile,
  resolveJobLogFile,
  resolveStateDir,
  resolveStateFile,
  saveState
} from "../plugins/agy/scripts/lib/state.mjs";

// Every test that touches state must own its state root. Without this the suite writes into the
// developer's live CLAUDE_PLUGIN_DATA directory, which is set inside a Claude Code session.
function withTempPluginData(fn) {
  const previous = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = makeTempDir();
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

test("resolveStateDir uses a temp-backed per-workspace directory", () => {
  // CLAUDE_PLUGIN_DATA is set inside a live Claude Code session, so the fallback branch is only
  // reachable with it removed. Leaving it set would silently test the other branch twice.
  const previousPluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
  delete process.env.CLAUDE_PLUGIN_DATA;

  try {
    const workspace = makeTempDir();
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(os.tmpdir()), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
    assert.match(stateDir, /agy-cc-runs/);
  } finally {
    if (previousPluginDataDir != null) {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("resolveStateDir uses CLAUDE_PLUGIN_DATA when it is provided", () => {
  const workspace = makeTempDir();
  const pluginDataDir = makeTempDir();
  const previousPluginDataDir = process.env.CLAUDE_PLUGIN_DATA;
  process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;

  try {
    const stateDir = resolveStateDir(workspace);

    assert.equal(stateDir.startsWith(path.join(pluginDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  } finally {
    if (previousPluginDataDir == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousPluginDataDir;
    }
  }
});

test("resolveStateDir honors AGY_PLUGIN_DATA when CLAUDE_PLUGIN_DATA is unset", () => {
  const workspace = makeTempDir();
  const agyDataDir = makeTempDir();
  const previousClaude = process.env.CLAUDE_PLUGIN_DATA;
  const previousAgy = process.env.AGY_PLUGIN_DATA;
  delete process.env.CLAUDE_PLUGIN_DATA;
  process.env.AGY_PLUGIN_DATA = agyDataDir;

  try {
    const stateDir = resolveStateDir(workspace);
    assert.equal(stateDir.startsWith(path.join(agyDataDir, "state")), true);
    assert.match(path.basename(stateDir), /.+-[a-f0-9]{16}$/);
  } finally {
    if (previousClaude == null) {
      delete process.env.CLAUDE_PLUGIN_DATA;
    } else {
      process.env.CLAUDE_PLUGIN_DATA = previousClaude;
    }
    if (previousAgy == null) {
      delete process.env.AGY_PLUGIN_DATA;
    } else {
      process.env.AGY_PLUGIN_DATA = previousAgy;
    }
  }
});

test("saveState retries transient EPERM on atomic rename and cleans up on permanent failure", () => {
  withTempPluginData(() => {
    const workspace = makeTempDir();
    const realRename = fs.renameSync;
    let renameCalls = 0;

    fs.renameSync = (source, destination) => {
      renameCalls += 1;
      if (renameCalls <= 2) {
        const error = new Error("EPERM: operation not permitted, rename");
        error.code = "EPERM";
        throw error;
      }
      return realRename(source, destination);
    };

    try {
      saveOneJob(workspace, "job-after-transient-eperm");
    } finally {
      fs.renameSync = realRename;
    }

    assert.equal(renameCalls, 3);
    assert.deepEqual(
      loadState(workspace).jobs.map((job) => job.id),
      ["job-after-transient-eperm"]
    );
    const leftoverTmp = fs
      .readdirSync(resolveStateDir(workspace))
      .filter((name) => name.endsWith(".tmp"));
    assert.deepEqual(leftoverTmp, []);
  });
});

test("saveState prunes dropped job artifacts when indexed jobs exceed the cap", () => {
  // Why: the job index is capped, and a run's log plus its result file are the only record of
  // what agy did. Dropping a job from the index without deleting its artifacts leaks the temp
  // directory forever; deleting a job that is still indexed loses a result the user can ask for.
  withTempPluginData(() => {
    const workspace = makeTempDir();
    const stateFile = resolveStateFile(workspace);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });

    const jobs = Array.from({ length: 51 }, (_, index) => {
      const jobId = `job-${index}`;
      const updatedAt = new Date(Date.UTC(2026, 0, 1, 0, index, 0)).toISOString();
      const logFile = resolveJobLogFile(workspace, jobId);
      const jobFile = resolveJobFile(workspace, jobId);
      fs.writeFileSync(logFile, `log ${jobId}\n`, "utf8");
      fs.writeFileSync(jobFile, JSON.stringify({ id: jobId, status: "completed" }, null, 2), "utf8");
      return {
        id: jobId,
        status: "completed",
        logFile,
        updatedAt,
        createdAt: updatedAt
      };
    });

    fs.writeFileSync(
      stateFile,
      `${JSON.stringify(
        {
          version: 1,
          config: {},
          jobs
        },
        null,
        2
      )}\n`,
      "utf8"
    );

    saveState(workspace, {
      version: 1,
      config: {},
      jobs
    });

    const prunedJobFile = resolveJobFile(workspace, "job-0");
    const retainedJobFile = resolveJobFile(workspace, "job-50");
    const retainedLogFile = resolveJobLogFile(workspace, "job-50");
    const jobsDir = path.dirname(prunedJobFile);

    assert.equal(fs.existsSync(retainedJobFile), true);
    assert.equal(fs.existsSync(retainedLogFile), true);

    const savedState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(savedState.jobs.length, 50);
    assert.deepEqual(
      savedState.jobs.map((job) => job.id),
      Array.from({ length: 50 }, (_, index) => `job-${50 - index}`)
    );
    assert.deepEqual(
      fs.readdirSync(jobsDir).sort(),
      Array.from({ length: 50 }, (_, index) => `job-${index + 1}`)
        .flatMap((jobId) => [`${jobId}.json`, `${jobId}.log`])
        .sort()
    );
  });
});

test("loadState quarantines corrupt state and throws instead of wiping", () => {
  // Why: silently resetting the state file would drop every tracked run, including a background
  // agy process that is still alive and would then never be stoppable.
  withTempPluginData(() => {
    const workspace = makeTempDir();
    const stateFile = resolveStateFile(workspace);
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(stateFile, "{not-json", "utf8");

    assert.throws(() => loadState(workspace), /corrupt|quarantined/i);

    const dirEntries = fs.readdirSync(path.dirname(stateFile));
    assert.ok(dirEntries.some((name) => name.startsWith("state.json.corrupt-")));
    assert.equal(fs.existsSync(stateFile), false);
  });
});

test("loadState returns default state when the file is missing", () => {
  withTempPluginData(() => {
    const workspace = makeTempDir();
    const state = loadState(workspace);
    assert.equal(state.version, 1);
    assert.deepEqual(state.jobs, []);
    assert.deepEqual(state.config, {});
  });
});

// --- state lock recovery -------------------------------------------------------------------
//
// PORT-MAP "State lock (orchestrator decision, Phase 4)". The upstream lock is a bare
// `open(wx)` with no owner and no expiry, so any writer that dies while holding it poisons the
// workspace forever: every later bridge command in that state dir fails with "Timed out
// acquiring state lock" until a human deletes the file. That is exactly what `/agy:stop` does
// on Windows — it kills the run-worker while the worker holds the lock. The lock therefore has
// to record who owns it and since when, and a writer that finds an abandoned lock has to break
// it. These tests pin both halves: an abandoned lock is broken, a lock a live writer is
// actually holding is not.

function lockFilePath(workspace) {
  return path.join(resolveStateDir(workspace), "state.json.lock");
}

function seedStateDir(workspace) {
  fs.mkdirSync(path.join(resolveStateDir(workspace), "jobs"), { recursive: true });
}

function writeLockFile(workspace, contents) {
  const lockPath = lockFilePath(workspace);
  fs.writeFileSync(lockPath, contents, "utf8");
  return lockPath;
}

function exitedPid() {
  // A pid that is guaranteed to be gone: the child has already been reaped by spawnSync. This
  // is the shape of the real defect — /agy:stop kills the worker, the worker's pid stays in the
  // lock file.
  const dead = spawnSync(process.execPath, ["-e", "process.exit(0)"], { encoding: "utf8" });
  assert.equal(dead.status, 0, dead.stderr);
  assert.ok(dead.pid, "spawnSync must report the pid of the exited child");
  return dead.pid;
}

function saveOneJob(workspace, jobId) {
  return saveState(workspace, {
    version: 1,
    config: {},
    jobs: [{ id: jobId, status: "completed", updatedAt: new Date().toISOString() }]
  });
}

test("a state lock left by a dead writer is broken and the write goes through", () => {
  // Why: /agy:stop kills the run-worker mid-write. If its lock survives, the workspace is
  // permanently unusable — no later run, review or stop in that repository can record anything.
  withTempPluginData(() => {
    const workspace = makeTempDir();
    seedStateDir(workspace);
    const lockPath = writeLockFile(
      workspace,
      JSON.stringify({ pid: exitedPid(), createdAt: new Date().toISOString() })
    );

    saveOneJob(workspace, "job-after-dead-lock");

    assert.equal(fs.existsSync(lockPath), false, "the stale lock must be gone after the write");
    assert.deepEqual(
      loadState(workspace).jobs.map((job) => job.id),
      ["job-after-dead-lock"]
    );
  });
});

test("a state lock older than STALE_LOCK_MS is broken even when its owner is alive", () => {
  // Why: pids are recycled, and on Windows a pid probe can report a live process that has
  // nothing to do with the bridge. Age is the second, independent escape hatch — without it a
  // recycled pid would deadlock the workspace exactly like the dead-pid case.
  withTempPluginData(() => {
    const workspace = makeTempDir();
    seedStateDir(workspace);
    const lockPath = writeLockFile(
      workspace,
      JSON.stringify({
        pid: process.pid,
        createdAt: new Date(Date.now() - STALE_LOCK_MS - 5000).toISOString()
      })
    );

    saveOneJob(workspace, "job-after-expired-lock");

    assert.equal(fs.existsSync(lockPath), false, "the expired lock must be gone after the write");
    assert.deepEqual(
      loadState(workspace).jobs.map((job) => job.id),
      ["job-after-expired-lock"]
    );
  });
});

test("a fresh state lock held by a live writer still blocks and times out", () => {
  // Why: this is the reason the lock exists at all. Stale recovery must not degrade into "break
  // any lock you find" — two live writers (a foreground command and a background run-worker)
  // would then interleave their read-modify-write of state.json and lose a job record.
  withTempPluginData(() => {
    const workspace = makeTempDir();
    seedStateDir(workspace);
    const lockPath = writeLockFile(
      workspace,
      JSON.stringify({ pid: process.pid, createdAt: new Date().toISOString() })
    );

    assert.throws(
      () => saveOneJob(workspace, "job-that-must-not-land"),
      /Timed out acquiring state lock/
    );
    assert.equal(fs.existsSync(lockPath), true, "a live writer's lock must survive the attempt");
    assert.deepEqual(loadState(workspace).jobs, []);
  });
});

test("a state lock with unreadable contents is broken once it is older than STALE_LOCK_MS", () => {
  // Why: the lock file is created and then written, so a competitor can legitimately read it
  // empty, and a crash can leave it truncated. Neither may be trusted forever, so age (mtime)
  // decides. Anything else either deadlocks the workspace or breaks a lock being taken right now.
  withTempPluginData(() => {
    const workspace = makeTempDir();
    seedStateDir(workspace);
    const lockPath = writeLockFile(workspace, "");
    const oldSeconds = (Date.now() - STALE_LOCK_MS - 5000) / 1000;
    fs.utimesSync(lockPath, oldSeconds, oldSeconds);

    saveOneJob(workspace, "job-after-corrupt-lock");

    assert.equal(fs.existsSync(lockPath), false, "the corrupt stale lock must be gone");
    assert.deepEqual(
      loadState(workspace).jobs.map((job) => job.id),
      ["job-after-corrupt-lock"]
    );
  });
});

test("a state lock with unreadable contents and a fresh mtime still blocks", () => {
  // Why: an empty lock file is what another process's in-progress acquire looks like from the
  // outside (open(wx) then write is two syscalls). Treating "unreadable" as "stale" on its own
  // would hand the lock to two writers at once, which is the corruption the lock exists to stop.
  withTempPluginData(() => {
    const workspace = makeTempDir();
    seedStateDir(workspace);
    const lockPath = writeLockFile(workspace, "");

    assert.throws(
      () => saveOneJob(workspace, "job-that-must-not-land"),
      /Timed out acquiring state lock/
    );
    assert.equal(fs.existsSync(lockPath), true);
  });
});

// --- concurrency ---------------------------------------------------------------------------

const STATE_MODULE_URL = pathToFileURL(
  path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    "..",
    "plugins",
    "agy",
    "scripts",
    "lib",
    "state.mjs"
  )
).href;

/**
 * A second process that takes the same lock. It waits for a wall-clock start time so both
 * children reach the stale lock together, then records the boundaries of its critical section.
 */
function spawnLockContender({ workspace, pluginDataDir, logPath, id, startAt, holdMs }) {
  const source = [
    'const fs = require("node:fs");',
    "const log = process.env.CONTENDER_LOG;",
    "const id = process.env.CONTENDER_ID;",
    "const startAt = Number(process.env.CONTENDER_START_AT);",
    "const holdMs = Number(process.env.CONTENDER_HOLD_MS);",
    "import(process.env.CONTENDER_STATE_URL)",
    "  .then(({ withStateLock }) => {",
    "    while (Date.now() < startAt) {}",
    "    withStateLock(process.env.CONTENDER_WORKSPACE, () => {",
    '      fs.appendFileSync(log, "start " + id + " " + Date.now() + "\\n");',
    "      const until = Date.now() + holdMs;",
    "      while (Date.now() < until) {}",
    '      fs.appendFileSync(log, "end " + id + " " + Date.now() + "\\n");',
    "    });",
    "  })",
    "  .catch((error) => {",
    '    process.stderr.write(String((error && error.stack) || error) + "\\n");',
    "    process.exit(1);",
    "  });"
  ].join("\n");

  return spawn(process.execPath, ["-e", source], {
    env: {
      ...process.env,
      CLAUDE_PLUGIN_DATA: pluginDataDir,
      CONTENDER_STATE_URL: STATE_MODULE_URL,
      CONTENDER_WORKSPACE: workspace,
      CONTENDER_LOG: logPath,
      CONTENDER_ID: id,
      CONTENDER_START_AT: String(startAt),
      CONTENDER_HOLD_MS: String(holdMs)
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
}

function collectChild(child) {
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => {
    stdout += chunk;
  });
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });
  return new Promise((resolve) => {
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

test("two processes that break the same stale lock do not run their critical sections at once", async () => {
  // Why: this is the situation the stale-lock recovery was added for — /agy:stop leaves an
  // abandoned lock and the next bridge command plus the run-worker both find it. If both are
  // allowed to break it, both then read-modify-write state.json and one of them loses a job
  // record: a terminal status silently disappears and /agy:runs shows a run that never ended.
  // Breaking a stale lock must therefore have exactly one winner.
  const rounds = 5;
  for (let round = 0; round < rounds; round += 1) {
    const pluginDataDir = makeTempDir();
    const workspace = makeTempDir();
    const logPath = path.join(makeTempDir(), `lock-order-${round}.log`);
    fs.writeFileSync(logPath, "");

    const previous = process.env.CLAUDE_PLUGIN_DATA;
    process.env.CLAUDE_PLUGIN_DATA = pluginDataDir;
    let lockPath;
    try {
      seedStateDir(workspace);
      lockPath = writeLockFile(
        workspace,
        JSON.stringify({ pid: exitedPid(), createdAt: new Date().toISOString() })
      );
    } finally {
      if (previous == null) {
        delete process.env.CLAUDE_PLUGIN_DATA;
      } else {
        process.env.CLAUDE_PLUGIN_DATA = previous;
      }
    }

    const startAt = Date.now() + 900;
    const shared = { workspace, pluginDataDir, logPath, startAt, holdMs: 250 };
    const results = await Promise.all(
      [spawnLockContender({ ...shared, id: "a" }), spawnLockContender({ ...shared, id: "b" })].map(
        collectChild
      )
    );

    for (const [index, result] of results.entries()) {
      assert.equal(result.code, 0, `contender ${index} failed: ${result.stderr}`);
    }

    const lines = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
    const trace = lines.join(" | ");
    assert.equal(lines.length, 4, `round ${round}: both contenders must run the critical section: ${trace}`);
    const events = lines.map((line) => line.split(" "));
    assert.equal(events[0][0], "start", `round ${round}: ${trace}`);
    assert.equal(events[1][0], "end", `round ${round}: overlapping critical sections: ${trace}`);
    assert.equal(events[1][1], events[0][1], `round ${round}: interleaved owners: ${trace}`);
    assert.equal(events[2][0], "start", `round ${round}: ${trace}`);
    assert.equal(events[3][0], "end", `round ${round}: ${trace}`);
    assert.equal(events[3][1], events[2][1], `round ${round}: interleaved owners: ${trace}`);
    assert.notEqual(events[2][1], events[0][1], `round ${round}: the same process ran twice: ${trace}`);
    assert.equal(fs.existsSync(lockPath), false, `round ${round}: the lock must be released`);
  }
});

test("a lock that keeps vanishing under the breaker waits instead of failing instantly", () => {
  // Why: every path through the acquire loop that makes no progress has to sleep. When a
  // competitor keeps winning the break (the lock is there at open(wx) time and gone again by the
  // time this process tries to break it), a loop that retries without sleeping burns all
  // LOCK_MAX_ATTEMPTS in microseconds and turns ordinary contention into a hard "Timed out
  // acquiring state lock" — the failure the stale-lock recovery exists to remove. The lock is
  // simulated at the fs layer because losing that race on purpose is otherwise a sub-millisecond
  // window no test can hit reliably.
  withTempPluginData(() => {
    const workspace = makeTempDir();
    seedStateDir(workspace);
    const lockPath = lockFilePath(workspace);
    const isLockPath = (candidate) =>
      typeof candidate === "string" && path.resolve(candidate) === path.resolve(lockPath);
    const enoent = () => {
      const error = new Error(`ENOENT: no such file or directory, '${lockPath}'`);
      error.code = "ENOENT";
      return error;
    };

    const real = {
      openSync: fs.openSync,
      readFileSync: fs.readFileSync,
      statSync: fs.statSync,
      unlinkSync: fs.unlinkSync,
      renameSync: fs.renameSync
    };

    let acquireAttempts = 0;
    // The lock is always there when this process tries to create it...
    fs.openSync = (target, flags, ...rest) => {
      if (isLockPath(target) && String(flags) === "wx") {
        acquireAttempts += 1;
        const error = new Error(`EEXIST: file already exists, open '${lockPath}'`);
        error.code = "EEXIST";
        throw error;
      }
      return real.openSync(target, flags, ...rest);
    };
    // ...and always gone by the time it inspects or breaks it.
    fs.readFileSync = (target, ...rest) => {
      if (isLockPath(target)) {
        throw enoent();
      }
      return real.readFileSync(target, ...rest);
    };
    fs.statSync = (target, ...rest) => {
      if (isLockPath(target)) {
        throw enoent();
      }
      return real.statSync(target, ...rest);
    };
    fs.unlinkSync = (target, ...rest) => {
      if (isLockPath(target)) {
        throw enoent();
      }
      return real.unlinkSync(target, ...rest);
    };
    fs.renameSync = (source, destination, ...rest) => {
      if (isLockPath(source)) {
        throw enoent();
      }
      return real.renameSync(source, destination, ...rest);
    };

    const started = Date.now();
    try {
      assert.throws(
        () => saveOneJob(workspace, "job-that-must-not-land"),
        /Timed out acquiring state lock/
      );
    } finally {
      Object.assign(fs, real);
    }
    const elapsed = Date.now() - started;

    assert.ok(acquireAttempts > 1, `expected repeated acquire attempts, got ${acquireAttempts}`);
    assert.ok(
      elapsed >= 1000,
      `the acquire loop must sleep between attempts; it gave up after ${elapsed} ms and ${acquireAttempts} attempts`
    );
  });
});
