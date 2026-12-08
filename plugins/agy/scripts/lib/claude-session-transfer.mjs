import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureAbsolutePath } from "./fs.mjs";

export const TRANSCRIPT_PATH_ENV = "AGY_CC_TRANSCRIPT_PATH";
const DEFAULT_TRANSCRIPT_DIGEST_MAX_CHARS = 120000;
const TRUNCATION_MARKER = "[... earlier turns omitted ...]";
const MAX_TOOL_INPUT_CHARS = 500;
const MAX_TOOL_RESULT_CHARS = 800;

// Claude Code stores transcripts under its config directory, which is
// `~/.claude` by default but is relocated by CLAUDE_CONFIG_DIR. Resolve it on
// every call so the value is not frozen at module load.
export function resolveClaudeProjectsDir(env = process.env) {
  const configDir = env?.CLAUDE_CONFIG_DIR;
  const base = configDir && String(configDir).trim() ? String(configDir).trim() : path.join(os.homedir(), ".claude");
  return path.join(base, "projects");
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

export function resolveClaudeSessionPath(cwd, options = {}) {
  const env = options.env ?? process.env;
  const requestedPath = options.source || env[TRANSCRIPT_PATH_ENV];
  if (!requestedPath) {
    throw new Error("Could not identify the current Claude transcript. Retry with --source <path-to-claude-jsonl>.");
  }

  const claudeProjectsDir = resolveClaudeProjectsDir(env);
  const sourcePath = resolveUserPath(cwd, requestedPath);
  if (path.extname(sourcePath) !== ".jsonl") {
    throw new Error(`Claude session source must be a JSONL file: ${sourcePath}`);
  }

  let source;
  let projects;
  try {
    source = fs.realpathSync(sourcePath);
    projects = fs.realpathSync(claudeProjectsDir);
  } catch {
    throw new Error(`Claude session file not found: ${sourcePath}`);
  }
  const relative = path.relative(projects, source);
  if (relative === "" || relative === ".." || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error(`Antigravity can transfer Claude sessions only from ${claudeProjectsDir}: ${source}`);
  }
  return source;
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

function formatToolInput(input) {
  if (input == null) {
    return "";
  }
  if (typeof input === "string") {
    return truncateInline(input, MAX_TOOL_INPUT_CHARS);
  }
  if (typeof input === "object" && !Array.isArray(input) && Object.keys(input).length === 0) {
    return "";
  }
  try {
    return truncateInline(JSON.stringify(input), MAX_TOOL_INPUT_CHARS);
  } catch {
    return "";
  }
}

function extractToolResultText(content) {
  if (typeof content === "string") {
    return truncateInline(content, MAX_TOOL_RESULT_CHARS);
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts = [];
  for (const item of content) {
    if (typeof item === "string" && item.trim()) {
      parts.push(item.trim());
    } else if (item && typeof item === "object" && typeof item.text === "string" && item.text.trim()) {
      parts.push(item.text.trim());
    }
  }
  return truncateInline(parts.join(" "), MAX_TOOL_RESULT_CHARS);
}

// Tool calls and their results are not replayable in another CLI. By default the
// digest keeps only what a human saw plus a one-line marker per tool call; when
// `includeTools` is true, compact tool arguments and bounded tool outputs are
// included as well.
function collectMessageText(content, options = {}) {
  const includeTools = Boolean(options.includeTools);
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
    if (block.type === "text" && typeof block.text === "string" && block.text.trim()) {
      parts.push(block.text.trim());
      continue;
    }
    if (block.type === "tool_use") {
      const toolName = typeof block.name === "string" && block.name.trim() ? block.name.trim() : "unknown";
      if (includeTools) {
        const inputText = formatToolInput(block.input);
        parts.push(inputText ? `[tool: ${toolName} input=${inputText}]` : `[tool: ${toolName}]`);
      } else {
        parts.push(`[tool: ${toolName}]`);
      }
      continue;
    }
    if (includeTools && block.type === "tool_result") {
      const resultText = extractToolResultText(block.content);
      const label = block.is_error ? "tool_result (error)" : "tool_result";
      parts.push(resultText ? `[${label}: ${resultText}]` : `[${label}]`);
    }
  }
  return parts.join("\n\n").trim();
}

/**
 * Render a Claude Code JSONL transcript as a Markdown digest of the visible
 * conversation. Pure function: no filesystem, no environment.
 */
export function buildTranscriptDigest(jsonlText, options = {}) {
  const requestedMax = Number(options.maxChars);
  const maxChars =
    Number.isFinite(requestedMax) && requestedMax > 0
      ? Math.floor(requestedMax)
      : DEFAULT_TRANSCRIPT_DIGEST_MAX_CHARS;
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

    const role = entry?.message?.role ?? entry?.role ?? entry?.type;
    if (role !== "user" && role !== "assistant") {
      continue;
    }

    const body = collectMessageText(entry?.message?.content ?? entry?.content, { includeTools });
    if (!body) {
      continue;
    }

    sections.push(`## ${role === "user" ? "User" : "Assistant"}\n\n${body}`);
  }

  if (sections.length === 0) {
    return "";
  }

  const full = sections.join("\n\n");
  if (full.length <= maxChars) {
    return full;
  }

  // Truncate from the front: the tail of a session is the part worth carrying
  // over, and whole turns are kept so the Markdown stays well formed.
  const budget = Math.max(0, maxChars - TRUNCATION_MARKER.length - 2);
  const kept = [];
  let used = 0;
  for (let index = sections.length - 1; index >= 0; index -= 1) {
    const cost = kept.length === 0 ? sections[index].length : sections[index].length + 2;
    if (used + cost > budget) {
      break;
    }
    used += cost;
    kept.unshift(sections[index]);
  }
  if (kept.length === 0) {
    kept.push(sections[sections.length - 1].slice(-budget));
  }

  return `${TRUNCATION_MARKER}\n\n${kept.join("\n\n")}`;
}
