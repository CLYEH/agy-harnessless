import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { findBinaryOnPath, resolveAgyBinary } from "./agy.mjs";
import { readProcessTable, resolveReplaceTarget, startReplaceHelper as startReplaceHelperViaWmi } from "./replace-host.mjs";

const REPLACE_HELPER = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "replace-host.ps1");

const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._-]+$/;

export const SUPPORTED_OPEN_MODES = Object.freeze([
  "none",
  "new-window",
  "current",
  "after-exit"
]);

export function normalizeOpenMode(value) {
  if (value === undefined || value === null || value === false || value === "") {
    return "none";
  }
  if (value === true) {
    return "new-window";
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "none" || normalized === "false" || normalized === "off") {
    return "none";
  }
  if (normalized === "new-window" || normalized === "new" || normalized === "window" || normalized === "terminal") {
    return "new-window";
  }
  if (normalized === "current" || normalized === "here" || normalized === "same-terminal" || normalized === "inline") {
    return "current";
  }
  if (normalized === "after-exit" || normalized === "on-exit" || normalized === "wait-exit" || normalized === "handoff") {
    return "after-exit";
  }
  throw new Error(
    `Unsupported --open mode "${value}". Expected one of: ${SUPPORTED_OPEN_MODES.join(", ")}.`
  );
}

function assertSafeConversationId(conversationId) {
  const id = String(conversationId ?? "").trim();
  if (!id || !SAFE_CONVERSATION_ID.test(id)) {
    throw new Error(`Invalid conversation ID for auto-open: ${JSON.stringify(conversationId)}`);
  }
  return id;
}

function posixShellQuote(value) {
  return `'${String(value).replace(/'/g, "'\\''")}'`;
}

