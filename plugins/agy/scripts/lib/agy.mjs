import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import process from "node:process";

import { buildTranscriptDigest } from "./claude-session-transfer.mjs";
import { readJsonFile } from "./fs.mjs";
import { binaryAvailable, runCommand } from "./process.mjs";

export const DEFAULT_CONTINUE_PROMPT =
  "Continue from the current thread state. Pick the next highest-value step and follow through until the task is resolved.";

const DEFAULT_BINARY = "agy";
const BINARY_ENV = "AGY_BINARY";
const AGY_HOME_ENV = "AGY_HOME";
const PRINT_TIMEOUT_ENV = "AGY_PRINT_TIMEOUT";
const MAX_DEEP_TRANSCRIPT_BYTES = 8 * 1024 * 1024;
// Windows CreateProcessW caps the full command line at 32,767 UTF-16 code units.
// Prompts longer than this threshold are sent via `--input-format stream-json`
// on stdin so large session imports, diffs, and prompts never hit ENAMETOOLONG.
export const MAX_ARGV_PROMPT_CHARS = 8000;
// agy's own default is 5m, which is far too short for a review of a large diff.
const DEFAULT_PRINT_TIMEOUT = "30m";
// Windows PATHEXT default, used when the environment does not set one.
const DEFAULT_PATHEXT = ".COM;.EXE;.BAT;.CMD";
// Extensions that CreateProcess/execve can start directly, and the Windows
// script shims that only a shell can start.
const DIRECT_SPAWN_EXTENSIONS = new Set([".exe", ".com"]);
const SHELL_SPAWN_EXTENSIONS = new Set([".cmd", ".bat"]);
// On agy 1.5+, `--settings` enforces per-invocation permission deny rules in-memory
// (never persisted to the user's global settings.json). Denying `write_file(*)` and
// `edit_file(*)` hard-blocks file edits at the harness layer even when global settings
// have `toolPermission: "always-proceed"`, while still allowing read-only inspection
// and `git diff` commands needed by large reviews/critiques.
export const READ_ONLY_SETTINGS = Object.freeze({
  permissions: {
    deny: ["write_file(*)", "edit_file(*)"]
  }
});
// In addition to `--settings` (agy 1.5+), keep the READ-ONLY preamble and post-run
// change detection so older agy builds and shell commands are still mitigated and audited.
export const READ_ONLY_PREAMBLE =
  "READ-ONLY RUN. You must not create, modify, or delete any file, and must not run commands that change repository state. If the task requires a change, describe the change instead of making it.";
// In `--mode plan` agy answers almost any prompt with "I created an
// implementation plan, please approve" instead of the answer itself, so
// read-only runs have to say that the answer is the deliverable.
export const DIRECT_ANSWER_SUFFIX =
  "Respond directly with your final answer. Do not create an implementation plan artifact.";
const TRANSFER_PROMPT =
  "The following is a transcript of a Claude Code session in this repository. Load it as context, reply with a one-paragraph summary of where the work stands, and wait for further instructions.";

export function resolveAgyBinary(env = process.env) {
  const override = env?.[BINARY_ENV];
  if (override && String(override).trim()) {
    return String(override).trim();
  }
  return DEFAULT_BINARY;
}

