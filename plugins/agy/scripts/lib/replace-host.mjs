import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

// `--open current` from inside an agent (non-TTY): close that agent's session and type
// `agy --conversation <id>` into the PowerShell that launched it, so the same terminal continues
// in agy. The console mechanics follow CLYEH/session-agent-toolkit's restart-session (MIT).
//
// Killing the wrong process loses someone's work, so a target is returned only when it is certain:
// - Claude Code: the nearest `claude.exe` ancestor (never a `--bg-pty-host` daemon).
// - Codex 0.174+: tool calls run under the resident app-server, so the TUI is not an ancestor and no
//   log or environment variable links a thread to its TUI process. The target is accepted only when
//   the thread was started by the CLI TUI and exactly one CLI TUI is running.
// In both cases the agent must have been launched from PowerShell (the only shell typed into).

const SHELLS = new Set(["pwsh.exe", "powershell.exe"]);
const SAFE_THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,79}$/;
const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._-]+$/;
const ORIGINATOR_HEADER_BYTES = 64 * 1024;
const base = (name) => path.basename(String(name ?? "")).toLowerCase();

function readFirstLine(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(ORIGINATOR_HEADER_BYTES);
    const bytesRead = fs.readSync(fd, buf, 0, buf.length, 0);
    return buf.subarray(0, bytesRead).toString("utf8").split(/\r?\n/, 1)[0];
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function refuse(reason) {
  return { ok: false, reason };
}

function viaShell(kind, agent, processesById) {
  const shell = processesById.get(Number(agent.ppid));
  if (!shell || !SHELLS.has(base(shell.name))) {
    return refuse(`the ${kind} session was not launched from PowerShell, so there is no shell to switch to agy`);
  }
  const created = processesById.get(Number(agent.pid))?.created ?? agent.created ?? null;
  return { ok: true, kind, agentPid: Number(agent.pid), agentCreated: created, shellPid: Number(shell.pid), shellName: base(shell.name) };
}

// The originator Codex recorded for a thread (`codex-tui` for the CLI), or null when unknown.
export function codexThreadOriginator(codexHome, threadId) {
  const root = path.join(codexHome, "sessions");
  const suffix = `-${threadId}.jsonl`;
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) stack.push(full);
      else if (entry.name.endsWith(suffix)) {
        try {
          const first = readFirstLine(full);
          return JSON.parse(first)?.payload?.originator ?? null;
        } catch {
          return null;
        }
      }
    }
  }
  return null;
}

function codexDaemonPid(codexHome) {
  try {
    return Number(JSON.parse(fs.readFileSync(path.join(codexHome, "app-server-daemon", "daemon.pid"), "utf8")).pid) || null;
  } catch {
    return null;
  }
}

// Interactive Codex CLI sessions: an npm `node …@openai/codex…/codex.js` wrapper (what the shell
// waits on), or a standalone `codex.exe` launched directly by a shell. Never the resident
// app-server daemon or the desktop app.
function codexCliSessions(processes, daemonPid) {
  const byId = new Map(processes.map((p) => [Number(p.pid), p]));
  const sessions = [];
  for (const p of processes) {
    const name = base(p.name);
    const cmd = String(p.cmd ?? "");
    if (Number(p.pid) === daemonPid || /app-server/i.test(cmd) || /WindowsApps/i.test(cmd)) continue;
    if (name === "node.exe" && /[\\/]@openai[\\/]codex[\\/]bin[\\/]codex\.js/i.test(cmd)) sessions.push(p);
    else if (name === "codex.exe" && SHELLS.has(base(byId.get(Number(p.ppid))?.name))) sessions.push(p);
  }
  return sessions;
}