function escapeAppleScriptString(value) {
  return String(value).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function copyToClipboard(text, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const payload = String(text ?? "");
  if (!payload) {
    return false;
  }
  try {
    if (platform === "win32") {
      // Use Set-Clipboard with UTF-8 stdin so CJK/Unicode text is placed on the
      // Windows clipboard as CF_UNICODETEXT instead of garbled OEM codepage text
      // (which clip.exe produces on non-UTF-8 locales).
      const psRes = spawnSync(
        "powershell.exe",
        [
          "-NoProfile",
          "-NonInteractive",
          "-Command",
          "[Console]::InputEncoding = [System.Text.Encoding]::UTF8; Set-Clipboard -Value ([Console]::In.ReadToEnd())"
        ],
        {
          input: payload,
          encoding: "utf8",
          env,
          windowsHide: true,
          timeout: 5000
        }
      );
      if (psRes.status === 0) {
        return true;
      }
      const res = spawnSync("clip.exe", [], {
        input: payload,
        encoding: "utf8",
        env,
        windowsHide: true,
        timeout: 3000
      });
      return res.status === 0;
    }
    if (platform === "darwin") {
      const res = spawnSync("pbcopy", [], {
        input: payload,
        encoding: "utf8",
        env,
        timeout: 3000
      });
      return res.status === 0;
    }
    for (const [bin, args] of [
      ["wl-copy", []],
      ["xclip", ["-selection", "clipboard"]],
      ["xsel", ["--clipboard", "--input"]]
    ]) {
      if (findBinaryOnPath(bin, env, platform)) {
        const res = spawnSync(bin, args, {
          input: payload,
          encoding: "utf8",
          env,
          timeout: 3000
        });
        if (res.status === 0) {
          return true;
        }
      }
    }
  } catch {
  }
  return false;
}

function hasWindowsTerminal(env, platform) {
  if (platform !== "win32") {
    return false;
  }
  if (findBinaryOnPath("wt.exe", env, platform)) {
    return true;
  }
  // Windows Store App Execution Aliases (like WindowsApps\wt.exe) are NTFS
  // AppExecLink reparse points where fs.existsSync returns false and fs.statSync
  // throws EACCES, while fs.lstatSync succeeds and CreateProcessW launches them.
  const localAppData = env?.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
  const aliasPath = path.join(localAppData, "Microsoft", "WindowsApps", "wt.exe");
  try {
    const stat = fs.lstatSync(aliasPath);
    return stat.isSymbolicLink() || stat.isFile();
  } catch {
    return false;
  }
}

export function buildNewWindowLaunchSpec({ cwd, conversationId, binary, platform = process.platform, env = process.env }) {
  const safeId = assertSafeConversationId(conversationId);
  const resolvedCwd = path.resolve(cwd);
  const agyBin = binary || resolveAgyBinary(env);
  const agyArgs = ["--conversation", safeId];

  if (platform === "win32") {
    if (hasWindowsTerminal(env, platform)) {
      return {
        launcher: "windows-terminal",
        command: "wt.exe",
        args: ["-w", "new", "-d", resolvedCwd, agyBin, ...agyArgs],
        shell: false
      };
    }
    return {
      launcher: "cmd-start",
      command: "cmd.exe",
      args: ["/c", "start", "Antigravity", "/D", resolvedCwd, agyBin, ...agyArgs],
      shell: false
    };
  }

  if (platform === "darwin") {
    const script = `cd ${posixShellQuote(resolvedCwd)} && ${posixShellQuote(agyBin)} --conversation ${posixShellQuote(safeId)}`;
    return {
      launcher: "macos-terminal",
      command: "osascript",
      args: [
        "-e",
        `tell application "Terminal" to do script "${escapeAppleScriptString(script)}"`,
        "-e",
        'tell application "Terminal" to activate'
      ],
      shell: false
    };
  }

  const linuxCandidates = [
    ["x-terminal-emulator", ["-e", agyBin, ...agyArgs]],
    ["gnome-terminal", ["--working-directory", resolvedCwd, "--", agyBin, ...agyArgs]],
    ["konsole", ["--workdir", resolvedCwd, "-e", agyBin, ...agyArgs]],
    ["alacritty", ["--working-directory", resolvedCwd, "-e", agyBin, ...agyArgs]],
    ["kitty", ["--directory", resolvedCwd, agyBin, ...agyArgs]],
    ["xterm", ["-e", agyBin, ...agyArgs]]
  ];
  for (const [termBin, termArgs] of linuxCandidates) {
    if (findBinaryOnPath(termBin, env, platform)) {
      return {
        launcher: termBin,
        command: termBin,
        args: termArgs,
        shell: false
      };
    }
  }
  return null;
}

// Codex runs tool commands with colour switched off (observed in 0.174: NO_COLOR=1, TERM=dumb,
// COLORTERM="", CODEX_CI=1). An interactive agy window launched from such a call would inherit them
// and render monochrome, so drop them when the environment came from Codex. Outside Codex a
// user's own NO_COLOR is a preference and is kept.
export function interactiveTerminalEnv(env = process.env) {
  if (env.CODEX_CI !== "1" && !env.CODEX_THREAD_ID) {
    return env;
  }
  const out = { ...env };
  delete out.NO_COLOR;
  delete out.CODEX_CI;
  if (out.TERM === "dumb") delete out.TERM;
  if (out.COLORTERM === "") delete out.COLORTERM;
  return out;
}

function spawnDetached(command, args, cwd, env) {
  const child = spawn(command, args, {
    cwd: path.resolve(cwd),
    env: interactiveTerminalEnv(env),
    detached: true,
    stdio: "ignore",
    shell: false,
    windowsHide: false
  });
  child.unref();
  return child.pid ?? null;
}

const HOST_AGENT_NAME_PATTERN =
  /^(claude|codex|grok|cursor|windsurf|opencode|cline|gemini|agy)(\.exe)?$/i;
const HOST_AGENT_CMD_PATTERN =
  /\b(claude|codex|grok|cursor|windsurf|opencode|cline|gemini-cli)\b/i;
const HOST_DAEMON_PATTERN = /--bg-pty-host|app-server-daemon|mcp-server/i;
const TRANSIENT_SUBSHELL_NAME_PATTERN =
  /^(cmd|bash|sh|zsh|dash|fish|powershell|pwsh)(\.exe)?$/i;
const TRANSIENT_SUBSHELL_CMD_PATTERN =
  /(?:^|\s)(\/c|\/k|-c|-command|-encodedcommand|-enc|--command)\b/i;
const TERMINAL_OR_SYSTEM_ROOT_PATTERN =
  /^(windowsterminal|wt|conhost|openconsole|explorer|services|wininit|svchost|terminal|iterm2|tmux|sshd|systemd|init|launchd|login|herdr)(\.exe)?$/i;

function readProcessAncestors(startPid, { platform = process.platform, env = process.env, maxHops = 14 } = {}) {
  const numericStart = Number(startPid);
  if (!Number.isInteger(numericStart) || numericStart <= 0) {
    return [];
  }

  try {
    if (platform === "win32") {
      // Walk up Win32_Process inside a single PowerShell invocation to avoid
      // spawning one subprocess per hop while still only returning the ancestor chain.
      const psScript = [
        `$cur = ${numericStart};`,
        "$map = @{};",
        "Get-CimInstance Win32_Process | ForEach-Object { $map[[int]$_.ProcessId] = $_ };",
        "$out = @();",
        `for ($i = 0; $i -lt ${maxHops}; $i++) {`,
        "  if (-not $map.ContainsKey($cur)) { break }",
        "  $p = $map[$cur];",
        "  $out += [PSCustomObject]@{ pid = [int]$p.ProcessId; ppid = [int]$p.ParentProcessId; name = [string]$p.Name; cmd = [string]$p.CommandLine };",
        "  $next = [int]$p.ParentProcessId;",
        "  if ($next -le 0 -or $next -eq $cur) { break }",
        "  $cur = $next;",
        "}",
        "ConvertTo-Json -InputObject @($out) -Compress"
      ].join(" ");
      const res = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", psScript], {
        encoding: "utf8",
        env,
        windowsHide: true,
        timeout: 4000
      });
      if (res.status !== 0 || !res.stdout) {
        return [];
      }
      const parsed = JSON.parse(res.stdout.trim());
      return Array.isArray(parsed) ? parsed : parsed ? [parsed] : [];
    }

    const res = spawnSync("ps", ["-eo", "pid=,ppid=,comm=,args="], {
      encoding: "utf8",
      env,
      timeout: 3000
    });
    if (res.status !== 0 || !res.stdout) {
      return [];
    }
    const table = new Map();
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line) {
        continue;
      }
      const match = line.match(/^(\d+)\s+(\d+)\s+(\S+)\s*(.*)$/);
      if (!match) {
        continue;
      }
      const pid = Number(match[1]);
      table.set(pid, {
        pid,
        ppid: Number(match[2]),
        name: path.basename(match[3]),
        cmd: match[4] || match[3]
      });
    }
    const chain = [];
    let cur = numericStart;
    for (let hop = 0; hop < maxHops; hop += 1) {
      const entry = table.get(cur);
      if (!entry) {
        break;
      }
      chain.push(entry);
      if (!entry.ppid || entry.ppid === cur) {
        break;
      }
      cur = entry.ppid;
    }
    return chain;
  } catch {
    return [];
  }
}