function isExecutableFile(candidate, platform) {
  let stat;
  try {
    stat = fs.statSync(candidate);
  } catch {
    return false;
  }
  if (!stat.isFile()) {
    return false;
  }
  if (platform === "win32") {
    return true;
  }
  try {
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve a bare command name against PATH by hand. `spawn(name, args, { shell: false })` does
 * not search PATH for a shim on win32, and letting a shell do the search makes Node emit the
 * DEP0190 deprecation warning (`shell: true` together with an args array) on every invocation.
 * On win32 each PATHEXT extension is tried before the bare name, as the command processor does.
 * Exported because `check` needs the same search for the bare `node` that `hooks.json` launches.
 */
export function findBinaryOnPath(name, env = process.env, platform = process.platform) {
  if (name.includes("/") || name.includes("\\")) {
    return null;
  }
  // `process.env` is case-insensitive on win32, but a caller-supplied plain object is not.
  const rawPath = env?.PATH ?? env?.Path ?? "";
  const directories = String(rawPath).split(path.delimiter).filter(Boolean);
  const candidateNames =
    platform === "win32"
      ? [
          ...String(env?.PATHEXT ?? env?.Pathext ?? DEFAULT_PATHEXT)
            .split(";")
            .map((extension) => extension.trim())
            .filter(Boolean)
            // Real Windows is case-insensitive, so `agy.EXE` matches `agy.exe`; try the lowercase
            // spelling too so the same lookup behaves on a case-sensitive filesystem.
            .flatMap((extension) => {
              const lower = extension.toLowerCase();
              return lower === extension ? [`${name}${extension}`] : [`${name}${extension}`, `${name}${lower}`];
            }),
          name
        ]
      : [name];

  for (const directory of directories) {
    for (const candidateName of candidateNames) {
      const candidate = path.join(directory, candidateName);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Turn the configured binary into an argv the current platform can actually launch.
 * Every agy invocation goes through this.
 *
 * Windows forces the split. `spawn(binary, args, { shell: false })` — which the headless run
 * needs, because prompts carry quotes, `$`, backticks, `%` and newlines — can only start a real
 * executable there, and an absolute path handed to a shell under Git Bash loses its backslashes
 * (`C:\Users\...` arrives as `C:Users...`).
 *
 *   - `.mjs` / `.cjs` / `.js`: run as `process.execPath <script> <args...>`, shell false. This is
 *     what lets the test fixture stand in for agy on all three platforms.
 *   - absolute path: spawn it directly, shell false.
 *   - bare name found on PATH as a real executable (`.exe`/`.com`, or extension-less with the
 *     executable bit on POSIX): spawn the absolute path, shell false. This is the real `agy`.
 *   - bare name found on PATH as a `.cmd`/`.bat` shim: only a shell can start those, so shell
 *     true (the shell is then cmd.exe, which keeps backslashes, not the Git Bash `SHELL`).
 *     This row is for the fixed-argv probes (`--version`, `models`) only; `runHeadlessAgent`
 *     refuses it, because a shell would parse the prompt.
 *   - bare name not found: unchanged upstream behavior. `shell: null` means "keep the call
 *     site's own default" — runCommand resolves shims through `SHELL` or true on win32, while
 *     the headless spawn stays shell false.
 */
export function resolveAgyCommand(env = process.env, binaryOverride = null, platform = process.platform) {
  const binary = binaryOverride ?? resolveAgyBinary(env);
  if (/\.(mjs|cjs|js)$/i.test(binary)) {
    return { command: process.execPath, prefixArgs: [binary], shell: false };
  }
  if (path.isAbsolute(binary)) {
    return { command: binary, prefixArgs: [], shell: false };
  }

  const resolved = findBinaryOnPath(binary, env, platform);
  if (resolved) {
    const extension = path.extname(resolved).toLowerCase();
    if (DIRECT_SPAWN_EXTENSIONS.has(extension) || (platform !== "win32" && !extension)) {
      return { command: resolved, prefixArgs: [], shell: false };
    }
    if (SHELL_SPAWN_EXTENSIONS.has(extension)) {
      return { command: resolved, prefixArgs: [], shell: true };
    }
  }

  return { command: binary, prefixArgs: [], shell: null };
}

export function runAgy(args = [], options = {}) {
  const { command, prefixArgs, shell } = resolveAgyCommand(options.env ?? process.env, options.binary);
  return runCommand(command, [...prefixArgs, ...args], {
    cwd: options.cwd,
    env: options.env,
    input: options.input,
    maxBuffer: options.maxBuffer,
    stdio: options.stdio,
    shell: shell ?? undefined
  });
}

export function getAgyAvailability(cwd, options = {}) {
  const binary = options.binary ?? resolveAgyBinary(options.env ?? process.env);
  const { command, prefixArgs, shell } = resolveAgyCommand(options.env ?? process.env, binary);
  // agy has no `version` subcommand; `--version` prints a bare version line.
  const versionStatus = binaryAvailable(command, [...prefixArgs, "--version"], {
    cwd,
    env: options.env,
    shell: shell ?? undefined
  });
  if (!versionStatus.available) {
    return {
      available: false,
      detail: versionStatus.detail,
      binary
    };
  }
  return {
    available: true,
    detail: versionStatus.detail,
    binary
  };
}

function buildAuthStatus(fields = {}) {
  return {
    available: true,
    loggedIn: false,
    detail: "not authenticated",
    source: "models-probe",
    authMethod: null,
    verified: null,
    ...fields
  };
}

export function runModelsProbe(cwd, options = {}) {
  const binary = options.binary ?? resolveAgyBinary(options.env ?? process.env);
  const result = runAgy(["models"], {
    cwd,
    env: options.env,
    binary
  });

  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    return buildAuthStatus({
      available: false,
      loggedIn: false,
      detail: "agy binary not found",
      source: "availability"
    });
  }

  if (result.error) {
    return buildAuthStatus({
      available: true,
      loggedIn: false,
      detail: result.error.message,
      source: "models-probe"
    });
  }

  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit ${result.status}`).trim();
    return buildAuthStatus({
      available: true,
      loggedIn: false,
      detail: detail || "agy models failed; not logged in or not ready",
      source: "models-probe"
    });
  }

  // `agy models` prints one model entry per line. Exit 0 plus at least one
  // non-empty line is the only available signal: the logged-out output could
  // not be observed without discarding the user's credentials.
  const modelLines = (result.stdout || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  const firstModel = modelLines[0];
  if (!firstModel) {
    return buildAuthStatus({
      available: true,
      loggedIn: false,
      detail: "agy models listed no models; not logged in or not ready",
      source: "models-probe"
    });
  }

  const displayFirstModel = firstModel.replace(/\s+/g, " ");
  return buildAuthStatus({
    available: true,
    loggedIn: true,
    detail: `agy models succeeded (${displayFirstModel})`,
    modelCount: modelLines.length,
    source: "models-probe",
    authMethod: "agy-cli",
    verified: true
  });
}

export function getAgyAuthStatus(cwd, options = {}) {
  const availability = getAgyAvailability(cwd, options);
  if (!availability.available) {
    return {
      available: false,
      loggedIn: false,
      detail: availability.detail,
      source: "availability",
      authMethod: null,
      verified: null
    };
  }
  return runModelsProbe(cwd, { ...options, binary: availability.binary });
}

export function resolveAgyHome(env = process.env) {
  const override = env?.[AGY_HOME_ENV];
  if (override && String(override).trim()) {
    return path.resolve(String(override).trim());
  }
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

function splitQueryTerms(query) {
  return String(query ?? "")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
}

export function parseModelsOutput(stdout) {
  const models = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const tabIndex = line.indexOf("\t");
    if (tabIndex !== -1) {
      const id = line.slice(0, tabIndex).trim();
      const name = line.slice(tabIndex + 1).trim() || id;
      if (id) {
        models.push({ id, name });
      }
      continue;
    }
    models.push({ id: line, name: line });
  }
  return models;
}

export function listAgyModels(cwd, options = {}) {
  const env = options.env ?? process.env;
  const binary = options.binary ?? resolveAgyBinary(env);
  const result = runAgy(["models"], { cwd, env, binary });

  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    throw new Error("Antigravity CLI is not installed or not on PATH. Run `/agy:check` for setup instructions.");
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit ${result.status}`).trim();
    throw new Error(detail || "agy models failed; verify authentication with `agy models`.");
  }

  const allModels = parseModelsOutput(result.stdout);
  const query = String(options.query ?? "").trim();
  const terms = splitQueryTerms(query);
  const models =
    terms.length === 0
      ? allModels
      : allModels.filter((model) => {
          const haystack = `${model.id} ${model.name}`.toLowerCase();
          return terms.every((term) => haystack.includes(term));
        });

  return {
    total: allModels.length,
    matched: models.length,
    query: query || null,
    models
  };
}

const CONVERSATION_ROW_PATTERN =
  /^([^\s]+)\s+([\d.]+\s*(?:[KMGT]?B))\s+(\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2})\s+(\S+)\s*(.*)$/;

export function parseConversationsOutput(stdout) {
  const conversations = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const match = line.match(CONVERSATION_ROW_PATTERN);
    if (!match) {
      continue;
    }
    const [, id, size, modified, status, rawTitle] = match;
    if (id.toUpperCase() === "ID") {
      continue;
    }
    conversations.push({
      id,
      size: size.replace(/\s+/g, " ").trim(),
      modified: modified.replace(/\s+/g, " ").trim(),
      status: status.trim(),
      title: rawTitle.trim() || "(untitled)"
    });
  }
  // Sort newest-first so callers always see the most recent matching sessions at the top.
  conversations.sort((left, right) => right.modified.localeCompare(left.modified));
  return conversations;
}

