import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildTranscriptDigest as buildClaudeTranscriptDigest,
  resolveClaudeProjectsDir,
  resolveClaudeSessionPath,
  TRANSCRIPT_PATH_ENV
} from "./claude-session-transfer.mjs";
import { ensureAbsolutePath } from "./fs.mjs";

const DEFAULT_DIGEST_MAX_CHARS = 120000;
const TRUNCATION_MARKER = "[... earlier turns omitted ...]";
const MAX_TOOL_ARGS_CHARS = 500;
const MAX_TOOL_OUTPUT_CHARS = 800;

export const SUPPORTED_IMPORT_FROM = Object.freeze([
  "auto",
  "claude",
  "codex",
  "grok",
  "cursor",
  "file",
  "text"
]);

const SOURCE_LABELS = Object.freeze({
  claude: "Claude Code",
  codex: "Codex",
  grok: "Grok Build",
  cursor: "Cursor",
  file: "external agent",
  text: "external agent"
});

const CODEX_BOILERPLATE_PREFIXES = [
  "# AGENTS.md instructions for",
  "<skills_instructions>",
  "<environment_context>",
  "<multi_agent_role>",
  "<collaboration_mode>",
  "<permissions instructions>"
];

function normalizePathForCompare(value) {
  const resolved = path.resolve(String(value ?? ""));
  return process.platform === "win32" ? resolved.toLowerCase() : resolved;
}

function resolveUserPath(cwd, value) {
  if (value === "~") {
    return os.homedir();
  }
  const text = String(value);
  if (text.startsWith("~/") || text.startsWith("~\\")) {
    return path.join(os.homedir(), text.slice(2));
  }
  return ensureAbsolutePath(cwd, value);
}

function isWithinDirectory(rootDir, targetPath) {
  let realRoot;
  let realTarget;
  try {
    realRoot = fs.realpathSync(rootDir);
    realTarget = fs.realpathSync(targetPath);
  } catch {
    return false;
  }
  const relative = path.relative(realRoot, realTarget);
  return relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

export function resolveCodexSessionsDir(env = process.env) {
  const codexHome = env?.CODEX_HOME;
  const base = codexHome && String(codexHome).trim() ? String(codexHome).trim() : path.join(os.homedir(), ".codex");
  return path.join(base, "sessions");
}

export function resolveGrokSessionsDir(env = process.env) {
  const grokHome = env?.GROK_HOME;
  const base = grokHome && String(grokHome).trim() ? String(grokHome).trim() : path.join(os.homedir(), ".grok");
  return path.join(base, "sessions");
}

export function resolveCursorDirs(env = process.env) {
  const dirs = [];
  const custom = env?.CURSOR_CONFIG_DIR;
  if (custom && String(custom).trim()) {
    dirs.push(String(custom).trim());
  }
  dirs.push(path.join(os.homedir(), ".cursor"));
  if (process.platform === "win32" && env?.APPDATA) {
    dirs.push(path.join(env.APPDATA, "Cursor"));
  } else if (process.platform === "darwin") {
    dirs.push(path.join(os.homedir(), "Library", "Application Support", "Cursor"));
  } else {
    dirs.push(path.join(os.homedir(), ".config", "Cursor"));
  }
  return dirs;
}

export function normalizeImportFrom(value) {
  if (!value) {
    return "auto";
  }
  const normalized = String(value).trim().toLowerCase();
  if (normalized === "claude-code" || normalized === "cc") {
    return "claude";
  }
  if (normalized === "grok-build") {
    return "grok";
  }
  if (normalized === "markdown" || normalized === "md") {
    return "file";
  }
  if (normalized === "stdin" || normalized === "context") {
    return "text";
  }
  if (!SUPPORTED_IMPORT_FROM.includes(normalized)) {
    throw new Error(
      `Unsupported --from value "${value}". Expected one of: ${SUPPORTED_IMPORT_FROM.join(", ")}.`
    );
  }
  return normalized;
}

function truncateDigest(text, maxCharsInput) {
  const requestedMax = Number(maxCharsInput);
  const maxChars =
    Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.floor(requestedMax)
      : DEFAULT_DIGEST_MAX_CHARS;

  const trimmed = String(text ?? "").trim();
  if (!trimmed) {
    return "";
  }
  if (trimmed.length <= maxChars) {
    return trimmed;
  }
  const marker = `${TRUNCATION_MARKER}\n\n`;
  const budget = Math.max(0, maxChars - marker.length);
  return `${marker}${trimmed.slice(trimmed.length - budget)}`;
}

function collectCodexText(content) {
  if (typeof content === "string") {
    return content.trim();
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") {
      continue;
    }
    if (
      (block.type === "input_text" || block.type === "output_text" || block.type === "text") &&
      typeof block.text === "string" &&
      block.text.trim()
    ) {
      parts.push(block.text.trim());
    }
  }
  return parts.join("\n\n").trim();
}

