import fs from "node:fs";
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
const PRINT_TIMEOUT_ENV = "AGY_PRINT_TIMEOUT";
// agy's own default is 5m, which is far too short for a review of a large diff.
const DEFAULT_PRINT_TIMEOUT = "30m";
// In `--mode plan` agy answers almost any prompt with "I created an
// implementation plan, please approve" instead of the answer itself, so
// read-only runs have to say that the answer is the deliverable.
const READ_ONLY_PROMPT_SUFFIX =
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
 *   - bare name (the default `agy`): unchanged upstream behavior. `shell: null` means "keep the
 *     call site's own default" — runCommand resolves shims through `SHELL` or true on win32,
 *     while the headless spawn stays shell false.
 */
export function resolveAgyCommand(env = process.env, binaryOverride = null) {
  const binary = binaryOverride ?? resolveAgyBinary(env);
  if (/\.(mjs|cjs|js)$/i.test(binary)) {
    return { command: process.execPath, prefixArgs: [binary], shell: false };
  }
  if (path.isAbsolute(binary)) {
    return { command: binary, prefixArgs: [], shell: false };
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

  // `agy models` prints one model slug per line. Exit 0 plus at least one
  // non-empty line is the only available signal: the logged-out output could
  // not be observed without discarding the user's credentials.
  const stdout = (result.stdout || "").trim();
  const firstModel = firstLine(stdout);
  if (!firstModel) {
    return buildAuthStatus({
      available: true,
      loggedIn: false,
      detail: "agy models listed no models; not logged in or not ready",
      source: "models-probe"
    });
  }

  return buildAuthStatus({
    available: true,
    loggedIn: true,
    detail: `agy models succeeded (${firstModel})`,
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

function firstLine(text) {
  return String(text ?? "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .find(Boolean);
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

function buildHeadlessArgs(prompt, options = {}) {
  const args = [];

  if (options.resumeSessionId) {
    args.push("--conversation", options.resumeSessionId);
  } else if (options.continueLast) {
    args.push("-c");
  }

  args.push("-p", prompt);

  // Spawning with `cwd` is not enough: headless agy then has no active
  // workspace and its file tools fall back to ~/.gemini/antigravity-cli.
  // Every run must also name the directory with --add-dir.
  if (options.cwd) {
    args.push("--add-dir", options.cwd);
  }

  // Always json: it is the only output format that carries conversation_id.
  args.push("--output-format", "json");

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
  if (options.readOnly) {
    // Plan mode is the real read-only boundary: the agent writes a plan
    // artifact instead of touching files, even on a machine whose
    // toolPermission is always-proceed. --sandbox is a no-op on Windows but is
    // kept for POSIX terminal sandboxing.
    args.push("--mode", "plan", "--sandbox");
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

function parseEnvelope(stdout) {
  // In json mode agy prints exactly one JSON line on stdout, but scan the
  // lines from the end so a stray warning cannot break parsing.
  const lines = String(stdout ?? "").split(/\r?\n/);
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index].trim();
    if (!line.startsWith("{")) {
      continue;
    }
    try {
      const parsed = JSON.parse(line);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        return parsed;
      }
    } catch {
    }
  }
  return null;
}

export function runHeadlessAgent(cwd, options = {}) {
  const binary = options.binary ?? resolveAgyBinary(options.env ?? process.env);
  const basePrompt = String(options.prompt ?? "").trim() || options.defaultPrompt || "";
  if (!basePrompt) {
    return Promise.reject(new Error("A prompt is required for this Antigravity run."));
  }

  const prompt = options.readOnly ? `${basePrompt}\n\n${READ_ONLY_PROMPT_SUFFIX}` : basePrompt;
  const requestedSessionId = options.resumeSessionId ?? null;

  const args = buildHeadlessArgs(prompt, {
    ...options,
    cwd: path.resolve(options.cwd ?? cwd)
  });

  const platform = options.platform ?? process.platform;
  const detached = options.detached ?? platform !== "win32";

  // A `.mjs`/`.cjs`/`.js` binary is launched as `node <script>`; anything else is spawned
  // directly. `args` and `binary` in the result stay the agy-level argv either way.
  const { command, prefixArgs, shell } = resolveAgyCommand(options.env ?? process.env, binary);

  return new Promise((resolve, reject) => {
    // shell: false always. Prompts carry quotes, `$`, backticks, `%` and
    // newlines, and agy is a real executable on every supported platform.
    const child = spawn(command, [...prefixArgs, ...args], {
      cwd,
      env: options.env ?? process.env,
      stdio: ["ignore", "pipe", "pipe"],
      detached,
      shell: shell ?? false,
      windowsHide: true
    });

    const agentPid = child.pid ?? null;
    // No thread id yet: agy assigns the conversation id during the run and
    // only reports it in the final envelope.
    emitProgress(options.onProgress, `Running agy (${binary}).`, "starting", {
      agentPid,
      pid: agentPid
    });

    let stdout = "";
    let stderr = "";

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      reject(error);
    });

    child.on("close", (code, signal) => {
      const envelope = parseEnvelope(stdout);
      let status = code ?? (signal ? 1 : 0);
      let stderrText = stderr;
      let threadId =
        envelope && typeof envelope.conversation_id === "string" && envelope.conversation_id.trim()
          ? envelope.conversation_id.trim()
          : null;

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
        envelope,
        args,
        binary
      });
    });
  });
}

/**
 * agy has no session import, so "import" transfers the visible Claude
 * conversation instead: a Markdown digest of the transcript is replayed as the
 * first prompt of a fresh, read-only Antigravity conversation the user can
 * then resume interactively.
 */
export async function runTransfer(cwd, options = {}) {
  const sourcePath = options.sourcePath;
  if (!sourcePath) {
    throw new Error("A Claude transcript path is required to transfer the session.");
  }

  const digest = buildTranscriptDigest(fs.readFileSync(sourcePath, "utf8"), {
    maxChars: options.maxChars
  });
  if (!digest) {
    throw new Error(`No Claude user or assistant messages were found in ${sourcePath}.`);
  }

  emitProgress(options.onProgress, "Transferring the Claude session into an Antigravity conversation.", "transferring");

  const result = await runHeadlessAgent(cwd, {
    prompt: `${TRANSFER_PROMPT}\n\n${digest}`,
    readOnly: true,
    binary: options.binary,
    env: options.env,
    model: options.model,
    effort: options.effort,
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