function readBoundedTailUtf8(filePath, maxBytes) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size === 0) {
    return "";
  }
  if (stat.size <= maxBytes) {
    return fs.readFileSync(filePath, "utf8");
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    fs.readSync(fd, buffer, 0, maxBytes, stat.size - maxBytes);
    return buffer.toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function searchConversationTranscript(agyHome, conversationId, terms) {
  if (!terms.length) {
    return null;
  }
  const transcriptPath = path.join(
    agyHome,
    "brain",
    conversationId,
    ".system_generated",
    "logs",
    "transcript.jsonl"
  );
  if (!fs.existsSync(transcriptPath)) {
    return null;
  }

  let content;
  try {
    content = readBoundedTailUtf8(transcriptPath, MAX_DEEP_TRANSCRIPT_BYTES);
  } catch {
    return null;
  }

  const lower = content.toLowerCase();
  if (!terms.every((term) => lower.includes(term))) {
    return null;
  }

  const firstIndex = lower.indexOf(terms[0]);
  const start = Math.max(0, firstIndex - 40);
  const end = Math.min(content.length, firstIndex + 100);
  const snippet = content
    .slice(start, end)
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return `${start > 0 ? "..." : ""}${snippet}${end < content.length ? "..." : ""}`;
}

export function listAgyConversations(cwd, options = {}) {
  const env = options.env ?? process.env;
  const binary = options.binary ?? resolveAgyBinary(env);
  const result = runAgy(["conversations", "list", "--sort", "age", "--limit", "0"], {
    cwd,
    env,
    binary,
    maxBuffer: 16 * 1024 * 1024
  });

  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    throw new Error("Antigravity CLI is not installed or not on PATH. Run `/agy:check` for setup instructions.");
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit ${result.status}`).trim();
    throw new Error(detail || "agy conversations list failed.");
  }

  const all = parseConversationsOutput(result.stdout);
  const statusFilter = options.status ? String(options.status).trim().toLowerCase() : null;
  const query = String(options.query ?? "").trim();
  const terms = splitQueryTerms(query);
  const deep = Boolean(options.deep);
  const agyHome = deep ? resolveAgyHome(env) : null;

  let filtered = statusFilter
    ? all.filter((item) => item.status.toLowerCase() === statusFilter)
    : all;

  if (terms.length > 0) {
    const matched = [];
    for (const item of filtered) {
      const idLower = item.id.toLowerCase();
      const titleLower = item.title.toLowerCase();
      const combined = `${idLower} ${titleLower}`;
      if (terms.every((term) => combined.includes(term))) {
        const matchSource = terms.every((term) => idLower.includes(term)) ? "id" : "title";
        matched.push({ ...item, matchSource });
        continue;
      }
      if (deep && agyHome) {
        const snippet = searchConversationTranscript(agyHome, item.id, terms);
        if (snippet != null) {
          matched.push({ ...item, matchSource: "transcript", snippet });
        }
      }
    }
    filtered = matched;
  }

  const parsedLimit = options.limit == null ? 20 : Number(options.limit);
  const limit = Number.isFinite(parsedLimit) && parsedLimit >= 0 ? Math.floor(parsedLimit) : 20;
  const conversations = limit === 0 ? filtered : filtered.slice(0, limit);

  return {
    total: all.length,
    matched: filtered.length,
    shown: conversations.length,
    limit,
    query: query || null,
    deep,
    status: statusFilter,
    conversations
  };
}

export function parseUsageOutput(stdout) {
  const raw = String(stdout ?? "").trim();
  if (!raw) {
    return { description: null, groups: [] };
  }

  try {
    const parsed = JSON.parse(raw);
    const data = parsed?.command?.data ?? parsed?.data ?? parsed;
    if (Array.isArray(data?.groups)) {
      return {
        description: typeof data.description === "string" ? data.description : null,
        groups: data.groups.map((group) => ({
          name: String(group.name ?? "Unknown"),
          description: typeof group.description === "string" ? group.description : null,
          buckets: Array.isArray(group.buckets)
            ? group.buckets.map((bucket) => {
                const fraction = Number(bucket.remaining_fraction);
                const remainingFraction = Number.isFinite(fraction) ? fraction : null;
                return {
                  id: bucket.id ?? null,
                  name: String(bucket.name ?? ""),
                  window: bucket.window ?? null,
                  remainingFraction,
                  remainingPercent:
                    remainingFraction == null ? null : Math.round(remainingFraction * 100),
                  resetTime: bucket.reset_time ?? null,
                  description: typeof bucket.description === "string" ? bucket.description : null
                };
              })
            : []
        }))
      };
    }
  } catch {
  }

  // Fallback for plain tab-separated `agy usage` text output.
  const groupMap = new Map();
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) {
      continue;
    }
    const [groupName, bucketName, percentText, resetTime] = line.split("\t").map((s) => s.trim());
    if (!groupName || !bucketName) {
      continue;
    }
    const pctMatch = String(percentText ?? "").match(/(\d+(?:\.\d+)?)%/);
    const remainingPercent = pctMatch ? Math.round(Number(pctMatch[1])) : null;
    if (!groupMap.has(groupName)) {
      groupMap.set(groupName, { name: groupName, description: null, buckets: [] });
    }
    groupMap.get(groupName).buckets.push({
      id: null,
      name: bucketName,
      window: null,
      remainingFraction: remainingPercent == null ? null : remainingPercent / 100,
      remainingPercent,
      resetTime: resetTime || null,
      description: null
    });
  }

  return {
    description: null,
    groups: [...groupMap.values()]
  };
}

export function getAgyUsage(cwd, options = {}) {
  const env = options.env ?? process.env;
  const binary = options.binary ?? resolveAgyBinary(env);
  const result = runAgy(["usage", "--json"], { cwd, env, binary });

  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    throw new Error("Antigravity CLI is not installed or not on PATH. Run `/agy:check` for setup instructions.");
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit ${result.status}`).trim();
    throw new Error(detail || "agy usage failed; verify authentication with `agy models`.");
  }

  return parseUsageOutput(result.stdout);
}

