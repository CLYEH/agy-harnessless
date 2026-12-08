import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import { makeTempDir } from "./helpers.mjs";
import { interactiveTerminalEnv, launchConversation, spawnAfterExitWatcher } from "../plugins/agy/scripts/lib/launcher.mjs";

// Codex 0.174+ runs tool commands from a resident app-server (`codex.exe app-server`), so the
// interactive TUI the user will quit is NOT an ancestor of the bridge. Observed on Windows:
//   - sandboxed tool call: the ancestor walk is denied (spawn powershell EPERM) -> empty chain
//   - escalated tool call: the walk reaches the daemon, whose command line is unreadable
// The TUI's thread lock (~/.codex/thread-writer-locks/<CODEX_THREAD_ID>.lock) exists while the TUI
// has the conversation open (verified across 7 idle minutes) and is removed ~60s after it exits.

const ID = "6aae8812-d838-4f7a-be82-3d12d7df7de2";
const THREAD = "01a2544e-f7ae-7a21-89e2-8975f2344455";
const DAEMON_ANCESTORS = [
  { pid: 5101, ppid: 5100, name: "pwsh.exe", cmd: "pwsh.exe -NoProfile -Command node agy-bridge.mjs import --open after-exit" },
  // escalated call: name readable, command line not (would be ...\app-server-daemon\...\codex.exe app-server)
  { pid: 39752, ppid: 1200, name: "codex.exe", cmd: "" }
];

function codexHome({ withLock }) {
  const home = makeTempDir();
  const locks = path.join(home, "thread-writer-locks");
  fs.mkdirSync(locks, { recursive: true });
  if (withLock) fs.writeFileSync(path.join(locks, `${THREAD}.lock`), "");
  return { home, lockFile: path.join(locks, `${THREAD}.lock`) };
}

function afterExit({ env, ancestors }) {
  return launchConversation({
    mode: "after-exit",
    cwd: process.cwd(),
    conversationId: ID,
    binary: "agy",
    platform: "win32",
    env: { PATH: "", ...env },
    ancestors,
    dryRun: true
  });
}

test("after-exit under Codex app-server waits for the TUI's thread lock, not the app-server daemon", () => {
  const { home, lockFile } = codexHome({ withLock: true });
  const result = afterExit({ env: { CODEX_HOME: home, CODEX_THREAD_ID: THREAD }, ancestors: DAEMON_ANCESTORS });
  assert.equal(result.launched, true);
  assert.equal(result.waitSource, "codex-thread-lock");
  assert.equal(result.waitFile, lockFile);
  assert.notEqual(result.waitPid, 39752, "must never wait on the resident app-server daemon");
  assert.match(result.message, /when this Codex session ends/);
});

test("after-exit inside a sandboxed Codex call (ancestor walk denied) still waits for the thread lock", () => {
  const { home, lockFile } = codexHome({ withLock: true });
  const result = afterExit({ env: { CODEX_HOME: home, CODEX_THREAD_ID: THREAD }, ancestors: [] });
  assert.equal(result.waitSource, "codex-thread-lock", "the old ppid fallback opened agy immediately");
  assert.equal(result.waitFile, lockFile);
});

test("after-exit under Codex fails loudly when neither the thread lock nor a trustworthy host is found", () => {
  const { home } = codexHome({ withLock: false });
  const result = afterExit({ env: { CODEX_HOME: home, CODEX_THREAD_ID: THREAD }, ancestors: DAEMON_ANCESTORS });
  assert.equal(result.launched, false);
  assert.equal(result.status, "unsupported");
  assert.match(result.message, /--open new-window/);
  assert.match(result.message, /agy --conversation 6aae8812/);
});

test("after-exit under npm Codex without a thread lock still trusts an ancestor-agent-node host", () => {
  const { home } = codexHome({ withLock: false });
  const result = afterExit({
    env: { CODEX_HOME: home, CODEX_THREAD_ID: THREAD },
    ancestors: [
      { pid: 5101, ppid: 5100, name: "pwsh.exe", cmd: "pwsh.exe -Command node agy-bridge.mjs import --open after-exit" },
      { pid: 5100, ppid: 900, name: "node.exe", cmd: '"C:\\Program Files\\nodejs\\node.exe" C:\\npm\\@openai\\codex\\bin\\codex.js' }
    ]
  });
  assert.equal(result.launched, true);
  assert.equal(result.waitPid, 5100);
  assert.equal(result.waitSource, "ancestor-agent-node");
});

