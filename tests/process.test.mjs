import test from "node:test";
import assert from "node:assert/strict";

import { runCommand, terminateProcessTree } from "../plugins/agy/scripts/lib/process.mjs";

test("terminateProcessTree uses taskkill on Windows", () => {
  let captured = null;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      captured = { command, args };
      return {
        command,
        args,
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    },
    killImpl() {
      throw new Error("kill fallback should not run");
    }
  });

  assert.deepEqual(captured, {
    command: "taskkill",
    args: ["/PID", "1234", "/T", "/F"]
  });
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree treats missing Windows processes as already stopped", () => {
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl(command, args) {
      return {
        command,
        args,
        status: 128,
        signal: null,
        stdout: 'ERROR: The process "1234" not found.',
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.method, "taskkill");
  assert.equal(outcome.result.status, 128);
  assert.match(outcome.result.stdout, /not found/i);
});

// taskkill /T /F exits 255 with "The process with PID <child> (child process of PID <root>)
// could not be terminated. Reason: The operation attempted is not supported." while the root
// process, the agy child and everything that matters are already gone (VERIFIED, Phase 4
// definition-of-done run). The exit code alone therefore cannot decide the outcome; only the
// liveness of the root pid can.
const TASKKILL_UNSUPPORTED_OUTPUT =
  "ERROR: The process with PID 5678 (child process of PID 1234) could not be terminated.\n" +
  "Reason: The operation attempted is not supported.";

function taskkillExit255(command, args) {
  return {
    command,
    args,
    status: 255,
    signal: null,
    stdout: TASKKILL_UNSUPPORTED_OUTPUT,
    stderr: "",
    error: null
  };
}

test("terminateProcessTree reports delivered when taskkill exits 255 but the root pid is gone", () => {
  // Why: throwing here escapes handleCancel into main().catch, so `/agy:stop` exits 1 with no
  // stdout and no cancel report even though the run was stopped. The user is told the stop
  // failed and is left believing an agy run is still editing the repository.
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    runCommandImpl: taskkillExit255,
    // Both liveness hooks agree the root pid is gone, so the outcome cannot depend on which one
    // the implementation happens to consult.
    isAliveImpl: () => false,
    killImpl() {
      const error = new Error("no such process");
      error.code = "ESRCH";
      throw error;
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, true);
});

test("terminateProcessTree gives a dying Windows root pid the grace period before declaring failure", () => {
  // Why: `taskkill /T /F` returns before Windows has finished tearing the tree down, so the
  // first liveness probe can still see the root pid. Deciding on that single probe is a race the
  // user loses on a slow or AV-scanned machine: /agy:stop throws out of handleCancel and exits 1
  // with no cancel report, while the run it did stop is left marked running. The POSIX branch
  // already polls for graceMs; the win32 branch has to do the same, through the same injectable
  // hook so both are testable.
  let probes = 0;
  const outcome = terminateProcessTree(1234, {
    platform: "win32",
    graceMs: 200,
    runCommandImpl: taskkillExit255,
    isAliveImpl() {
      probes += 1;
      return probes === 1;
    },
    killImpl(pid, signal) {
      if (signal === 0) {
        probes += 1;
        if (probes === 1) {
          return true;
        }
        const error = new Error("no such process");
        error.code = "ESRCH";
        throw error;
      }
      return true;
    }
  });

  assert.ok(probes >= 2, `the root pid must be probed again after the first look, got ${probes}`);
  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, true);
  assert.equal(outcome.method, "taskkill");
});

test("terminateProcessTree still fails when taskkill exits 255 and the root pid survives", () => {
  // Why: the pair with the test above is what makes the exit-255 tolerance safe. If a non-zero
  // taskkill were reported as delivered unconditionally, a run that is genuinely still alive
  // would be marked cancelled while agy keeps writing.
  assert.throws(
    () =>
      terminateProcessTree(1234, {
        platform: "win32",
        runCommandImpl: taskkillExit255,
        isAliveImpl: () => true,
        killImpl: () => true
      }),
    /could not be terminated|taskkill/i
  );
});

test("terminateProcessTree uses process-group SIGTERM then escalates to SIGKILL on posix", () => {
  const signals = [];
  let alive = true;
  const outcome = terminateProcessTree(4321, {
    platform: "darwin",
    graceMs: 40,
    isAliveImpl: () => alive,
    killImpl(pid, signal) {
      signals.push({ pid, signal });
      if (signal === 0) {
        if (!alive) {
          const error = new Error("no such process");
          error.code = "ESRCH";
          throw error;
        }
        return true;
      }
      if (signal === "SIGKILL") {
        alive = false;
      }
    }
  });

  assert.ok(signals.some((entry) => entry.pid === -4321 && entry.signal === "SIGTERM"));
  assert.ok(signals.some((entry) => entry.signal === "SIGKILL"));
  assert.equal(outcome.delivered, true);
  assert.match(outcome.method, /sigkill|process-group/);
});

test("terminateProcessTree reports delivered false when process is already gone", () => {
  const outcome = terminateProcessTree(999001, {
    platform: "darwin",
    killImpl() {
      const error = new Error("no such process");
      error.code = "ESRCH";
      throw error;
    }
  });

  assert.equal(outcome.attempted, true);
  assert.equal(outcome.delivered, false);
});

test("runCommand maps signalled exits to non-zero status", () => {
  const result = runCommand("unused", [], {
    spawnSyncImpl() {
      return {
        status: null,
        signal: "SIGTERM",
        stdout: "",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(result.status, 1);
  assert.equal(result.signal, "SIGTERM");
});

test("runCommand preserves explicit zero status without a signal", () => {
  const result = runCommand("unused", [], {
    spawnSyncImpl() {
      return {
        status: 0,
        signal: null,
        stdout: "ok\n",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(result.status, 0);
  assert.equal(result.signal, null);
});

test("runCommand honors an explicit shell override", () => {
  let captured = null;

  runCommand("git", ["status"], {
    shell: false,
    spawnSyncImpl(command, args, options) {
      captured = { command, args, options };
      return {
        status: 0,
        signal: null,
        stdout: "",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(captured.command, "git");
  assert.deepEqual(captured.args, ["status"]);
  assert.equal(captured.options.shell, false);
});

test("runCommand keeps metacharacter args discrete when shell is disabled", () => {
  let captured = null;
  const maliciousRef = "main&probe.cmd";

  runCommand("git", ["merge-base", "HEAD", maliciousRef], {
    shell: false,
    spawnSyncImpl(command, args, options) {
      captured = { command, args, options };
      return {
        status: 0,
        signal: null,
        stdout: "abc123\n",
        stderr: "",
        error: null
      };
    }
  });

  assert.equal(captured.command, "git");
  assert.deepEqual(captured.args, ["merge-base", "HEAD", maliciousRef]);
  assert.equal(captured.options.shell, false);
  assert.equal(captured.args[2], maliciousRef);
  assert.ok(!captured.args.some((arg) => arg === "probe.cmd"));
});