export function parseAgentsOutput(stdout) {
  const agents = [];
  for (const rawLine of String(stdout ?? "").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || /^no agents/i.test(line)) {
      continue;
    }
    const tabIndex = line.indexOf("\t");
    if (tabIndex !== -1) {
      const name = line.slice(0, tabIndex).trim();
      const description = line.slice(tabIndex + 1).trim();
      if (name) {
        agents.push({ name, description });
      }
      continue;
    }
    const parts = line.split(/\s{2,}/);
    const name = parts[0]?.replace(/^[-*]\s*/, "").trim();
    const description = parts.slice(1).join(" ").trim();
    if (name) {
      agents.push({ name, description });
    }
  }
  return agents;
}

export function listAgyAgents(cwd, options = {}) {
  const env = options.env ?? process.env;
  const binary = options.binary ?? resolveAgyBinary(env);
  const result = runAgy(["agents"], { cwd, env, binary });

  if (result.error && /** @type {NodeJS.ErrnoException} */ (result.error).code === "ENOENT") {
    throw new Error("Antigravity CLI is not installed or not on PATH. Run `/agy:check` for setup instructions.");
  }
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    const detail = (result.stderr || result.stdout || `exit ${result.status}`).trim();
    throw new Error(detail || "agy agents failed.");
  }

  const agents = parseAgentsOutput(result.stdout);
  return {
    total: agents.length,
    agents
  };
}