export function resolveHostWaitTarget({
  waitPid,
  startPid = process.ppid,
  platform = process.platform,
  env = process.env,
  ancestors
} = {}) {
  const explicit = Number(waitPid);
  if (Number.isInteger(explicit) && explicit > 0) {
    return { pid: explicit, name: null, source: "explicit" };
  }

  const chain = Array.isArray(ancestors)
    ? ancestors
    : readProcessAncestors(startPid, { platform, env });

  // 1. Prefer the nearest interactive coding-agent ancestor (e.g. claude.exe,
  // codex.exe, grok.exe), skipping ephemeral bash/cmd tool subshells and
  // long-lived background daemons like --bg-pty-host or app-server-daemon.
  for (const entry of chain) {
    const name = path.basename(String(entry?.name ?? "")).trim();
    const cmd = String(entry?.cmd ?? "");
    if (!entry?.pid || HOST_DAEMON_PATTERN.test(cmd) || /agy-bridge\.mjs/i.test(cmd)) {
      continue;
    }
    if (HOST_AGENT_NAME_PATTERN.test(name)) {
      // cmdKnown=false: the command line was unreadable, so a background daemon cannot be ruled out.
      return { pid: Number(entry.pid), name, source: "ancestor-agent", cmdKnown: cmd.trim() !== "" };
    }
    if (/^(node|bun|deno)(\.exe)?$/i.test(name) && HOST_AGENT_CMD_PATTERN.test(cmd)) {
      return { pid: Number(entry.pid), name, source: "ancestor-agent-node" };
    }
  }

  // 2. Otherwise skip transient one-shot subshells (`cmd /c`, `bash -c`, `pwsh -Command`)
  // and wait for the first interactive parent process before terminal/OS roots.
  for (const entry of chain) {
    const name = path.basename(String(entry?.name ?? "")).trim();
    const cmd = String(entry?.cmd ?? "");
    if (!entry?.pid || /agy-bridge\.mjs/i.test(cmd)) {
      continue;
    }
    if (TERMINAL_OR_SYSTEM_ROOT_PATTERN.test(name)) {
      break;
    }
    const isTransientSubshell =
      TRANSIENT_SUBSHELL_NAME_PATTERN.test(name) && TRANSIENT_SUBSHELL_CMD_PATTERN.test(cmd);
    if (!isTransientSubshell) {
      return { pid: Number(entry.pid), name: name || null, source: "ancestor-shell" };
    }
  }

  const fallbackPid = Number.isInteger(Number(startPid)) && Number(startPid) > 0 ? Number(startPid) : process.ppid;
  return { pid: fallbackPid, name: chain[0]?.name ? path.basename(String(chain[0].name)) : null, source: "ppid-fallback" };
}