function isCodexBoilerplate(text) {
  const trimmed = String(text ?? "").trim();
  return CODEX_BOILERPLATE_PREFIXES.some((prefix) => trimmed.startsWith(prefix));
}

function truncateInline(value, maxChars) {
  const normalized = String(value ?? "").replace(/\s+/g, " ").trim();
  if (!normalized) {
    return "";
  }
  if (normalized.length <= maxChars) {
    return normalized;
  }
  return `${normalized.slice(0, Math.max(0, maxChars - 3))}...`;
}

function serializeToolField(value, maxChars) {
  if (value == null) {
    return "";
  }
  if (typeof value === "string") {
    return truncateInline(value, maxChars);
  }
  try {
    return truncateInline(JSON.stringify(value), maxChars);
  } catch {
    return "";
  }
}

export function buildCodexTranscriptDigest(jsonlText, options = {}) {
  const includeTools = Boolean(options.includeTools);
  const sections = [];
  for (const line of String(jsonlText ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (entry?.type !== "response_item" || !entry?.payload || typeof entry.payload !== "object") {
      continue;
    }
    const payload = entry.payload;
    if (payload.type === "message" && (payload.role === "user" || payload.role === "assistant")) {
      const body = collectCodexText(payload.content);
      if (!body || (payload.role === "user" && isCodexBoilerplate(body))) {
        continue;
      }
      sections.push(`## ${payload.role === "user" ? "User" : "Assistant"}\n\n${body}`);
      continue;
    }
    if (payload.type === "function_call" || payload.type === "custom_tool_call") {
      const toolName = typeof payload.name === "string" && payload.name.trim() ? payload.name.trim() : "unknown";
      if (includeTools) {
        const argsText = serializeToolField(payload.arguments ?? payload.input, MAX_TOOL_ARGS_CHARS);
        sections.push(`## Assistant\n\n${argsText ? `[tool: ${toolName} input=${argsText}]` : `[tool: ${toolName}]`}`);
      } else {
        sections.push(`## Assistant\n\n[tool: ${toolName}]`);
      }
      continue;
    }
    if (includeTools && (payload.type === "function_call_output" || payload.type === "custom_tool_call_output")) {
      const outText = serializeToolField(payload.output, MAX_TOOL_OUTPUT_CHARS);
      if (outText) {
        sections.push(`## Tool Output\n\n[tool_result: ${outText}]`);
      }
    }
  }
  return truncateDigest(sections.join("\n\n"), options.maxChars);
}

function stripSystemReminders(text) {
  return String(text ?? "")
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, "")
    .trim();
}

function extractGrokUserText(content) {
  let raw = "";
  if (typeof content === "string") {
    raw = stripSystemReminders(content);
  } else if (Array.isArray(content)) {
    const parts = [];
    for (const block of content) {
      if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
        const cleaned = stripSystemReminders(block.text);
        if (cleaned) {
          parts.push(cleaned);
        }
      }
    }
    raw = parts.join("\n\n").trim();
  }
  if (!raw) {
    return "";
  }
  const queryMatch = raw.match(/<user_query>([\s\S]*?)<\/user_query>/i);
  return queryMatch ? queryMatch[1].trim() : raw;
}