export function resolveReplaceTarget({ env = process.env, platform = process.platform, ancestors = [], processes = [] } = {}) {
  if (platform !== "win32") {
    return refuse("switching the current terminal to agy is only supported on Windows (PowerShell)");
  }
  // The full table wins over the ancestor chain: it also carries creation times.
  const byId = new Map([...ancestors, ...processes].map((p) => [Number(p.pid), p]));

  const thread = String(env.CODEX_THREAD_ID ?? "").trim();
  if (SAFE_THREAD_ID.test(thread)) {
    const codexHome = String(env.CODEX_HOME ?? "").trim() || path.join(os.homedir(), ".codex");
    const originator = codexThreadOriginator(codexHome, thread);
    if (originator !== "codex-tui") {
      return refuse(`this Codex conversation was not started from the Codex CLI (originator: ${originator ?? "unknown"})`);
    }
    const sessions = codexCliSessions(processes, codexDaemonPid(codexHome));
    if (sessions.length !== 1) {
      return refuse(
        sessions.length === 0
          ? "no Codex CLI session process was found"
          : `${sessions.length} Codex CLI sessions are open, so which one owns this conversation cannot be known; close the others or use --open new-window`
      );
    }
    return viaShell("codex", sessions[0], byId);
  }

  for (const entry of ancestors) {
    const name = base(entry.name);
    if (name !== "claude.exe") continue;
    if (/--bg-pty-host/i.test(String(entry.cmd ?? "")) || !String(entry.cmd ?? "").trim()) continue;
    return viaShell("claude", entry, byId);
  }
  return refuse("no interactive agent session (Claude Code or the Codex CLI) was found above this process");
}

// Starts replace-host.ps1 through WMI, so it is not a descendant of the agent and survives the
// agent's tree kill. The command line goes through an environment variable: no quoting games.
export function startReplaceHelper(plan, { env = process.env, helperPath } = {}) {
  const agentPid = Number(plan?.agentPid);
  const shellPid = Number(plan?.shellPid);
  const conversationId = String(plan?.conversationId ?? "").trim();
  if (
    !Number.isSafeInteger(agentPid) ||
    agentPid <= 0 ||
    !Number.isSafeInteger(shellPid) ||
    shellPid <= 0 ||
    !SAFE_CONVERSATION_ID.test(conversationId) ||
    typeof helperPath !== "string" ||
    !helperPath.trim()
  ) {
    return null;
  }
  const ps = path.join(env.SystemRoot || env.SYSTEMROOT || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const created = /^[0-9]*$/.test(String(plan.agentCreated ?? "")) ? String(plan.agentCreated ?? "") : "";
  const commandLine =
    `"${ps}" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${helperPath}" ` +
    `-AgentPid ${agentPid} -AgentCreated "${created}" -ShellPid ${shellPid} -ConversationId ${conversationId}`;
  const script =
    "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }; " +
    "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:AGY_SWITCH_COMMAND; ProcessStartupInformation = $si }; " +
    "if ($r.ReturnValue -ne 0) { exit 1 }; $r.ProcessId";
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    env: { ...env, AGY_SWITCH_COMMAND: commandLine },
    shell: false,
    windowsHide: true,
    timeout: 20000
  });
  const pid = Number(String(res.stdout ?? "").trim());
  return res.status === 0 && pid > 0 ? pid : null;
}

// Every process with its parent, name, command line and creation time (FILETIME ticks).
export function readProcessTable({ env = process.env } = {}) {
  const ps =
    "Get-CimInstance Win32_Process | ForEach-Object { [PSCustomObject]@{ pid = [int]$_.ProcessId; ppid = [int]$_.ParentProcessId; " +
    "name = [string]$_.Name; cmd = [string]$_.CommandLine; created = $(if ($_.CreationDate) { [string]$_.CreationDate.ToFileTimeUtc() } else { '' }) } } | ConvertTo-Json -Compress";
  const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", ps], {
    encoding: "utf8",
    env,
    shell: false,
    windowsHide: true,
    timeout: 20000,
    maxBuffer: 64 * 1024 * 1024
  });
  if (res.status !== 0 || !res.stdout) return [];
  try {
    const parsed = JSON.parse(res.stdout.trim());
    return Array.isArray(parsed) ? parsed : [parsed];
  } catch {
    return [];
  }
}
