import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { findBinaryOnPath, resolveAgyBinary } from "./agy.mjs";

const SAFE_CONVERSATION_ID = /^[A-Za-z0-9._-]+$/;

export const SUPPORTED_OPEN_MODES = Object.freeze([
  "none",
  "new-window",
  "current",
  "after-exit",
  "app"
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
  if (normalized === "app" || normalized === "desktop" || normalized === "gui") {
    return "app";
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

export function resolveDesktopAppTarget(options = {}) {
  const platform = options.platform ?? process.platform;
  const env = options.env ?? process.env;
  const override = env?.AGY_APP_BINARY && String(env.AGY_APP_BINARY).trim();
  if (override) {
    return { command: override, exists: fs.existsSync(override) || Boolean(findBinaryOnPath(override, env, platform)) };
  }
  if (platform === "win32") {
    const localAppData = env?.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    const candidates = [
      path.join(localAppData, "Programs", "Antigravity", "Antigravity.exe"),
      path.join(localAppData, "Programs", "Antigravity", "Antigravity IDE.exe")
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        return { command: candidate, exists: true };
      }
    }
    return { command: candidates[0], exists: false };
  }
  if (platform === "darwin") {
    const appPath = "/Applications/Antigravity.app";
    return { command: appPath, exists: fs.existsSync(appPath) };
  }
  const available = Boolean(findBinaryOnPath("antigravity", env, platform));
  return { command: "antigravity", exists: available };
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

function spawnDetached(command, args, cwd, env) {
  const child = spawn(command, args, {
    cwd: path.resolve(cwd),
    env,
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
      return { pid: Number(entry.pid), name, source: "ancestor-agent" };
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

function spawnAfterExitWatcher({ waitPid, spec, cwd, env }) {
  const watcherCode = `
const { spawn } = require("node:child_process");
const waitPid = Number(process.argv[1]);
const spec = JSON.parse(process.argv[2]);
const targetCwd = process.argv[3];
const deadline = Date.now() + 6 * 60 * 60 * 1000;
function isAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e && e.code === "EPERM"; }
}
function tick() {
  if (!isAlive(waitPid)) {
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

  const child = spawn(process.execPath, ["-e", watcherCode, String(waitPid), JSON.stringify(spec), path.resolve(cwd)], {
    cwd: path.resolve(cwd),
    env,
    detached: true,
    stdio: "ignore",
    shell: false,
    windowsHide: true
  });
  child.unref();
  return child.pid ?? null;
}

export function resolveMatchingAgyProject(cwd, options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const projectsDir =
    options.projectsDir ??
    path.join(env?.GEMINI_HOME || path.join(os.homedir(), ".gemini"), "config", "projects");

  if (!fs.existsSync(projectsDir)) {
    return null;
  }

  const normalizedCwd = path.resolve(cwd);
  const compareKey = platform === "win32" ? normalizedCwd.toLowerCase() : normalizedCwd;

  let entries;
  try {
    entries = fs.readdirSync(projectsDir, { withFileTypes: true });
  } catch {
    return null;
  }

  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith(".json")) {
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(fs.readFileSync(path.join(projectsDir, entry.name), "utf8"));
    } catch {
      continue;
    }
    const id = typeof parsed?.id === "string" && parsed.id.trim() ? parsed.id.trim() : null;
    const resources = parsed?.projectResources?.resources;
    if (!id || !Array.isArray(resources)) {
      continue;
    }
    for (const resource of resources) {
      const uri = resource?.gitFolder?.folderUri ?? resource?.folder?.folderUri ?? resource?.folderUri;
      if (typeof uri !== "string" || !uri.startsWith("file://")) {
        continue;
      }
      let folderPath;
      try {
        folderPath = path.resolve(fileURLToPath(uri));
      } catch {
        continue;
      }
      const candidateKey = platform === "win32" ? folderPath.toLowerCase() : folderPath;
      if (candidateKey === compareKey) {
        return {
          id,
          name: typeof parsed.name === "string" && parsed.name.trim() ? parsed.name.trim() : id,
          folderPath
        };
      }
    }
  }
  return null;
}

export function launchConversation({
  mode,
  cwd,
  conversationId,
  binary,
  waitPid,
  handoffText,
  matchedProject,
  env = process.env,
  platform = process.platform,
  isTTY = Boolean(process.stdin.isTTY && process.stdout.isTTY),
  dryRun = false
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
    const hostTarget = resolveHostWaitTarget({
      waitPid,
      platform,
      env
    });
    const targetPid = hostTarget.pid;
    const hostLabel = hostTarget.name ? `${hostTarget.name} (PID ${targetPid})` : `PID ${targetPid}`;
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
          env,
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

    const copied = dryRun ? false : copyToClipboard(resumeCommand, { platform, env });
    return {
      mode: "current",
      launched: false,
      status: copied ? "clipboard-fallback" : "no-tty",
      copiedToClipboard: copied,
      message: copied
        ? `Current terminal is owned by the calling agent (non-TTY). Copied \`${resumeCommand}\` to your clipboard — exit the host agent and paste, or use \`--open after-exit\` / \`--open new-window\`.`
        : `Current terminal is owned by the calling agent (non-TTY). Exit the host agent and run \`${resumeCommand}\`, or use \`--open after-exit\` / \`--open new-window\`.`
    };
  }

  if (normalizedMode === "app") {
    const appTarget = resolveDesktopAppTarget({ platform, env });
    // Copy the actual handoff prompt/context when provided so the user can
    // press Ctrl+V directly inside Antigravity Desktop App's chat box.
    const clipboardPayload = handoffText && String(handoffText).trim() ? String(handoffText).trim() : resumeCommand;
    const clipboardKind = handoffText && String(handoffText).trim() ? "handoff-context" : "resume-command";
    const copied = dryRun ? false : copyToClipboard(clipboardPayload, { platform, env });
    const projectNote = matchedProject
      ? ` Attached conversation to Antigravity project "${matchedProject.name}" (${matchedProject.id}).`
      : "";
    if (!appTarget.exists) {
      return {
        mode: "app",
        launched: false,
        status: "not-found",
        copiedToClipboard: copied,
        clipboardKind,
        message: `Antigravity Desktop App was not found at ${appTarget.command} (set AGY_APP_BINARY to override).${projectNote}${copied ? ` Copied the ${clipboardKind === "handoff-context" ? "handoff context" : `\`${resumeCommand}\` command`} to your clipboard.` : ""}`
      };
    }
    const launchCmd = platform === "darwin" ? "open" : appTarget.command;
    const launchArgs = platform === "darwin" ? ["-a", appTarget.command, resolvedCwd] : [resolvedCwd];
    if (!dryRun) {
      spawnDetached(launchCmd, launchArgs, resolvedCwd, env);
    }
    return {
      mode: "app",
      launched: true,
      status: dryRun ? "dry-run" : "launched",
      launcher: "desktop-app",
      command: launchCmd,
      args: launchArgs,
      copiedToClipboard: copied,
      clipboardKind,
      matchedProject: matchedProject ?? null,
      message:
        `Opened Antigravity Desktop App for ${resolvedCwd}.${projectNote} ` +
        `Note: Antigravity Desktop App has no public CLI/URI flag to auto-open a CLI conversation or pre-fill its input box; ` +
        (copied
          ? clipboardKind === "handoff-context"
            ? `the full handoff context has been copied to your clipboard — press Ctrl+V in Antigravity App to continue immediately (or run \`${resumeCommand}\` in a terminal).`
            : `copied \`${resumeCommand}\` to your clipboard so you can also open the exact thread in \`agy\` CLI.`
          : `run \`${resumeCommand}\` in a terminal to open the exact thread directly.`)
    };
  }

  return {
    mode: normalizedMode,
    launched: false,
    status: "skipped",
    message: null
  };
}