export function buildGrokTranscriptDigest(jsonlText, options = {}) {
  const includeTools = Boolean(options.includeTools);
  const sections = [];
  for (const line of String(jsonlText ?? "").split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let entry;
    try {
      entry = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (entry?.type === "user") {
      const body = extractGrokUserText(entry.content);
      if (body) {
        sections.push(`## User\n\n${body}`);
      }
      continue;
    }
    if (entry?.type === "assistant") {
      const parts = [];
      if (typeof entry.content === "string" && entry.content.trim()) {
        parts.push(entry.content.trim());
      } else if (Array.isArray(entry.content)) {
        for (const block of entry.content) {
          if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string" && block.text.trim()) {
            parts.push(block.text.trim());
          }
        }
      }
      if (Array.isArray(entry.tool_calls)) {
        for (const call of entry.tool_calls) {
          const toolName = typeof call?.name === "string" && call.name.trim() ? call.name.trim() : "unknown";
          if (includeTools) {
            const argsText = serializeToolField(call?.arguments ?? call?.input, MAX_TOOL_ARGS_CHARS);
            parts.push(argsText ? `[tool: ${toolName} input=${argsText}]` : `[tool: ${toolName}]`);
          } else {
            parts.push(`[tool: ${toolName}]`);
          }
        }
      }
      if (parts.length > 0) {
        sections.push(`## Assistant\n\n${parts.join("\n\n")}`);
      }
      continue;
    }
    if (includeTools && entry?.type === "tool_result") {
      const outText = serializeToolField(entry.content ?? entry.output ?? entry.result, MAX_TOOL_OUTPUT_CHARS);
      if (outText) {
        const label =
          typeof entry.tool_name === "string" && entry.tool_name.trim()
            ? `tool_result (${entry.tool_name.trim()})`
            : "tool_result";
        sections.push(`## Tool Output\n\n[${label}: ${outText}]`);
      }
    }
  }
  return truncateDigest(sections.join("\n\n"), options.maxChars);
}

export function buildPlainContextDigest(text, options = {}) {
  return truncateDigest(text, options.maxChars);
}

function walkFiles(dir, predicate, maxDepth = 5, depth = 0, out = []) {
  if (depth > maxDepth || !fs.existsSync(dir)) {
    return out;
  }
  let entries;
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return out;
  }
  for (const entry of entries) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, predicate, maxDepth, depth + 1, out);
    } else if (entry.isFile() && predicate(full, entry.name)) {
      try {
        const stat = fs.statSync(full);
        out.push({ path: full, mtimeMs: stat.mtimeMs, size: stat.size });
      } catch {
      }
    }
  }
  return out;
}

function readHeadUtf8(filePath, maxBytes = 8192) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buffer = Buffer.alloc(maxBytes);
    const bytesRead = fs.readSync(fd, buffer, 0, maxBytes, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
      }
    }
  }
}

function extractCodexSessionCwd(filePath) {
  const head = readHeadUtf8(filePath, 16384);
  for (const line of head.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.type === "session_meta" && typeof parsed?.payload?.cwd === "string") {
        return parsed.payload.cwd;
      }
      if (parsed?.type === "response_item" && parsed?.payload?.role === "user") {
        const text = collectCodexText(parsed.payload.content);
        const match = text.match(/<cwd>([^<]+)<\/cwd>/i);
        if (match) {
          return match[1].trim();
        }
      }
    } catch {
    }
  }
  return null;
}

function findLatestCodexSession(cwd, env) {
  const root = resolveCodexSessionsDir(env);
  const files = walkFiles(root, (_full, name) => name.endsWith(".jsonl"), 5);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (files.length === 0) {
    return null;
  }
  const targetCwd = normalizePathForCompare(cwd);
  // Check the 25 most recent sessions for an exact workspace match before falling back.
  for (const file of files.slice(0, 25)) {
    const sessionCwd = extractCodexSessionCwd(file.path);
    if (sessionCwd && normalizePathForCompare(sessionCwd) === targetCwd) {
      return { path: file.path, mtimeMs: file.mtimeMs, matchedWorkspace: true };
    }
  }
  return { path: files[0].path, mtimeMs: files[0].mtimeMs, matchedWorkspace: false };
}

function findLatestGrokSession(cwd, env) {
  const root = resolveGrokSessionsDir(env);
  const files = walkFiles(root, (_full, name) => name === "chat_history.jsonl", 4);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (files.length === 0) {
    return null;
  }
  const targetCwd = normalizePathForCompare(cwd);
  for (const file of files) {
    const rel = path.relative(root, file.path);
    const firstSegment = rel.split(path.sep)[0] ?? "";
    try {
      const decoded = decodeURIComponent(firstSegment);
      if (decoded && normalizePathForCompare(decoded) === targetCwd) {
        return { path: file.path, mtimeMs: file.mtimeMs, matchedWorkspace: true };
      }
    } catch {
    }
  }
  return { path: files[0].path, mtimeMs: files[0].mtimeMs, matchedWorkspace: false };
}

