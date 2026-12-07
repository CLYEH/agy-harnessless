import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";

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

export function launchConversation({
  mode,
  cwd,
  conversationId,
  binary,
  waitPid,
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
    const targetPid = Number.isInteger(Number(waitPid)) && Number(waitPid) > 0 ? Number(waitPid) : process.ppid;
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
      watcherPid,
      command: spec.command,
      args: spec.args,
      message: `Scheduled \`${resumeCommand}\` to open automatically in a new terminal window (${spec.launcher}) as soon as the current host process (PID ${targetPid}) exits.`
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
    const copied = dryRun ? false : copyToClipboard(resumeCommand, { platform, env });
    if (!appTarget.exists) {
      return {
        mode: "app",
        launched: false,
        status: "not-found",
        copiedToClipboard: copied,
        message: `Antigravity Desktop App was not found at ${appTarget.command} (set AGY_APP_BINARY to override).${copied ? ` Copied \`${resumeCommand}\` to your clipboard.` : ""}`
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
      message:
        `Opened Antigravity Desktop App for ${resolvedCwd}. ` +
        `Note: Antigravity Desktop App does not currently expose a public CLI/URI flag to jump straight to a CLI conversation ID; ` +
        (copied
          ? `copied \`${resumeCommand}\` to your clipboard so you can also open the exact thread in \`agy\` CLI.`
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
