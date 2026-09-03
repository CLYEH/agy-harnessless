import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import {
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