function emitProgress(onProgress, message, phase = null, extra = {}) {
  if (!onProgress || !message) {
    return;
  }
  if (!phase && Object.keys(extra).length === 0) {
    onProgress(message);
    return;
  }
  onProgress({ message, phase, ...extra });
}

function resolvePrintTimeout(options = {}) {
  if (options.printTimeout && String(options.printTimeout).trim()) {
    return String(options.printTimeout).trim();
  }
  const fromEnv = (options.env ?? process.env)?.[PRINT_TIMEOUT_ENV];
  if (fromEnv && String(fromEnv).trim()) {
    return String(fromEnv).trim();
  }
  return DEFAULT_PRINT_TIMEOUT;
}

function normalizeAddDirs(primaryCwd, extraAddDirs = []) {
  const dirs = [];
  const seen = new Set();
  for (const candidate of [primaryCwd, ...(Array.isArray(extraAddDirs) ? extraAddDirs : [])]) {
    if (!candidate || !String(candidate).trim()) {
      continue;
    }
    const resolved = path.resolve(primaryCwd || process.cwd(), String(candidate).trim());
    const key = process.platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) {
      continue;
    }
    seen.add(key);
    dirs.push(resolved);
  }
  return dirs;
}

function buildHeadlessArgs(prompt, options = {}) {
  const args = [];
  const useStdinStream = Boolean(options.useStdinStream);

  if (options.resumeSessionId) {
    args.push("--conversation", options.resumeSessionId);
  } else if (options.continueLast) {
    args.push("-c");
  }

  if (useStdinStream) {
    args.push("--input-format", "stream-json");
  } else {
    args.push("-p", prompt);
  }

  // Spawning with `cwd` is not enough: headless agy then has no active
  // workspace and its file tools fall back to ~/.gemini/antigravity-cli.
  // Every run must name the primary directory plus any caller-supplied extra
  // directories with repeatable `--add-dir`.
  for (const dir of normalizeAddDirs(options.cwd, options.addDirs)) {
    args.push("--add-dir", dir);
  }

  // Default to stream-json so conversation_id is captured immediately from the
  // `init` event and live tool/step progress streams into job logs while still
  // delivering the full final envelope in the `result` event.
  // Note: `--input-format stream-json` strictly requires `--output-format stream-json`.
  const outputFormat = useStdinStream || options.outputFormat !== "json" ? "stream-json" : "json";
  args.push("--output-format", outputFormat);

  if (options.jsonSchema) {
    const schemaText =
      typeof options.jsonSchema === "string" ? options.jsonSchema : JSON.stringify(options.jsonSchema);
    args.push("--json-schema", schemaText);
  }
  if (options.model) {
    args.push("--model", options.model);
  }
  if (options.effort) {
    args.push("--effort", options.effort);
  }
  if (options.agent) {
    args.push("--agent", options.agent);
  }
  if (options.project) {
    args.push("--project", options.project);
  }
  if (options.remoteAgent) {
    args.push("--remote-agent");
  }
  if (options.readOnly) {
    args.push("--mode", "plan", "--sandbox");
    if (options.hardReadOnly !== false) {
      // Ephemeral per-session deny rules (never written to disk; verified on agy 1.5+).
      // Hard-blocks file writes even when global settings specify toolPermission=always-proceed.
      args.push("--settings", JSON.stringify(READ_ONLY_SETTINGS));
    }
  }
  if (options.write) {
    // Headless runs have no user to click Approve, so a write run must
    // auto-approve every tool call. The run kind, not the prompt, is the
    // safety boundary.
    args.push("--dangerously-skip-permissions");
  }

  args.push("--print-timeout", resolvePrintTimeout(options));

  return args;
}

const EDIT_TOOLS = new Set([
  "write_file",
  "write_to_file",
  "edit_file",
  "replace_file_content",
  "multi_replace_file_content",
  "sed_file",
  "notebook_edit",
  "generate_image"
]);

const VERIFY_COMMAND_PATTERN =
  /\b(test|tests|lint|build|typecheck|type-check|check|verify|validate|pytest|jest|vitest|cargo test|npm test|pnpm test|yarn test|go test|tsc|eslint|ruff)\b/i;