// Waits in a detached process until the host is gone, then launches `spec`. The host is either a
// PID (`waitPid`) or, for hosts whose process cannot be identified, a file that exists exactly as
// long as the host session (`waitFile`, e.g. a Codex thread lock); a file must be absent on two
// consecutive checks so a momentary re-creation does not trigger a launch.
export function spawnAfterExitWatcher({ waitPid = 0, waitFile = "", spec, cwd, env }) {
  const watcherCode = `
const { spawn } = require("node:child_process");
const fs = require("node:fs");
const waitPid = Number(process.argv[1]);
const spec = JSON.parse(process.argv[2]);
const targetCwd = process.argv[3];
const waitFile = process.argv[4] || "";
const deadline = Date.now() + 6 * 60 * 60 * 1000;
let goneChecks = 0;
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === "EPERM"; }
}
function hostAlive() {
  if (waitFile) {
    goneChecks = fs.existsSync(waitFile) ? 0 : goneChecks + 1;
    return goneChecks < 2;
  }
  return isAlive(waitPid);
}
function tick() {
  if (!hostAlive()) {
    const child = spawn(spec.command, spec.args, { cwd: targetCwd, detached: true, stdio: "ignore", shell: false, windowsHide: false });
    child.unref();
    process.exit(0);
  }
  if (Date.now() > deadline) {
    process.exit(0);
  }
  setTimeout(tick, 400);
}
tick();
`.trim();

  const watcherArgs = ["-e", watcherCode, String(waitPid), JSON.stringify(spec), path.resolve(cwd), waitFile ? path.resolve(waitFile) : ""];
  const child = spawn(process.execPath, watcherArgs, {
    cwd: path.resolve(cwd),
    env: interactiveTerminalEnv(env), // the launched agy window inherits the watcher's environment
    detached: true,
    stdio: "ignore",
    shell: false,
    windowsHide: true
  });
  child.unref();
  return child.pid ?? null;
}

const SAFE_THREAD_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,79}$/;