function findLatestClaudeSession(cwd, env) {
  if (env?.[TRANSCRIPT_PATH_ENV]) {
    try {
      const resolved = resolveClaudeSessionPath(cwd, { env });
      const stat = fs.statSync(resolved);
      return { path: resolved, mtimeMs: stat.mtimeMs, matchedWorkspace: true, fromEnv: true };
    } catch {
    }
  }
  const root = resolveClaudeProjectsDir(env);
  const files = walkFiles(root, (_full, name) => name.endsWith(".jsonl"), 3);
  files.sort((a, b) => b.mtimeMs - a.mtimeMs);
  if (files.length === 0) {
    return null;
  }
  const targetCwd = normalizePathForCompare(cwd);
  for (const file of files.slice(0, 25)) {
    const head = readHeadUtf8(file.path, 4096);
    if (head.toLowerCase().includes(targetCwd.toLowerCase().replace(/\\/g, "\\\\")) || head.toLowerCase().includes(targetCwd.toLowerCase())) {
      return { path: file.path, mtimeMs: file.mtimeMs, matchedWorkspace: true, fromEnv: false };
    }
  }
  return { path: files[0].path, mtimeMs: files[0].mtimeMs, matchedWorkspace: false, fromEnv: false };
}

function detectJsonlKind(filePath) {
  const head = readHeadUtf8(filePath, 8192);
  if (path.basename(filePath) === "chat_history.jsonl" || /<user_query>/.test(head)) {
    return "grok";
  }
  for (const line of head.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(trimmed);
      if (parsed?.type === "session_meta" || parsed?.type === "response_item") {
        return "codex";
      }
      if (parsed?.type === "system" && typeof parsed?.content === "string" && /grok/i.test(parsed.content)) {
        return "grok";
      }
      if (parsed?.message?.role === "user" || parsed?.message?.role === "assistant") {
        return "claude";
      }
    } catch {
    }
  }
  return "claude";
}

const MAX_TRANSCRIPT_READ_BYTES = 16 * 1024 * 1024;

function readBoundedTailText(filePath, maxBytes = MAX_TRANSCRIPT_READ_BYTES) {
  const stat = fs.statSync(filePath);
  if (stat.size <= maxBytes) {
    return fs.readFileSync(filePath, "utf8");
  }
  const fd = fs.openSync(filePath, "r");
  try {
    const buffer = Buffer.alloc(maxBytes);
    fs.readSync(fd, buffer, 0, maxBytes, stat.size - maxBytes);
    const text = buffer.toString("utf8");
    // Drop the likely truncated first line when slicing into the middle of a JSONL file.
    const firstNewline = text.indexOf("\n");
    return firstNewline >= 0 ? text.slice(firstNewline + 1) : text;
  } finally {
    fs.closeSync(fd);
  }
}

function parseFileDigest(kind, filePath, options = {}) {
  const maxChars = options.maxChars;
  const includeTools = Boolean(options.includeTools);
  const digestOpts = { maxChars, includeTools };
  const raw = readBoundedTailText(filePath);
  const ext = path.extname(filePath).toLowerCase();
  if (ext !== ".jsonl") {
    return buildPlainContextDigest(raw, { maxChars });
  }
  if (kind === "codex") {
    return buildCodexTranscriptDigest(raw, digestOpts) || buildClaudeTranscriptDigest(raw, digestOpts);
  }
  if (kind === "grok") {
    return buildGrokTranscriptDigest(raw, digestOpts) || buildClaudeTranscriptDigest(raw, digestOpts);
  }
  if (kind === "claude") {
    return buildClaudeTranscriptDigest(raw, digestOpts);
  }
  const detected = detectJsonlKind(filePath);
  if (detected === "codex") {
    return buildCodexTranscriptDigest(raw, digestOpts);
  }
  if (detected === "grok") {
    return buildGrokTranscriptDigest(raw, digestOpts);
  }
  return buildClaudeTranscriptDigest(raw, digestOpts) || buildPlainContextDigest(raw, { maxChars });
}

