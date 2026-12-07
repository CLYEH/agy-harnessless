import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";

export function makeTempDir(prefix = "agy-plugin-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function writeExecutable(filePath, source) {
  fs.writeFileSync(filePath, source, { encoding: "utf8", mode: 0o755 });
}

const DIRECT_WIN32_COMMANDS = new Set(["git", "tasklist", "taskkill", "ps"]);

export function run(command, args, options = {}) {
  // Resolve bare `node` to process.execPath and direct executables with shell:false
  // so Node 24+ never emits DEP0190 deprecation noise during `npm test`.
  const resolvedCommand = command === "node" ? process.execPath : command;
  const defaultShell =
    process.platform === "win32" &&
    !path.isAbsolute(resolvedCommand) &&
    !DIRECT_WIN32_COMMANDS.has(resolvedCommand.toLowerCase());

  return spawnSync(resolvedCommand, args, {
    cwd: options.cwd,
    env: options.env,
    encoding: "utf8",
    input: options.input,
    shell: options.shell ?? defaultShell,
    windowsHide: true
  });
}

export function initGitRepo(cwd) {
  run("git", ["init", "-b", "main"], { cwd });
  run("git", ["config", "user.name", "Antigravity Plugin Tests"], { cwd });
  run("git", ["config", "user.email", "tests@example.com"], { cwd });
  run("git", ["config", "commit.gpgsign", "false"], { cwd });
  run("git", ["config", "tag.gpgsign", "false"], { cwd });
}