// Codex 0.174+ runs tool commands from a resident app-server, so the TUI the user will quit is not
// an ancestor of this process. Codex keeps `<CODEX_HOME>/thread-writer-locks/<thread>.lock` while a
// client has the thread open and removes it about a minute after that client exits.
function resolveCodexThreadLock(env) {
  const thread = String(env.CODEX_THREAD_ID ?? "").trim();
  if (!SAFE_THREAD_ID.test(thread)) {
    return null;
  }
  const codexHome = String(env.CODEX_HOME ?? "").trim() || path.join(os.homedir(), ".codex");
  const file = path.join(codexHome, "thread-writer-locks", `${thread}.lock`);
  return { thread, file, exists: fs.existsSync(file) };
}

export function launchConversation({
  mode,
  cwd,
  conversationId,
  binary,
  waitPid,
  env = process.env,
  platform = process.platform,
  isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  dryRun = false,
  ancestors, // tests only: a fixed process-ancestor chain instead of reading the real one
  processes, // tests only: a fixed process table instead of reading the real one
  startReplaceHelper = (plan) => startReplaceHelperViaWmi(plan, { env, helperPath: REPLACE_HELPER })
}) {
  const normalizedMode = normalizeOpenMode(mode);
  if (normalizedMode === "none" || !conversationId) {
    return {
      mode: "none",
      launched: false,
      status: "skipped",
      message: null
    };
  }

  const safeId = assertSafeConversationId(conversationId);
  const resolvedCwd = path.resolve(cwd);
  const agyBin = binary || resolveAgyBinary(env);
  const resumeCommand = `agy --conversation ${safeId}`;

  if (normalizedMode === "new-window") {
    const spec = buildNewWindowLaunchSpec({
      cwd: resolvedCwd,
      conversationId: safeId,
      binary: agyBin,
      platform,
      env
    });
    if (!spec) {
      return {
        mode: "new-window",
        launched: false,
        status: "unsupported",
        message: `No supported terminal emulator was found on PATH. Run manually: ${resumeCommand}`
      };
    }
    if (!dryRun) {
      spawnDetached(spec.command, spec.args, resolvedCwd, env);
    }
    return {
      mode: "new-window",
      launched: true,
      status: dryRun ? "dry-run" : "launched",
      launcher: spec.launcher,
      command: spec.command,
      args: spec.args,
      message: `Opened a new terminal window (${spec.launcher}) running \`${resumeCommand}\`.`
    };
  }

  if (normalizedMode === "after-exit") {
    const spec = buildNewWindowLaunchSpec({
      cwd: resolvedCwd,
      conversationId: safeId,
      binary: agyBin,
      platform,
      env
    });
    if (!spec) {
      return {
        mode: "after-exit",
        launched: false,
        status: "unsupported",
        message: `No supported terminal emulator was found on PATH. Run manually after exiting: ${resumeCommand}`
      };
    }

    const explicitWaitPid = Number.isInteger(Number(waitPid)) && Number(waitPid) > 0;
    // Inside Codex, unless the caller named a PID, follow the session itself: its thread lock.
    // Check the lock before walking ancestors so sandboxed Codex calls do not need to spawn PowerShell.
    const codexLock = explicitWaitPid ? null : resolveCodexThreadLock(env);
    if (codexLock?.exists) {
      const watcherPid = dryRun ? null : spawnAfterExitWatcher({ waitFile: codexLock.file, spec, cwd: resolvedCwd, env });
      return {
        mode: "after-exit",
        launched: true,
        status: dryRun ? "dry-run" : "scheduled",
        launcher: spec.launcher,
        waitFile: codexLock.file,
        waitSource: "codex-thread-lock",
        watcherPid,
        command: spec.command,
        args: spec.args,
        message:
          `Scheduled \`${resumeCommand}\` to open automatically in a new terminal window (${spec.launcher}) ` +
          "when this Codex session ends (Codex releases it about a minute after you quit)."
      };
    }

    const hostTarget = resolveHostWaitTarget({
      waitPid,
      platform,
      env,
      ancestors
    });
    const targetPid = hostTarget.pid;
    const hostLabel = hostTarget.name ? `${hostTarget.name} (PID ${targetPid})` : `PID ${targetPid}`;
    const trustworthyHost =
      hostTarget.source === "explicit" ||
      hostTarget.source === "ancestor-agent-node" ||
      (hostTarget.source === "ancestor-agent" && hostTarget.cmdKnown === true);
    if (codexLock && !trustworthyHost) {
      // Without the lock, the ancestor walk can only reach the app-server daemon (never exits) or a
      // short-lived tool shell (exits at once): refuse rather than open at the wrong time.
      return {
        mode: "after-exit",
        launched: false,
        status: "unsupported",
        message:
          "Could not find this Codex session to wait for, so nothing was scheduled. " +
          `Use \`--open new-window\`, pass \`--wait-pid <codex PID>\`, or run after exiting: ${resumeCommand}`
      };
    }
    const watcherPid = dryRun ? null : spawnAfterExitWatcher({ waitPid: targetPid, spec, cwd: resolvedCwd, env });
    return {
      mode: "after-exit",
      launched: true,
      status: dryRun ? "dry-run" : "scheduled",
      launcher: spec.launcher,
      waitPid: targetPid,
      waitProcessName: hostTarget.name,
      waitSource: hostTarget.source,
      watcherPid,
      command: spec.command,
      args: spec.args,
      message: `Scheduled \`${resumeCommand}\` to open automatically in a new terminal window (${spec.launcher}) as soon as ${hostLabel} exits.`
    };
  }

  if (normalizedMode === "current") {
    if (isTTY) {
      if (!dryRun) {
        spawnSync(agyBin, ["--conversation", safeId], {
          cwd: resolvedCwd,
          env: interactiveTerminalEnv(env),
          stdio: "inherit",
          shell: false
        });
      }
      return {
        mode: "current",
        launched: true,
        status: dryRun ? "dry-run" : "launched",
        launcher: "current-tty",
        command: agyBin,
        args: ["--conversation", safeId],
        message: `Launched \`${resumeCommand}\` in the current terminal.`
      };
    }

    // Called from inside an agent: close that agent's session and switch its terminal to agy, but
    // only when the session and its PowerShell are known for certain (see replace-host.mjs).
    const target = resolveReplaceTarget({
      env,
      platform,
      ancestors: ancestors ?? (platform === "win32" ? readProcessAncestors(process.ppid, { platform, env }) : []),
      processes: processes ?? (platform === "win32" ? readProcessTable({ env }) : [])
    });
    if (target.ok) {
      const helperPid = dryRun ? null : startReplaceHelper({ ...target, conversationId: safeId });
      if (dryRun || helperPid) {
        const host = target.kind === "codex" ? "This Codex session" : "This Claude Code session";
        return {
          mode: "current",
          launched: true,
          status: dryRun ? "dry-run" : "switching-terminal",
          launcher: "replace-host",
          agentPid: target.agentPid,
          shellPid: target.shellPid,
          helperPid,
          command: "agy",
          args: ["--conversation", safeId],
          message: `${host} closes in 3 seconds and this terminal switches to \`${resumeCommand}\`. End the turn now — do not start more work.`
        };
      }
    }
    const why = target.ok ? "the switch helper could not be started" : target.reason;
    const copied = dryRun ? false : copyToClipboard(resumeCommand, { platform, env });
    return {
      mode: "current",
      launched: false,
      status: copied ? "clipboard-fallback" : "no-tty",
      copiedToClipboard: copied,
      message:
        (copied
          ? `Current terminal is owned by the calling agent (non-TTY). Copied \`${resumeCommand}\` to your clipboard — exit the host agent and paste, or use \`--open after-exit\` / \`--open new-window\`.`
          : `Current terminal is owned by the calling agent (non-TTY). Exit the host agent and run \`${resumeCommand}\`, or use \`--open after-exit\` / \`--open new-window\`.`) +
        ` (Not switched automatically: ${why}.)`
    };
  }

  return {
    mode: normalizedMode,
    launched: false,
    status: "skipped",
    message: null
  };
}