function resolveContainedSource(cwd, sourceInput, fromKind, env) {
  const candidate = resolveUserPath(cwd, sourceInput);
  if (!fs.existsSync(candidate)) {
    throw new Error(`Session/context file not found: ${candidate}`);
  }
  const realCandidate = fs.realpathSync(candidate);

  if (fromKind === "claude") {
    const resolved = resolveClaudeSessionPath(cwd, { source: sourceInput, env });
    return { sourceKind: "claude", sourcePath: resolved };
  }
  if (fromKind === "codex") {
    const root = resolveCodexSessionsDir(env);
    if (path.extname(realCandidate).toLowerCase() !== ".jsonl") {
      throw new Error(`Codex session source must be a JSONL file: ${realCandidate}`);
    }
    if (!isWithinDirectory(root, realCandidate)) {
      throw new Error(`Antigravity can transfer Codex sessions only from ${root}: ${realCandidate}`);
    }
    return { sourceKind: "codex", sourcePath: realCandidate };
  }
  if (fromKind === "grok") {
    const root = resolveGrokSessionsDir(env);
    if (path.extname(realCandidate).toLowerCase() !== ".jsonl") {
      throw new Error(`Grok session source must be a JSONL file: ${realCandidate}`);
    }
    if (!isWithinDirectory(root, realCandidate)) {
      throw new Error(`Antigravity can transfer Grok sessions only from ${root}: ${realCandidate}`);
    }
    return { sourceKind: "grok", sourcePath: realCandidate };
  }
  if (fromKind === "cursor" || fromKind === "file") {
    const allowedRoots = [cwd, ...resolveCursorDirs(env)];
    if (!allowedRoots.some((root) => isWithinDirectory(root, realCandidate))) {
      throw new Error(
        `Antigravity can transfer context files only from the current workspace (${path.resolve(cwd)}) or supported agent session directories: ${realCandidate}`
      );
    }
    return { sourceKind: fromKind, sourcePath: realCandidate };
  }

  // `--from auto --source <path>`: accept only files inside trusted session roots or the active workspace.
  const claudeRoot = resolveClaudeProjectsDir(env);
  if (isWithinDirectory(claudeRoot, realCandidate)) {
    const resolved = resolveClaudeSessionPath(cwd, { source: sourceInput, env });
    return { sourceKind: "claude", sourcePath: resolved };
  }
  if (isWithinDirectory(resolveCodexSessionsDir(env), realCandidate)) {
    return { sourceKind: "codex", sourcePath: realCandidate };
  }
  if (isWithinDirectory(resolveGrokSessionsDir(env), realCandidate)) {
    return { sourceKind: "grok", sourcePath: realCandidate };
  }
  if (resolveCursorDirs(env).some((root) => isWithinDirectory(root, realCandidate))) {
    return { sourceKind: "cursor", sourcePath: realCandidate };
  }
  if (isWithinDirectory(cwd, realCandidate)) {
    const detected = path.extname(realCandidate).toLowerCase() === ".jsonl" ? detectJsonlKind(realCandidate) : "file";
    return { sourceKind: detected, sourcePath: realCandidate };
  }

  throw new Error(
    `Antigravity can transfer sessions only from trusted agent session directories (${claudeRoot}, ${resolveCodexSessionsDir(env)}, ${resolveGrokSessionsDir(env)}) or the current workspace (${path.resolve(cwd)}): ${realCandidate}`
  );
}

/**
 * Resolve session transcript or inline context across Claude Code, Codex,
 * Grok Build, Cursor, workspace files, or inline/stdin text.
 */