function summarizeToolStep(stepUpdate, isReview) {
  const toolName = String(stepUpdate?.tool_name ?? stepUpdate?.tool_info?.name ?? "").trim();
  if (!toolName) {
    return null;
  }
  const params = stepUpdate?.tool_info?.parameters ?? {};
  const rawTarget =
    params.CommandLine ??
    params.command ??
    params.Path ??
    params.TargetFile ??
    params.SearchPath ??
    params.DirectoryPath ??
    params.Query ??
    params.query ??
    params.Url ??
    "";
  const target = String(rawTarget).replace(/\s+/g, " ").trim();
  const clipped = target.length > 80 ? `${target.slice(0, 77)}...` : target;

  let phase = isReview ? "reviewing" : "investigating";
  let message = clipped ? `Running tool: ${toolName} (${clipped})` : `Running tool: ${toolName}`;

  if (toolName === "run_command") {
    phase = VERIFY_COMMAND_PATTERN.test(target) ? "verifying" : isReview ? "reviewing" : "investigating";
    message = clipped ? `Running command: ${clipped}` : "Running command.";
  } else if (EDIT_TOOLS.has(toolName)) {
    phase = "editing";
  }

  return { message, phase };
}

function parseEnvelope(stdout) {
  // Scan NDJSON / JSON lines from the end so both `--output-format stream-json`
  // (`{"event":"result","result":{...}}`) and plain `--output-format json` work.
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        continue;
      }
      if (parsed.event === "result" && parsed.result && typeof parsed.result === "object") {
        return parsed.result;
      }
      if (
        Object.prototype.hasOwnProperty.call(parsed, "status") &&
        (Object.prototype.hasOwnProperty.call(parsed, "response") ||
          Object.prototype.hasOwnProperty.call(parsed, "conversation_id"))
      ) {
        return parsed;
      }
    } catch {
    }
  }
  return null;
}

function isUnsupportedSettingsFlagError(status, stderr) {
  return status === 2 && /flag.*not defined.*settings|unknown flag.*settings/i.test(String(stderr ?? ""));
}

