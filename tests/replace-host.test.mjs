import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { makeTempDir } from "./helpers.mjs";
import { launchConversation } from "../plugins/agy/scripts/lib/launcher.mjs";
import { codexThreadOriginator, resolveReplaceTarget, startReplaceHelper } from "../plugins/agy/scripts/lib/replace-host.mjs";

const REPLACE_PS1 = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "plugins", "agy", "scripts", "replace-host.ps1");

// `--open current` from inside an agent (non-TTY) closes that agent's session and types
// `agy --conversation <id>` into the PowerShell that launched it, so the same terminal continues
// in agy. Killing the wrong process loses someone's work, so every target must be certain.

const THREAD = "01a25497-71cb-7122-a52f-0c1880197c8e";
const ID = "977b4d6b-92dc-48f6-90e8-4d8381f858f0";

function codexHome({ originator = "codex-tui", daemonPid = 39752 } = {}) {
  const home = makeTempDir();
  const day = path.join(home, "sessions", "2026", "12", "08");
  fs.mkdirSync(day, { recursive: true });
  fs.writeFileSync(
    path.join(day, `rollout-2026-12-08T15-40-00-${THREAD}.jsonl`),
    JSON.stringify({ type: "session_meta", payload: { id: THREAD, originator } }) + "\n"
  );
  fs.mkdirSync(path.join(home, "app-server-daemon"), { recursive: true });
  fs.writeFileSync(path.join(home, "app-server-daemon", "daemon.pid"), JSON.stringify({ pid: daemonPid }));
  return home;
}

// A machine with the resident app-server, the desktop app, and one npm Codex TUI in PowerShell.
const SHELL = { pid: 900, ppid: 10, name: "pwsh.exe", cmd: "pwsh.exe -NoLogo" };
const TUI_NODE = { pid: 901, ppid: 900, name: "node.exe", cmd: '"C:\\Program Files\\nodejs\\node.exe" C:\\npm\\node_modules\\@openai\\codex\\bin\\codex.js' };
const TUI_EXE = { pid: 902, ppid: 901, name: "codex.exe", cmd: "C:\\npm\\node_modules\\@openai\\codex\\node_modules\\@openai\\codex-win32-x64\\vendor\\codex.exe" };
const DAEMON = { pid: 39752, ppid: 34300, name: "codex.exe", cmd: "" }; // command line unreadable
const DESKTOP = { pid: 24892, ppid: 1, name: "codex.exe", cmd: '"C:\\Program Files\\WindowsApps\\OpenAI.Codex_26.1\\app\\resources\\codex.exe" -c x' };
const BRIDGE_UNDER_DAEMON = [
  { pid: 5101, ppid: 5100, name: "pwsh.exe", cmd: "pwsh.exe -Command node agy-bridge.mjs import --open current" },
  DAEMON
];
const codexEnv = (home) => ({ CODEX_HOME: home, CODEX_THREAD_ID: THREAD, CODEX_CI: "1" });

test("Codex: the single CLI TUI and its PowerShell are the target, never the app-server daemon", () => {
  const home = codexHome();
  const target = resolveReplaceTarget({
    platform: "win32",
    env: codexEnv(home),
    ancestors: BRIDGE_UNDER_DAEMON,
    processes: [SHELL, TUI_NODE, TUI_EXE, DAEMON, DESKTOP]
  });
  assert.equal(target.ok, true, target.reason);
  assert.equal(target.kind, "codex");
  assert.equal(target.agentPid, 901, "the npm node wrapper is what the shell waits on");
  assert.equal(target.shellPid, 900);
});

test("Codex: two CLI TUIs open means the owner is unknown, so nothing is closed", () => {
  const home = codexHome();
  const otherShell = { pid: 800, ppid: 10, name: "pwsh.exe", cmd: "pwsh.exe" };
  const otherNode = { ...TUI_NODE, pid: 801, ppid: 800 };
  const otherExe = { ...TUI_EXE, pid: 802, ppid: 801 };
  const target = resolveReplaceTarget({
    platform: "win32",
    env: codexEnv(home),
    ancestors: BRIDGE_UNDER_DAEMON,
    processes: [SHELL, TUI_NODE, TUI_EXE, otherShell, otherNode, otherExe, DAEMON]
  });
  assert.equal(target.ok, false);
  assert.match(target.reason, /2 Codex CLI sessions/);
});

test("Codex: a conversation that did not come from the CLI TUI (e.g. the desktop app) is refused", () => {
  const home = codexHome({ originator: "codex_desktop" });
  const target = resolveReplaceTarget({
    platform: "win32",
    env: codexEnv(home),
    ancestors: BRIDGE_UNDER_DAEMON,
    processes: [SHELL, TUI_NODE, TUI_EXE, DAEMON, DESKTOP]
  });
  assert.equal(target.ok, false);
  assert.match(target.reason, /not started from the Codex CLI/);
});

test("Codex: a TUI not launched from PowerShell is refused (nowhere safe to type)", () => {
  const home = codexHome();
  const cmdShell = { ...SHELL, name: "cmd.exe", cmd: "cmd.exe" };
  const target = resolveReplaceTarget({
    platform: "win32",
    env: codexEnv(home),
    ancestors: BRIDGE_UNDER_DAEMON,
    processes: [cmdShell, TUI_NODE, TUI_EXE, DAEMON]
  });
  assert.equal(target.ok, false);
  assert.match(target.reason, /PowerShell/);
});