test("after-exit outside Codex keeps waiting on the interactive host PID (Claude Code path unchanged)", () => {
  const result = afterExit({
    env: {},
    ancestors: [
      { pid: 46844, ppid: 42044, name: "cmd.exe", cmd: "cmd.exe /c node agy-bridge.mjs import --open after-exit" },
      { pid: 42044, ppid: 8832, name: "claude.exe", cmd: '"C:\\Users\\demo\\.local\\bin\\claude.exe" -c' }
    ]
  });
  assert.equal(result.waitPid, 42044);
  assert.equal(result.waitSource, "ancestor-agent");
  assert.equal(result.waitFile, undefined);
});

test("the after-exit watcher launches only once the watched file is gone", async () => {
  const dir = makeTempDir();
  const lock = path.join(dir, "thread.lock");
  const marker = path.join(dir, "launched.txt");
  fs.writeFileSync(lock, "");
  const watcherPid = spawnAfterExitWatcher({
    waitFile: lock,
    spec: { command: process.execPath, args: ["-e", `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`] },
    cwd: dir,
    env: process.env
  });
  assert.ok(watcherPid, "watcher should start");
  try {
    const until = async (cond, ms) => {
      const end = Date.now() + ms;
      while (Date.now() < end) {
        if (cond()) return true;
        await new Promise((r) => setTimeout(r, 100));
      }
      return cond();
    };
    // While the session holds its lock, nothing may launch.
    assert.equal(await until(() => fs.existsSync(marker), 2500), false, "launched while the session was still open");
    fs.rmSync(lock);
    assert.equal(await until(() => fs.existsSync(marker), 10000), true, "did not launch after the lock was removed");
  } finally {
    try {
      process.kill(watcherPid);
    } catch {}
  }
});

// Codex runs tool commands with colour disabled; an interactive agy window must not inherit that.
// Observed inside an escalated Codex 0.174 call: NO_COLOR=1, TERM=dumb, COLORTERM="", CODEX_CI=1.
test("interactive agy launched from Codex does not inherit Codex's colour-off environment", () => {
  const fromCodex = interactiveTerminalEnv({ PATH: "x", NO_COLOR: "1", TERM: "dumb", COLORTERM: "", CODEX_CI: "1", CODEX_THREAD_ID: THREAD });
  assert.equal(fromCodex.NO_COLOR, undefined);
  assert.equal(fromCodex.TERM, undefined);
  assert.equal(fromCodex.COLORTERM, undefined);
  assert.equal(fromCodex.CODEX_CI, undefined);
  assert.equal(fromCodex.PATH, "x");

  // A user's own NO_COLOR outside Codex is a preference, not an artefact: keep it.
  const userShell = interactiveTerminalEnv({ PATH: "x", NO_COLOR: "1", TERM: "xterm-256color" });
  assert.equal(userShell.NO_COLOR, "1");
  assert.equal(userShell.TERM, "xterm-256color");
});

test("the after-exit watcher launches agy without Codex's colour-off variables", async () => {
  const dir = makeTempDir();
  const lock = path.join(dir, "thread.lock");
  const marker = path.join(dir, "env.json");
  fs.writeFileSync(lock, "");
  const probe = `const e=process.env;require("fs").writeFileSync(${JSON.stringify(marker)},JSON.stringify({NO_COLOR:e.NO_COLOR??null,TERM:e.TERM??null,CODEX_CI:e.CODEX_CI??null}))`;
  const watcherPid = spawnAfterExitWatcher({
    waitFile: lock,
    spec: { command: process.execPath, args: ["-e", probe] },
    cwd: dir,
    env: { ...process.env, NO_COLOR: "1", TERM: "dumb", COLORTERM: "", CODEX_CI: "1" }
  });
  try {
    fs.rmSync(lock);
    const end = Date.now() + 10000;
    while (!fs.existsSync(marker) && Date.now() < end) await new Promise((r) => setTimeout(r, 100));
    assert.ok(fs.existsSync(marker), "watcher did not launch");
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(JSON.parse(fs.readFileSync(marker, "utf8")), { NO_COLOR: null, TERM: null, CODEX_CI: null });
  } finally {
    try {
      process.kill(watcherPid);
    } catch {}
  }
});