export function runHeadlessAgent(cwd, options = {}) {
  const binary = options.binary ?? resolveAgyBinary(options.env ?? process.env);
  const basePrompt = String(options.prompt ?? "").trim() || options.defaultPrompt || "";
  if (!basePrompt) {
    return Promise.reject(new Error("A prompt is required for this Antigravity run."));
  }

  const prompt = options.readOnly
    ? `${READ_ONLY_PREAMBLE}\n\n${basePrompt}\n\n${DIRECT_ANSWER_SUFFIX}`
    : basePrompt;
  const requestedSessionId = options.resumeSessionId ?? null;

  // The directory named by --add-dir and the directory the child runs in must be the same one.
  const resolvedCwd = path.resolve(options.cwd ?? cwd);
  const maxArgvChars =
    Number.isFinite(Number(options.maxArgvPromptChars)) && Number(options.maxArgvPromptChars) > 0
      ? Number(options.maxArgvPromptChars)
      : MAX_ARGV_PROMPT_CHARS;
  const useStdinStream = Boolean(options.useStdinStream) || prompt.length > maxArgvChars;
  const args = buildHeadlessArgs(prompt, {
    ...options,
    cwd: resolvedCwd,
    useStdinStream
  });

  const platform = options.platform ?? process.platform;
  const detached = options.detached ?? platform !== "win32";

  // A `.mjs`/`.cjs`/`.js` binary is launched as `node <script>`; anything else is spawned
  // directly. `args` and `binary` in the result stay the agy-level argv either way.
  const { command, prefixArgs, shell } = resolveAgyCommand(options.env ?? process.env, binary, platform);

  if (shell === true) {
    // resolveAgyCommand only asks for a shell when the binary is a `.cmd`/`.bat` shim, which
    // nothing can start without one. Under `shell: true` Node hands the argv to the command
    // processor as one string, so the prompt — a whole diff for review and critique, arbitrary
    // user text for delegate — would be parsed by cmd.exe: `&`, `|`, `>`, `^`, `%VAR%` and
    // newlines are interpreted instead of passed through. Repository content is not something
    // to run through a shell, so a real run refuses the shim; the fixed-argv probes
    // (`--version`, `models`) may still use it.
    return Promise.reject(
      new Error("AGY_BINARY must point at the real agy executable, not a .cmd/.bat shim")
    );
  }

  return new Promise((resolve, reject) => {
    // shell: false always — see the refusal above. Prompts carry quotes, `$`,
    // backticks, `%` and newlines, and the real agy is an executable everywhere,
    // so the shell is never in the path of a real run.
    const child = spawn(command, [...prefixArgs, ...args], {
      cwd: resolvedCwd,
      env: options.env ?? process.env,
      stdio: [useStdinStream ? "pipe" : "ignore", "pipe", "pipe"],
      detached,
      shell: shell ?? false,
      windowsHide: true
    });

    if (useStdinStream && child.stdin) {
      // Ignore EPIPE when the child exits early (e.g. unsupported flag retry or auth error).
      child.stdin.on("error", () => {});
      const streamPayload = JSON.stringify({
        event: "user",
        message: { content: prompt }
      });
      child.stdin.end(`${streamPayload}\n`, "utf8");
    }

    const agentPid = child.pid ?? null;
    // Initial spawn event has no threadId yet; in stream-json mode the `init`
    // event reports conversation_id shortly after launch.
    emitProgress(options.onProgress, `Running agy (${binary}).`, "starting", {
      agentPid,
      pid: agentPid
    });

    let stdout = "";
    let stderr = "";
    let lineBuffer = "";
    let streamedEnvelope = null;
    let streamedThreadId = null;
    const seenToolSteps = new Set();
    const isReview = Boolean(options.reviewMode);

    function handleStreamLine(rawLine) {
      const line = rawLine.trim();
      if (!line.startsWith("{")) {
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        return;
      }
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        return;
      }

      if (parsed.event === "init") {
        const initId =
          typeof parsed.conversation_id === "string" && parsed.conversation_id.trim()
            ? parsed.conversation_id.trim()
            : null;
        if (initId && initId !== streamedThreadId) {
          streamedThreadId = initId;
          // Never adopt a mismatched conversation_id during resume; close() will fail the run.
          const safeThreadId = requestedSessionId && initId !== requestedSessionId ? null : initId;
          if (safeThreadId) {
            emitProgress(
              options.onProgress,
              `Session ready (${safeThreadId}).`,
              isReview ? "reviewing" : "running",
              { threadId: safeThreadId, agentPid }
            );
          }
        }
        return;
      }

      if (parsed.event === "step_update" && parsed.step_update) {
        const update = parsed.step_update;
        const stepId =
          typeof update.conversation_id === "string" && update.conversation_id.trim()
            ? update.conversation_id.trim()
            : null;
        if (stepId && !streamedThreadId) {
          streamedThreadId = stepId;
          const safeThreadId = requestedSessionId && stepId !== requestedSessionId ? null : stepId;
          if (safeThreadId) {
            emitProgress(
              options.onProgress,
              `Session ready (${safeThreadId}).`,
              isReview ? "reviewing" : "running",
              { threadId: safeThreadId, agentPid }
            );
          }
        }
        if (update.step_type === "tool" && update.state === "ACTIVE") {
          const stepKey = `${update.step_index ?? ""}:${update.tool_name ?? ""}`;
          if (!seenToolSteps.has(stepKey)) {
            seenToolSteps.add(stepKey);
            const summary = summarizeToolStep(update, isReview);
            if (summary) {
              const safeThreadId =
                requestedSessionId && streamedThreadId && streamedThreadId !== requestedSessionId
                  ? null
                  : streamedThreadId;
              emitProgress(options.onProgress, summary.message, summary.phase, {
                threadId: safeThreadId,
                agentPid
              });
            }
          }
        }
        return;
      }

      if (parsed.event === "result" && parsed.result && typeof parsed.result === "object") {
        streamedEnvelope = parsed.result;
      }
    }

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      lineBuffer += chunk;
      const parts = lineBuffer.split(/\r?\n/);
      lineBuffer = parts.pop() ?? "";
      for (const part of parts) {
        handleStreamLine(part);
      }
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code, signal) => {
      if (lineBuffer.trim()) {
        handleStreamLine(lineBuffer);
      }

      const exitStatus = code ?? (signal ? 1 : 0);
      // Graceful fallback for older agy builds that predate `--settings`.
      if (options.readOnly && options.hardReadOnly !== false && isUnsupportedSettingsFlagError(exitStatus, stderr)) {
        runHeadlessAgent(cwd, { ...options, hardReadOnly: false }).then(resolve, reject);
        return;
      }

      const envelope = streamedEnvelope ?? parseEnvelope(stdout);
      let status = exitStatus;
      let stderrText = stderr;
      let threadId =
        (envelope && typeof envelope.conversation_id === "string" && envelope.conversation_id.trim()
          ? envelope.conversation_id.trim()
          : null) ?? streamedThreadId;

      // A failed run still prints an envelope on stdout and leaves stderr
      // empty, so the envelope status is as authoritative as the exit code.
      if (envelope && envelope.status !== "SUCCESS" && status === 0) {
        status = 1;
      }
      if (envelope && envelope.error && !stderrText.trim()) {
        stderrText = String(envelope.error);
      }

      // An unknown --conversation id does not fail: agy warns on stderr and
      // starts a NEW conversation. Never record that id as the resumed thread.
      if (requestedSessionId && threadId && threadId !== requestedSessionId) {
        status = status === 0 ? 1 : status;
        stderrText = `Conversation ${requestedSessionId} was not found; agy started ${threadId} instead.`;
        threadId = null;
      }

      const finalMessage = envelope ? String(envelope.response ?? "").trim() : stdout.trim();

      emitProgress(
        options.onProgress,
        status === 0 ? "Antigravity finished." : `Antigravity exited with status ${status}.`,
        status === 0 ? "finalizing" : "failed",
        { threadId, agentPid }
      );
      resolve({
        status,
        signal,
        stdout,
        stderr: stderrText,
        sessionId: threadId,
        threadId,
        agentPid,
        finalMessage,
        structuredOutput: envelope?.structured_output ?? null,
        usage: envelope?.usage ?? null,
        durationSeconds: envelope?.duration_seconds ?? null,
        envelope,
        args,
        binary
      });
    });
  });
}

