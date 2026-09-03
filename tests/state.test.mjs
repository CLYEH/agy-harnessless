import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";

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