test("Claude Code: the claude.exe ancestor and its PowerShell are the target", () => {
  const target = resolveReplaceTarget({
    platform: "win32",
    env: {},
    ancestors: [
      { pid: 46844, ppid: 42044, name: "cmd.exe", cmd: "cmd.exe /c node agy-bridge.mjs import --open current" },
      { pid: 42044, ppid: 8832, name: "claude.exe", cmd: '"C:\\Users\\demo\\.local\\bin\\claude.exe" -c' },
      { pid: 8832, ppid: 10452, name: "pwsh.exe", cmd: "pwsh.exe" },
      { pid: 10452, ppid: 6956, name: "WindowsTerminal.exe", cmd: "WindowsTerminal.exe" }
    ],
    processes: []
  });
  assert.equal(target.ok, true, target.reason);
  assert.equal(target.kind, "claude");
  assert.equal(target.agentPid, 42044);
  assert.equal(target.shellPid, 8832);
});

test("Claude Code: the --bg-pty-host daemon is never the target", () => {
  const target = resolveReplaceTarget({
    platform: "win32",
    env: {},
    ancestors: [
      { pid: 50001, ppid: 488, name: "bash.exe", cmd: "bash -c 'node agy-bridge.mjs import --open current'" },
      { pid: 488, ppid: 11484, name: "claude.exe", cmd: "claude.exe --bg-pty-host \\\\.\\pipe\\cc-daemon" }
    ],
    processes: []
  });
  assert.equal(target.ok, false);
});

test("outside Windows the host is never closed", () => {
  const target = resolveReplaceTarget({ platform: "linux", env: {}, ancestors: [], processes: [] });
  assert.equal(target.ok, false);
  assert.match(target.reason, /Windows/);
});

test("--open current in a non-TTY Codex call schedules the switch instead of only copying to the clipboard", () => {
  const home = codexHome();
  const started = [];
  const result = launchConversation({
    mode: "current",
    cwd: process.cwd(),
    conversationId: ID,
    binary: "agy",
    platform: "win32",
    isTTY: false,
    env: { PATH: "", ...codexEnv(home) },
    ancestors: BRIDGE_UNDER_DAEMON,
    processes: [SHELL, TUI_NODE, TUI_EXE, DAEMON, DESKTOP],
    startReplaceHelper: (plan) => (started.push(plan), 4242)
  });
  assert.equal(result.launched, true);
  assert.equal(result.status, "switching-terminal");
  assert.equal(started.length, 1);
  assert.equal(started[0].agentPid, 901);
  assert.equal(started[0].shellPid, 900);
  assert.equal(started[0].conversationId, ID);
  assert.match(result.message, /this terminal switches to `agy --conversation 977b4d6b/);
});

test("--open current keeps the clipboard fallback, with the reason, when the target is not certain", () => {
  const home = codexHome();
  const otherNode = { ...TUI_NODE, pid: 801, ppid: 800 };
  const otherShell = { pid: 800, ppid: 10, name: "pwsh.exe", cmd: "pwsh.exe" };
  let started = 0;
  const result = launchConversation({
    mode: "current",
    cwd: process.cwd(),
    conversationId: ID,
    binary: "agy",
    platform: "win32",
    isTTY: false,
    dryRun: true,
    env: { PATH: "", ...codexEnv(home) },
    ancestors: BRIDGE_UNDER_DAEMON,
    processes: [SHELL, TUI_NODE, TUI_EXE, otherShell, otherNode, { ...TUI_EXE, pid: 802, ppid: 801 }, DAEMON],
    startReplaceHelper: () => (started++, 1)
  });
  assert.equal(started, 0, "must not close anything when the owner is ambiguous");
  assert.equal(result.launched, false);
  assert.match(result.message, /2 Codex CLI sessions/);
});

test("startReplaceHelper rejects invalid PIDs, unsafe conversation IDs, and missing helper paths before spawning", () => {
  assert.equal(startReplaceHelper({ agentPid: -1, shellPid: 900, conversationId: ID }, { helperPath: REPLACE_PS1 }), null);
  assert.equal(startReplaceHelper({ agentPid: 901, shellPid: 0, conversationId: ID }, { helperPath: REPLACE_PS1 }), null);
  assert.equal(
    startReplaceHelper({ agentPid: 901, shellPid: 900, conversationId: "abc; whoami" }, { helperPath: REPLACE_PS1 }),
    null
  );
  assert.equal(startReplaceHelper({ agentPid: 901, shellPid: 900, conversationId: ID }, { helperPath: "" }), null);
});

test("codexThreadOriginator reads the first line cleanly without loading multi-megabyte rollouts", () => {
  const home = codexHome({ originator: "codex-tui" });
  const rollout = path.join(home, "sessions", "2026", "12", "08", `rollout-2026-12-08T15-40-00-${THREAD}.jsonl`);
  // Append >200 KB of trailing payload well past the 64 KB header window.
  fs.appendFileSync(rollout, `${JSON.stringify({ type: "response_item", payload: "x".repeat(250000) })}\n`);
  assert.equal(codexThreadOriginator(home, THREAD), "codex-tui");
});

test("replace-host.ps1 accepts an empty -AgentCreated parameter without failing PowerShell parameter binding", {
  skip: process.platform !== "win32"
}, () => {
  // Pass an intentionally invalid conversation id with -AgentCreated "" so the script binds
  // parameters and then exits immediately inside the try block before sleeping or touching PIDs.
  const res = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-ExecutionPolicy",
      "Bypass",
      "-File",
      REPLACE_PS1,
      "-AgentPid",
      "999999",
      "-AgentCreated",
      "",
      "-ShellPid",
      "999998",
      "-ConversationId",
      "bad id"
    ],
    { encoding: "utf8", shell: false, windowsHide: true, timeout: 15000 }
  );
  assert.equal(res.status, 1);
  assert.doesNotMatch(`${res.stdout}\n${res.stderr}`, /Cannot bind argument to parameter 'AgentCreated'/i);
});