function buildTransferPrompt(sourceLabel) {
  if (!sourceLabel || sourceLabel === "Claude Code") {
    return TRANSFER_PROMPT;
  }
  return [
    `This is a Markdown transcript/context handoff from a ${sourceLabel} session.`,
    "Read it so you have the full context when the user resumes this conversation in Antigravity.",
    "Do not make any file changes or run commands. Reply with one short paragraph confirming you have the context and naming the current task or state."
  ].join(" ");
}

/**
 * agy has no native session import, so "import" transfers the visible session
 * or context instead: a Markdown digest is replayed as the first prompt of a
 * fresh, read-only Antigravity conversation the user can then resume.
 */
export async function runTransfer(cwd, options = {}) {
  const sourcePath = options.sourcePath ?? null;
  const sourceLabel = options.sourceLabel ?? "Claude Code";
  let digest = typeof options.digest === "string" ? options.digest.trim() : "";

  if (!digest) {
    if (!sourcePath) {
      throw new Error("A session transcript path or context text is required to transfer the session.");
    }
    digest = buildTranscriptDigest(fs.readFileSync(sourcePath, "utf8"), {
      maxChars: options.maxChars,
      includeTools: Boolean(options.includeTools)
    });
    if (!digest) {
      throw new Error(`No ${sourceLabel} user or assistant messages were found in ${sourcePath}.`);
    }
  }

  emitProgress(
    options.onProgress,
    `Transferring the ${sourceLabel} context into an Antigravity conversation.`,
    "transferring"
  );

  const result = await runHeadlessAgent(cwd, {
    prompt: `${buildTransferPrompt(sourceLabel)}\n\n${digest}`,
    readOnly: true,
    binary: options.binary,
    env: options.env,
    model: options.model,
    effort: options.effort,
    project: options.project,
    addDirs: options.addDirs,
    onProgress: options.onProgress
  });

  if (result.status !== 0) {
    const detail = (result.stderr || result.finalMessage || `exit ${result.status}`).trim();
    throw new Error(detail || "agy transfer failed");
  }

  emitProgress(
    options.onProgress,
    result.threadId ? `Transferred into conversation ${result.threadId}.` : "Transfer completed.",
    "completed",
    { threadId: result.threadId }
  );

  return {
    status: result.status,
    stdout: result.stdout,
    stderr: result.stderr,
    sessionId: result.sessionId,
    threadId: result.threadId,
    summary: result.finalMessage,
    resumeCommand: result.threadId ? `agy --conversation ${result.threadId}` : null
  };
}

export function parseStructuredOutput(rawOutput, fallback = {}) {
  if (!rawOutput) {
    return {
      ...fallback,
      parsed: null,
      parseError: fallback.failureMessage ?? "Antigravity did not return a final structured message.",
      rawOutput: rawOutput ?? ""
    };
  }

  const text = String(rawOutput).trim();

  try {
    return {
      ...fallback,
      parsed: JSON.parse(text),
      parseError: null,
      rawOutput: text
    };
  } catch {
  }

  const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced) {
    try {
      return {
        ...fallback,
        parsed: JSON.parse(fenced[1].trim()),
        parseError: null,
        rawOutput: text
      };
    } catch (error) {
      return {
        ...fallback,
        parsed: null,
        parseError: error.message,
        rawOutput: text
      };
    }
  }

  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start !== -1 && end > start) {
    try {
      return {
        ...fallback,
        parsed: JSON.parse(text.slice(start, end + 1)),
        parseError: null,
        rawOutput: text
      };
    } catch (error) {
      return {
        ...fallback,
        parsed: null,
        parseError: error.message,
        rawOutput: text
      };
    }
  }

  return {
    ...fallback,
    parsed: null,
    parseError: "Could not parse structured JSON from Antigravity output.",
    rawOutput: text
  };
}

export function readOutputSchema(schemaPath) {
  return readJsonFile(schemaPath);
}

export function schemaInstructionsFromPath(schemaPath) {
  if (!schemaPath || !fs.existsSync(schemaPath)) {
    return "";
  }
  const schema = readJsonFile(schemaPath);
  return [
    "Return only valid JSON matching this schema:",
    "```json",
    JSON.stringify(schema, null, 2),
    "```"
  ].join("\n");
}

export function buildReviewPrompt({ targetLabel, focusText, collectionGuidance, reviewInput, schemaInstructions = "" }) {
  const parts = [
    "You are performing a careful code review of the repository changes described below.",
    `Target: ${targetLabel}`,
    focusText ? `User focus: ${focusText}` : "User focus: none",
    "",
    "Rules:",
    "- Review only; do not modify files.",
    "- Prefer material findings over style nits.",
    "- Ground every finding in the provided context or read-only inspection.",
    collectionGuidance || "Use the repository context below as primary evidence.",
    "",
    reviewInput || "(no context)",
    schemaInstructions ? `\n${schemaInstructions}` : ""
  ];
  return parts.filter((line) => line !== undefined).join("\n");
}