export function resolveTransferSource(cwd, options = {}) {
  const env = options.env ?? process.env;
  const fromKind = normalizeImportFrom(options.from);
  const inlineContext = String(options.context ?? "").trim();
  const digestOptions = {
    maxChars: options.maxChars,
    includeTools: Boolean(options.includeTools)
  };

  if (inlineContext) {
    const digest = buildPlainContextDigest(inlineContext, { maxChars: options.maxChars });
    const effectiveKind = fromKind === "auto" ? "text" : fromKind;
    return {
      sourceKind: effectiveKind,
      sourceLabel: SOURCE_LABELS[effectiveKind] ?? "external agent",
      sourcePath: null,
      sessionId: null,
      digest
    };
  }

  if (options.source) {
    const { sourceKind, sourcePath } = resolveContainedSource(cwd, options.source, fromKind, env);
    const digest = parseFileDigest(sourceKind, sourcePath, digestOptions);
    if (!digest) {
      throw new Error(`No transferable messages or context were found in ${sourcePath}.`);
    }
    return {
      sourceKind,
      sourceLabel: SOURCE_LABELS[sourceKind] ?? "external agent",
      sourcePath,
      sessionId: path.basename(sourcePath, path.extname(sourcePath)),
      digest
    };
  }

  if (fromKind === "text" || fromKind === "file" || fromKind === "cursor") {
    throw new Error(
      `Pass --context "<summary>" (or pipe context via stdin) or --source <path-inside-workspace> when using --from ${fromKind}.`
    );
  }

  if (fromKind === "claude") {
    const found = findLatestClaudeSession(cwd, env);
    if (!found) {
      throw new Error("Could not identify the current Claude transcript. Retry with --source <path-to-claude-jsonl>.");
    }
    const digest = parseFileDigest("claude", found.path, digestOptions);
    if (!digest) {
      throw new Error(`No Claude user or assistant messages were found in ${found.path}.`);
    }
    return {
      sourceKind: "claude",
      sourceLabel: SOURCE_LABELS.claude,
      sourcePath: found.path,
      sessionId: path.basename(found.path, ".jsonl"),
      digest
    };
  }

  if (fromKind === "codex") {
    const found = findLatestCodexSession(cwd, env);
    if (!found) {
      throw new Error(`No Codex session JSONL found under ${resolveCodexSessionsDir(env)}. Pass --source <path> or --context "<summary>".`);
    }
    const digest = parseFileDigest("codex", found.path, digestOptions);
    if (!digest) {
      throw new Error(`No Codex user or assistant messages were found in ${found.path}.`);
    }
    return {
      sourceKind: "codex",
      sourceLabel: SOURCE_LABELS.codex,
      sourcePath: found.path,
      sessionId: path.basename(found.path, ".jsonl"),
      digest
    };
  }

  if (fromKind === "grok") {
    const found = findLatestGrokSession(cwd, env);
    if (!found) {
      throw new Error(`No Grok session chat_history.jsonl found under ${resolveGrokSessionsDir(env)}. Pass --source <path> or --context "<summary>".`);
    }
    const digest = parseFileDigest("grok", found.path, digestOptions);
    if (!digest) {
      throw new Error(`No Grok user or assistant messages were found in ${found.path}.`);
    }
    return {
      sourceKind: "grok",
      sourceLabel: SOURCE_LABELS.grok,
      sourcePath: found.path,
      sessionId: path.basename(path.dirname(found.path)),
      digest
    };
  }

  // `--from auto` with no explicit source/context:
  // 1. Honor Claude Code's active hook env var immediately when present.
  if (env?.[TRANSCRIPT_PATH_ENV]) {
    const resolved = resolveClaudeSessionPath(cwd, { env });
    const digest = parseFileDigest("claude", resolved, digestOptions);
    if (!digest) {
      throw new Error(`No Claude user or assistant messages were found in ${resolved}.`);
    }
    return {
      sourceKind: "claude",
      sourceLabel: SOURCE_LABELS.claude,
      sourcePath: resolved,
      sessionId: path.basename(resolved, ".jsonl"),
      digest
    };
  }

  // 2. Otherwise inspect the latest workspace-matching session across Claude, Codex, and Grok.
  const candidates = [];
  for (const [kind, finder] of [
    ["claude", findLatestClaudeSession],
    ["codex", findLatestCodexSession],
    ["grok", findLatestGrokSession]
  ]) {
    const found = finder(cwd, env);
    if (found) {
      candidates.push({ kind, ...found });
    }
  }

  // Prefer workspace-matched sessions over unmatched ones, then newest modification time.
  candidates.sort((a, b) => {
    if (a.matchedWorkspace !== b.matchedWorkspace) {
      return a.matchedWorkspace ? -1 : 1;
    }
    return b.mtimeMs - a.mtimeMs;
  });

  for (const candidate of candidates) {
    const digest = parseFileDigest(candidate.kind, candidate.path, digestOptions);
    if (digest) {
      return {
        sourceKind: candidate.kind,
        sourceLabel: SOURCE_LABELS[candidate.kind] ?? candidate.kind,
        sourcePath: candidate.path,
        sessionId:
          candidate.kind === "grok"
            ? path.basename(path.dirname(candidate.path))
            : path.basename(candidate.path, ".jsonl"),
        digest
      };
    }
  }

  throw new Error(
    "Could not find a local session transcript to import. Retry with --from <claude|codex|grok|cursor|file|text>, --source <path>, --context \"<summary>\", or pipe context on stdin."
  );
}
