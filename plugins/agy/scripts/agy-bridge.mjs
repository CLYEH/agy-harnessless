#!/usr/bin/env node

import { spawn } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { fileURLToPath } from "node:url";

import { parseArgs, splitRawArgumentString } from "./lib/args.mjs";
import { launchConversation, normalizeOpenMode, resolveMatchingAgyProject } from "./lib/launcher.mjs";
import { resolveTransferSource } from "./lib/session-transfer.mjs";
import { readStdinIfPiped } from "./lib/fs.mjs";
import {
  collectReviewContext,
  collectWorkingTreeSnapshot,
  ensureGitRepository,
  resolveReviewTarget
} from "./lib/git.mjs";
import {
  buildReviewPrompt,
  DEFAULT_CONTINUE_PROMPT,
  findBinaryOnPath,
  getAgyAuthStatus,
  getAgyAvailability,
  getAgyUsage,
  listAgyAgents,
  listAgyConversations,
  listAgyModels,
  parseStructuredOutput,
  readOutputSchema,
  resolveAgyCommand,
  runHeadlessAgent,
  runTransfer,
  schemaInstructionsFromPath
} from "./lib/agy.mjs";
import {
  buildSingleJobSnapshot,
  buildStatusSnapshot,
  filterJobsForSession,
  getSessionRuntimeStatus,
  readStoredJob,
  resolveCancelableJob,
  resolveJobKindLabel,
  resolveResultJob,
  sortJobsNewestFirst
} from "./lib/job-control.mjs";
import { binaryAvailable, terminateProcessTree } from "./lib/process.mjs";
import { loadPromptTemplate, interpolateTemplate } from "./lib/prompts.mjs";
import {
  claimJobTerminal,
  generateJobId,
  listJobs,
  patchJobIfActive,
  resolveStateDir,
  upsertJob,
  writeJobFile
} from "./lib/state.mjs";
import {
  appendLogLine,
  createJobLogFile,
  createJobProgressUpdater,
  createJobRecord,
  createProgressReporter,
  nowIso,
  resolveJobKillTargets,
  runTrackedJob,
  SESSION_ID_ENV
} from "./lib/tracked-jobs.mjs";
import { resolveWorkspaceRoot } from "./lib/workspace.mjs";
import {
  formatUnexpectedChangesWarning,
  renderAgentsReport,
  renderCancelReport,
  renderConversationsReport,
  renderJobStatusReport,
  renderModelsReport,
  renderNativeReviewResult,
  renderReviewResult,
  renderSetupReport,
  renderStatusReport,
  renderStoredJobResult,
  renderTaskResult,
  renderUsageReport
} from "./lib/render.mjs";

const ROOT_DIR = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const REVIEW_SCHEMA = path.join(ROOT_DIR, "schemas", "review-output.schema.json");
const DEFAULT_STATUS_WAIT_TIMEOUT_MS = 240000;
const DEFAULT_STATUS_POLL_INTERVAL_MS = 2000;
const VALID_REASONING_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

const SUBCOMMAND_USAGE = {
  check: "node scripts/agy-bridge.mjs check [--cwd <dir>] [--json]",
  usage: "node scripts/agy-bridge.mjs usage [--cwd <dir>] [--json]",
  models: "node scripts/agy-bridge.mjs models [--query <text>] [--cwd <dir>] [--json] [query]",
  agents: "node scripts/agy-bridge.mjs agents [--cwd <dir>] [--json]",
  conversations:
    "node scripts/agy-bridge.mjs conversations [--query <text>] [--deep] [--status <active|idle>] [--limit <n>|--all] [--cwd <dir>] [--json] [query]",
  review:
    "node scripts/agy-bridge.mjs review [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--add-dir <dir>...] [--cwd <dir>] [--json]",
  critique:
    "node scripts/agy-bridge.mjs critique [--wait|--background] [--base <ref>] [--scope <auto|working-tree|branch>] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--add-dir <dir>...] [--cwd <dir>] [--json] [focus text]",
  run:
    "node scripts/agy-bridge.mjs run [--background|--wait] [--write] [--conversation <id>|--resume-last|--resume|--fresh] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--add-dir <dir>...] [--json-schema <json-or-file>] [--agent <name>] [--remote-agent] [--project <id-or-name>] [--prompt-file <path>] [--cwd <dir>] [--json] [prompt]",
  import:
    "node scripts/agy-bridge.mjs import [--from <auto|claude|...|cursor|file|text>] [--source <path>] [--context <text>] [--open <none|new-window|current|after-exit|app>] [--wait-pid <pid>] [--model <model>] [--effort <low|medium|high|xhigh|max>] [--project <id-or-name>] [--add-dir <dir>...] [--cwd <dir>] [--json] [context]",
  runs:
    "node scripts/agy-bridge.mjs runs [run-id] [--wait] [--timeout-ms <ms>] [--all] [--cwd <dir>] [--json]",
  show: "node scripts/agy-bridge.mjs show [run-id] [--cwd <dir>] [--json]",
  stop: "node scripts/agy-bridge.mjs stop [run-id] [--cwd <dir>] [--json]",
  "run-resume-candidate": "node scripts/agy-bridge.mjs run-resume-candidate [--cwd <dir>] [--json]"
};

function readPluginVersion() {
  const manifestPath = path.join(ROOT_DIR, ".claude-plugin", "plugin.json");
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
    if (typeof parsed?.version === "string" && parsed.version.trim()) {
      return parsed.version.trim();
    }
  } catch {
  }
  return "unknown";
}

const FREEFORM_PROMPT_SUBCOMMANDS = new Set(["run", "critique"]);

function hasHelpFlag(subcommand, argv) {
  const tokens = normalizeArgv(argv);
  if (tokens.length === 0) {
    return false;
  }
  if (FREEFORM_PROMPT_SUBCOMMANDS.has(subcommand)) {
    return tokens[0] === "--help" || tokens[0] === "-h";
  }
  for (const token of tokens) {
    if (token === "--") {
      return false;
    }
    if (token === "--help" || token === "-h") {
      return true;
    }
  }
  return false;
}

function printUsage(subcommand = null) {
  if (subcommand && Object.prototype.hasOwnProperty.call(SUBCOMMAND_USAGE, subcommand)) {
    console.log(["Usage:", `  ${SUBCOMMAND_USAGE[subcommand]}`].join("\n"));
    return;
  }

  console.log(
    [
      "Usage:",
      `  ${SUBCOMMAND_USAGE.check}`,
      `  ${SUBCOMMAND_USAGE.usage}`,
      `  ${SUBCOMMAND_USAGE.models}`,
      `  ${SUBCOMMAND_USAGE.agents}`,
      `  ${SUBCOMMAND_USAGE.conversations}`,
      `  ${SUBCOMMAND_USAGE.review}`,
      `  ${SUBCOMMAND_USAGE.critique}`,
      `  ${SUBCOMMAND_USAGE.run}`,
      `  ${SUBCOMMAND_USAGE.import}`,
      `  ${SUBCOMMAND_USAGE.runs}`,
      `  ${SUBCOMMAND_USAGE.show}`,
      `  ${SUBCOMMAND_USAGE.stop}`,
      "  node scripts/agy-bridge.mjs --version",
      "  node scripts/agy-bridge.mjs help [subcommand]"
    ].join("\n")
  );
}

function outputResult(value, asJson) {
  if (asJson) {
    console.log(JSON.stringify(value, null, 2));
  } else {
    process.stdout.write(value);
  }
}

function outputCommandResult(payload, rendered, asJson) {
  outputResult(asJson ? payload : rendered, asJson);
}

function normalizeReasoningEffort(effort) {
  if (effort == null) {
    return null;
  }
  const normalized = String(effort).trim().toLowerCase();
  if (!normalized) {
    return null;
  }
  if (!VALID_REASONING_EFFORTS.has(normalized)) {
    throw new Error(
      `Unsupported reasoning effort "${effort}". Use one of: low, medium, high, xhigh, max.`
    );
  }
  return normalized;
}

function resolveAddDirOptions(cwd, rawDirs) {
  if (!Array.isArray(rawDirs) || rawDirs.length === 0) {
    return [];
  }
  return rawDirs
    .map((dir) => String(dir ?? "").trim())
    .filter(Boolean)
    .map((dir) => path.resolve(cwd, dir));
}

function resolveJsonSchemaOption(cwd, rawSchema) {
  if (rawSchema == null) {
    return null;
  }
  const trimmed = String(rawSchema).trim();
  if (!trimmed) {
    throw new Error("--json-schema requires a JSON object string or path to a JSON schema file.");
  }
  if (trimmed.startsWith("{")) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch (error) {
      throw new Error(`Invalid inline --json-schema JSON: ${error.message}`);
    }
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("--json-schema must be a JSON object.");
    }
    return parsed;
  }
  const schemaPath = path.resolve(cwd, trimmed);
  if (!fs.existsSync(schemaPath)) {
    throw new Error(`JSON schema file not found: ${schemaPath}`);
  }
  const parsed = readOutputSchema(schemaPath);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new Error(`JSON schema file must contain a JSON object: ${schemaPath}`);
  }
  return parsed;
}

function normalizeArgv(argv) {
  if (argv.length === 1) {
    const [raw] = argv;
    if (!raw || !raw.trim()) {
      return [];
    }
    return splitRawArgumentString(raw);
  }
  return argv;
}

function parseCommandInput(argv, config = {}) {
  const parsed = parseArgs(normalizeArgv(argv), {
    ...config,
    unknownMode: config.unknownMode ?? "warn",
    aliasMap: {
      C: "cwd",
      ...(config.aliasMap ?? {})
    }
  });
  if (parsed.unknown?.length) {
    for (const token of parsed.unknown) {
      process.stderr.write(`Warning: ignoring unknown option ${token}\n`);
    }
  }
  return parsed;
}

function resolveCommandCwd(options = {}) {
  return options.cwd ? path.resolve(process.cwd(), options.cwd) : process.cwd();
}

function resolveCommandWorkspace(options = {}) {
  return resolveWorkspaceRoot(resolveCommandCwd(options));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shorten(text, limit = 96) {
  const normalized = String(text ?? "")
    .trim()
    .replace(/\s+/g, " ");
  if (!normalized) {
    return "";
  }
  if (normalized.length <= limit) {
    return normalized;
  }
  return `${normalized.slice(0, limit - 3)}...`;
}

function firstMeaningfulLine(text, fallback) {
  const line = String(text ?? "")
    .split(/\r?\n/)
    .map((value) => value.trim())
    .find(Boolean);
  return line ?? fallback;
}

async function buildCheckReport(cwd, actionsTaken = []) {
  // Two node facts, neither of which needs a shell (a shell would concatenate the argv and make
  // Node print a DEP0190 warning on every `/agy:check`). The version comes from the executable
  // that actually runs the bridge, and the PATH search answers the question the version cannot:
  // hooks.json launches the session hooks as a bare `node`, so a node that is not on PATH breaks
  // the plugin even though the bridge itself runs fine.
  const nodeVersion = binaryAvailable(process.execPath, ["--version"], { cwd, shell: false });
  const nodeOnPath = findBinaryOnPath("node", process.env, process.platform);
  const nodeStatus = {
    ...nodeVersion,
    onPath: Boolean(nodeOnPath),
    detail: nodeOnPath
      ? `${nodeVersion.detail} (on PATH)`
      : `${nodeVersion.detail} (WARNING: 'node' not found on PATH; hooks will fail)`
  };
  const rawAgyStatus = getAgyAvailability(cwd);
  const resolvedAgy = rawAgyStatus.available
    ? resolveAgyCommand(process.env, rawAgyStatus.binary)
    : null;
  const usesCmdShim = Boolean(resolvedAgy && resolvedAgy.shell === true);
  const agyStatus = usesCmdShim
    ? {
        ...rawAgyStatus,
        shimWarning: true,
        detail: `${rawAgyStatus.detail} (WARNING: .cmd/.bat shim cannot be used for headless runs; set AGY_BINARY to the real agy executable)`
      }
    : rawAgyStatus;
  const authStatus = getAgyAuthStatus(cwd);

  const nextSteps = [];
  if (!nodeStatus.onPath) {
    nextSteps.push(
      "Add Node.js (>= 18.18) to your PATH so plugin hooks and scripts can launch `node` by name."
    );
  }
  if (!agyStatus.available) {
    nextSteps.push(
      "Install the Antigravity CLI: macOS/Linux `curl -fsSL https://antigravity.google/cli/install.sh | bash`, Windows PowerShell `irm https://antigravity.google/cli/install.ps1 | iex`, then ensure `agy` is on PATH (or set AGY_BINARY)."
    );
  }
  if (usesCmdShim) {
    nextSteps.push(
      "Set AGY_BINARY to the real `agy` executable (for example `agy.exe`) instead of a `.cmd`/`.bat` shim."
    );
  }
  if (agyStatus.available && !authStatus.loggedIn) {
    nextSteps.push("Run `agy` interactively once and complete login (SSH sessions print an authorization URL).");
    nextSteps.push("Verify with `agy models` — a successful run means you are logged in.");
  }

  return {
    ready:
      nodeStatus.available &&
      nodeStatus.onPath &&
      agyStatus.available &&
      !usesCmdShim &&
      authStatus.loggedIn,
    node: nodeStatus,
    agy: agyStatus,
    auth: authStatus,
    sessionRuntime: getSessionRuntimeStatus(),
    actionsTaken,
    nextSteps
  };
}

async function handleCheck(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const finalReport = await buildCheckReport(cwd, []);
  outputResult(options.json ? finalReport : renderSetupReport(finalReport), options.json);
}

function handleModels(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "query"],
    booleanOptions: ["json"],
    aliasMap: {
      q: "query"
    }
  });

  const cwd = resolveCommandCwd(options);
  const query = options.query ?? positionals.join(" ").trim();
  const report = listAgyModels(cwd, { query });
  outputCommandResult(report, renderModelsReport(report), options.json);
}

function handleUsage(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const report = getAgyUsage(cwd);
  outputCommandResult(report, renderUsageReport(report), options.json);
}

function handleAgents(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const report = listAgyAgents(cwd);
  outputCommandResult(report, renderAgentsReport(report), options.json);
}

function handleConversations(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "query", "limit", "status"],
    booleanOptions: ["json", "deep", "all"],
    aliasMap: {
      q: "query",
      n: "limit"
    }
  });

  const cwd = resolveCommandCwd(options);
  const query = options.query ?? positionals.join(" ").trim();
  const limit = options.all ? 0 : options.limit;
  const report = listAgyConversations(cwd, {
    query,
    deep: Boolean(options.deep),
    status: options.status,
    limit
  });
  outputCommandResult(report, renderConversationsReport(report), options.json);
}

function buildCritiquePrompt(context, focusText) {
  const template = loadPromptTemplate(ROOT_DIR, "critique");
  return interpolateTemplate(template, {
    REVIEW_KIND: "Critique",
    TARGET_LABEL: context.target.label,
    USER_FOCUS: focusText || "No extra focus provided.",
    REVIEW_COLLECTION_GUIDANCE: context.collectionGuidance,
    REVIEW_INPUT: context.content
  });
}

function ensureAgyAvailable(cwd) {
  const availability = getAgyAvailability(cwd);
  if (!availability.available) {
    throw new Error(
      "Antigravity CLI is not installed or not on PATH. Install it, set AGY_BINARY if needed, then rerun `/agy:check`."
    );
  }
}

function renderStatusPayload(report, asJson) {
  return asJson ? report : renderStatusReport(report);
}

function isActiveJobStatus(status) {
  return status === "queued" || status === "running";
}

function getCurrentClaudeSessionId() {
  return process.env[SESSION_ID_ENV] ?? null;
}

function filterJobsForCurrentClaudeSession(jobs) {
  return filterJobsForSession(jobs, { sessionId: getCurrentClaudeSessionId() });
}

function findLatestResumableTaskJob(jobs) {
  return (
    jobs.find(
      (job) =>
        job.jobClass === "task" &&
        job.threadId &&
        job.status !== "queued" &&
        job.status !== "running"
    ) ?? null
  );
}

async function waitForSingleJobSnapshot(cwd, reference, options = {}) {
  const timeoutMs = Math.max(0, Number(options.timeoutMs) || DEFAULT_STATUS_WAIT_TIMEOUT_MS);
  const pollIntervalMs = Math.max(100, Number(options.pollIntervalMs) || DEFAULT_STATUS_POLL_INTERVAL_MS);
  const deadline = Date.now() + timeoutMs;
  let snapshot = buildSingleJobSnapshot(cwd, reference);

  while (isActiveJobStatus(snapshot.job.status) && Date.now() < deadline) {
    await sleep(Math.min(pollIntervalMs, Math.max(0, deadline - Date.now())));
    snapshot = buildSingleJobSnapshot(cwd, reference);
  }

  return {
    ...snapshot,
    waitTimedOut: isActiveJobStatus(snapshot.job.status),
    timeoutMs
  };
}

async function resolveLatestTrackedTaskThread(cwd, options = {}) {
  const workspaceRoot = resolveWorkspaceRoot(cwd);
  const jobs = sortJobsNewestFirst(listJobs(workspaceRoot)).filter((job) => job.id !== options.excludeJobId);
  const visibleJobs = filterJobsForCurrentClaudeSession(jobs);
  const activeTask = visibleJobs.find((job) => job.jobClass === "task" && (job.status === "queued" || job.status === "running"));
  if (activeTask) {
    throw new Error(`Delegate run ${activeTask.id} is still running. Use /agy:runs before continuing it.`);
  }

  const trackedTask = findLatestResumableTaskJob(visibleJobs);
  if (trackedTask) {
    return { id: trackedTask.threadId };
  }

  return null;
}

function porcelainPath(line) {
  // "XY path" or, for a rename, "XY old -> new". The path is what the warning lists.
  const body = String(line).slice(3).trim();
  const arrow = body.lastIndexOf(" -> ");
  return arrow === -1 ? body : body.slice(arrow + 4).trim();
}

function canonicalPath(target) {
  try {
    // Windows reaches the same directory through an 8.3 short path and a long one.
    return fs.realpathSync.native(target);
  } catch {
    // A deleted path cannot be resolved; comparing the absolute form is still right.
    return path.resolve(target);
  }
}

function isInsideDirectory(parent, candidate) {
  const relative = path.relative(canonicalPath(parent), canonicalPath(candidate));
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

/**
 * The plugin writes its own run state (state file, job JSON, run logs) while the run is in
 * flight. With CLAUDE_PLUGIN_DATA pointing inside the workspace those writes show up in
 * `git status`, and attributing them to the run would be a false accusation. Null when the
 * state directory lies outside the workspace, which is the default layout.
 */
function stateDirInsideWorkspace(cwd) {
  const stateDir = resolveStateDir(cwd);
  return isInsideDirectory(cwd, stateDir) ? stateDir : null;
}

/**
 * Paths whose `git status --porcelain` line appeared, disappeared or changed across a read-only
 * run. Null when either snapshot is missing (no Git repository): nothing to compare. `cwd` is
 * the directory both snapshots were taken in, which is what the porcelain paths are relative to.
 */
function diffWorkingTreeSnapshots(before, after, cwd) {
  if (!before || !after) {
    return null;
  }
  const beforeLines = new Set(before);
  const afterLines = new Set(after);
  const changed = new Set();
  for (const line of after) {
    if (!beforeLines.has(line)) {
      changed.add(porcelainPath(line));
    }
  }
  // A line can also disappear — an untracked file the run deleted, for instance.
  for (const line of before) {
    if (!afterLines.has(line)) {
      changed.add(porcelainPath(line));
    }
  }
  const stateDir = stateDirInsideWorkspace(cwd);
  const paths = [...changed]
    .filter(Boolean)
    .filter((changedPath) => !stateDir || !isInsideDirectory(stateDir, path.resolve(cwd, changedPath)))
    .sort();
  return paths.length > 0 ? paths : null;
}

/**
 * agy cannot hard-enforce read-only (AGY-CLI-CONTRACT "Read-only is NOT enforced by agy"), so a
 * read-only run that touched the working tree is reported instead of hidden. The bridge never
 * reverts anything: the user decides what to do with the changes.
 */
function applyUnexpectedChanges(execution, changedPaths) {
  if (!changedPaths || changedPaths.length === 0) {
    return execution;
  }

  const warning = formatUnexpectedChangesWarning(changedPaths);

  return {
    ...execution,
    unexpectedChanges: changedPaths,
    ...(execution.payload
      ? { payload: { ...execution.payload, unexpectedChanges: changedPaths } }
      : {}),
    rendered: `${warning}${execution.rendered ?? ""}`,
    ...(execution.summary == null ? {} : { summary: `[modified files] ${execution.summary}` })
  };
}

async function executeReviewRun(request) {
  ensureAgyAvailable(request.cwd);
  ensureGitRepository(request.cwd);

  const target = resolveReviewTarget(request.cwd, {
    base: request.base,
    scope: request.scope
  });
  const focusText = request.focusText?.trim() ?? "";
  const reviewName = request.reviewName ?? "Review";
  const context = collectReviewContext(request.cwd, target);

  let prompt;
  let structured = false;
  if (reviewName === "Critique") {
    prompt = buildCritiquePrompt(context, focusText);
    const schemaHint = schemaInstructionsFromPath(REVIEW_SCHEMA);
    if (schemaHint) {
      prompt = `${prompt}\n\n${schemaHint}`;
    }
    structured = true;
  } else {
    prompt = buildReviewPrompt({
      targetLabel: context.target.label,
      focusText,
      collectionGuidance: context.collectionGuidance,
      reviewInput: context.content
    });
  }

  const snapshotBefore = collectWorkingTreeSnapshot(context.repoRoot);
  const result = await runHeadlessAgent(context.repoRoot, {
    prompt,
    // Headless runs have no user to click Approve. On agy 1.5+, `--settings` enforces
    // ephemeral `write_file(*)` / `edit_file(*)` deny rules at the harness layer alongside
    // `--mode plan --sandbox`, the READ-ONLY preamble, and post-run change detection.
    readOnly: true,
    reviewMode: true,
    addDirs: request.addDirs,
    model: request.model,
    effort: request.effort,
    jsonSchema: structured ? readOutputSchema(REVIEW_SCHEMA) : undefined,
    onProgress: request.onProgress
  });
  const unexpectedChanges = diffWorkingTreeSnapshots(
    snapshotBefore,
    collectWorkingTreeSnapshot(context.repoRoot),
    context.repoRoot
  );

  if (structured) {
    // agy already validated and pruned `structured_output` against the schema,
    // so prefer it and fall back to lenient parsing of the response text.
    const parsed = result.structuredOutput
      ? {
          status: result.status,
          failureMessage: result.stderr,
          parsed: result.structuredOutput,
          parseError: null,
          rawOutput: result.finalMessage
        }
      : parseStructuredOutput(result.finalMessage, {
          status: result.status,
          failureMessage: result.stderr
        });
    const payload = {
      review: reviewName,
      target,
      threadId: result.threadId,
      context: {
        repoRoot: context.repoRoot,
        branch: context.branch,
        summary: context.summary
      },
      agy: {
        status: result.status,
        stderr: result.stderr,
        stdout: result.finalMessage
      },
      result: parsed.parsed,
      rawOutput: parsed.rawOutput,
      parseError: parsed.parseError
    };

    return applyUnexpectedChanges(
      {
        exitStatus: result.status,
        threadId: result.threadId,
        turnId: null,
        payload,
        rendered: renderReviewResult(parsed, {
          reviewLabel: reviewName,
          targetLabel: context.target.label
        }),
        summary:
          parsed.parsed?.summary ??
          parsed.parseError ??
          firstMeaningfulLine(result.finalMessage, `${reviewName} finished.`),
        jobTitle: `Antigravity ${reviewName}`,
        jobClass: "review",
        targetLabel: context.target.label
      },
      unexpectedChanges
    );
  }

  const payload = {
    review: reviewName,
    target,
    threadId: result.threadId,
    agy: {
      status: result.status,
      stderr: result.stderr,
      stdout: result.finalMessage
    }
  };
  const rendered = renderNativeReviewResult(
    {
      status: result.status,
      stdout: result.finalMessage,
      stderr: result.stderr
    },
    { reviewLabel: reviewName, targetLabel: target.label }
  );

  return applyUnexpectedChanges(
    {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: null,
      payload,
      rendered,
      summary: firstMeaningfulLine(result.finalMessage, `${reviewName} completed.`),
      jobTitle: `Antigravity ${reviewName}`,
      jobClass: "review",
      targetLabel: target.label
    },
    unexpectedChanges
  );
}

async function executeTaskRun(request) {
  const workspaceRoot = resolveWorkspaceRoot(request.cwd);
  ensureAgyAvailable(request.cwd);

  const explicitConversationId = request.conversationId ? String(request.conversationId).trim() : null;
  const taskMetadata = buildTaskRunMetadata({
    prompt: request.prompt,
    resumeLast: Boolean(request.resumeLast || explicitConversationId)
  });

  let resumeSessionId = explicitConversationId;
  if (!resumeSessionId && request.resumeLast) {
    const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot, {
      excludeJobId: request.jobId
    });
    if (!latestThread) {
      throw new Error("No previous Antigravity delegate session was found for this repository.");
    }
    resumeSessionId = latestThread.id;
  }

  if (!request.prompt && !resumeSessionId) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, --conversation <id>, or --resume-last.");
  }

  const prompt = String(request.prompt ?? "").trim() || (resumeSessionId ? DEFAULT_CONTINUE_PROMPT : "");
  const write = Boolean(request.write);

  // Read-only is not enforced by agy, so a read-only delegate is bracketed by working-tree
  // snapshots and any write it performs anyway is reported.
  const snapshotBefore = write ? null : collectWorkingTreeSnapshot(workspaceRoot);
  const result = await runHeadlessAgent(workspaceRoot, {
    prompt,
    resumeSessionId,
    addDirs: request.addDirs,
    jsonSchema: request.jsonSchema,
    model: request.model,
    effort: request.effort,
    agent: request.agent,
    project: request.project,
    remoteAgent: request.remoteAgent,
    // Headless runs have no user to click Approve, so the run kind decides the flags, not the
    // prompt. A write delegate auto-approves every tool call
    // (`--dangerously-skip-permissions`); a read-only delegate layers ephemeral `--settings`
    // deny rules (agy 1.5+), `--mode plan --sandbox`, the read-only preamble, and post-run
    // change detection.
    write,
    readOnly: !write,
    onProgress: request.onProgress
  });
  const unexpectedChanges = write
    ? null
    : diffWorkingTreeSnapshots(snapshotBefore, collectWorkingTreeSnapshot(workspaceRoot), workspaceRoot);

  const rawOutput = typeof result.finalMessage === "string" ? result.finalMessage : "";
  const failureMessage = result.status === 0 ? "" : result.stderr || "";

  let structuredOutput = null;
  let parseError = null;
  let renderedRawOutput = rawOutput;
  if (request.jsonSchema) {
    if (result.structuredOutput) {
      structuredOutput = result.structuredOutput;
      renderedRawOutput = JSON.stringify(structuredOutput, null, 2);
    } else {
      const parsed = parseStructuredOutput(rawOutput, {
        status: result.status,
        failureMessage
      });
      structuredOutput = parsed.parsed;
      parseError = parsed.parseError;
      if (structuredOutput) {
        renderedRawOutput = JSON.stringify(structuredOutput, null, 2);
      }
    }
  }

  const rendered = renderTaskResult(
    {
      rawOutput: renderedRawOutput,
      failureMessage
    },
    {
      title: taskMetadata.title,
      jobId: request.jobId ?? null,
      write
    }
  );
  const payload = {
    status: result.status,
    threadId: result.threadId,
    rawOutput,
    ...(request.jsonSchema ? { structuredOutput, parseError } : {})
  };

  return applyUnexpectedChanges(
    {
      exitStatus: result.status,
      threadId: result.threadId,
      turnId: null,
      payload,
      rendered,
      summary: firstMeaningfulLine(rawOutput, firstMeaningfulLine(failureMessage, `${taskMetadata.title} finished.`)),
      jobTitle: taskMetadata.title,
      jobClass: "task",
      write
    },
    unexpectedChanges
  );
}

function buildReviewJobMetadata(reviewName, target) {
  return {
    kind: reviewName === "Critique" ? "critique" : "review",
    title: reviewName === "Review" ? "Antigravity Review" : `Antigravity ${reviewName}`,
    summary: `${reviewName} ${target.label}`
  };
}

function buildTaskRunMetadata({ prompt, resumeLast = false }) {
  const title = resumeLast ? "Antigravity Resume" : "Antigravity Delegate";
  const fallbackSummary = resumeLast ? DEFAULT_CONTINUE_PROMPT : "Delegate";
  return {
    title,
    summary: shorten(prompt || fallbackSummary)
  };
}

function renderQueuedTaskLaunch(payload) {
  return `${payload.title} started in the background as ${payload.jobId}. Check /agy:runs ${payload.jobId} for progress.\n`;
}

function createBridgeJob({ prefix, kind, title, workspaceRoot, jobClass, summary, write = false }) {
  return createJobRecord({
    id: generateJobId(prefix),
    kind,
    kindLabel: resolveJobKindLabel(kind, jobClass),
    title,
    workspaceRoot,
    jobClass,
    summary,
    write
  });
}

function createTrackedProgress(job, options = {}) {
  const logFile = options.logFile ?? createJobLogFile(job.workspaceRoot, job.id, job.title);
  return {
    logFile,
    progress: createProgressReporter({
      stderr: Boolean(options.stderr),
      logFile,
      onEvent: createJobProgressUpdater(job.workspaceRoot, job.id)
    })
  };
}

function buildTaskJob(workspaceRoot, taskMetadata, write) {
  return createBridgeJob({
    prefix: "run",
    kind: "task",
    title: taskMetadata.title,
    workspaceRoot,
    jobClass: "task",
    summary: taskMetadata.summary,
    write
  });
}

function buildTaskRequest({
  cwd,
  model,
  effort,
  prompt,
  write,
  resumeLast,
  conversationId,
  addDirs,
  jsonSchema,
  agent,
  project,
  remoteAgent,
  jobId
}) {
  return {
    cwd,
    model,
    effort,
    prompt,
    write,
    resumeLast,
    conversationId: conversationId ?? null,
    addDirs: addDirs ?? [],
    jsonSchema: jsonSchema ?? null,
    agent: agent ?? null,
    project: project ?? null,
    remoteAgent: Boolean(remoteAgent),
    jobId
  };
}

function renderTransferResult(payload) {
  const sourceLabel = payload.sourceLabel || "Claude Code";
  const lines = [
    `Transferred the ${sourceLabel} session into an Antigravity conversation.`,
    payload.threadId
      ? `Antigravity conversation ID: ${payload.threadId}`
      : "Antigravity conversation ID: (not reported by agy)",
    payload.resumeCommand
      ? `Resume in Antigravity: ${payload.resumeCommand}`
      : "Resume with: agy --conversation <id>"
  ];
  if (payload.launch?.message) {
    lines.push(`Auto-open (${payload.launch.mode}): ${payload.launch.message}`);
  }
  if (payload.summary) {
    lines.push("", payload.summary);
  }
  return `${lines.join("\n")}\n`;
}

async function executeTransfer(cwd, options = {}) {
  ensureAgyAvailable(cwd);
  const openMode = normalizeOpenMode(options.open);
  const transferSource = resolveTransferSource(cwd, {
    from: options.from,
    source: options.source,
    context: options.context
  });
  const matchedProject =
    !options.project && openMode === "app" ? resolveMatchingAgyProject(cwd) : null;
  const effectiveProject = options.project || matchedProject?.id || null;
  // agy cannot natively import external transcripts, so a digest of the visible
  // conversation/context is replayed as the opening prompt of a new read-only
  // Antigravity conversation.
  const snapshotBefore = collectWorkingTreeSnapshot(cwd);
  const result = await runTransfer(cwd, {
    sourcePath: transferSource.sourcePath,
    sourceLabel: transferSource.sourceLabel,
    digest: transferSource.digest,
    model: options.model,
    effort: options.effort,
    project: effectiveProject,
    addDirs: options.addDirs
  });
  const unexpectedChanges = diffWorkingTreeSnapshots(snapshotBefore, collectWorkingTreeSnapshot(cwd), cwd);
  const resumeCommand = result.resumeCommand ?? (result.threadId ? `agy --conversation ${result.threadId}` : null);
  const deferCurrentTtyLaunch =
    openMode === "current" && Boolean(process.stdin.isTTY && process.stdout.isTTY) && !options.dryRun;

  const appHandoffText =
    openMode === "app"
      ? [
          `Continue from this transferred ${transferSource.sourceLabel} session (workspace: ${path.resolve(cwd)}):`,
          result.summary ? `\n## Summary\n\n${result.summary}` : "",
          transferSource.digest ? `\n## Transcript Context\n\n${transferSource.digest}` : ""
        ]
          .filter(Boolean)
          .join("\n")
      : null;

  let launch = {
    mode: openMode,
    launched: false,
    status: "skipped",
    message: null
  };
  if (openMode !== "none" && result.threadId && !deferCurrentTtyLaunch) {
    launch = launchConversation({
      mode: openMode,
      cwd,
      conversationId: result.threadId,
      waitPid: options.waitPid,
      handoffText: appHandoffText,
      matchedProject,
      dryRun: Boolean(options.dryRun)
    });
  } else if (deferCurrentTtyLaunch && result.threadId) {
    launch = {
      mode: "current",
      launched: true,
      status: "launching",
      launcher: "current-tty",
      message: `Opening \`${resumeCommand}\` in the current terminal...`
    };
  }

  const payload = {
    threadId: result.threadId,
    resumeCommand,
    sourceKind: transferSource.sourceKind,
    sourceLabel: transferSource.sourceLabel,
    sourcePath: transferSource.sourcePath,
    sessionId: transferSource.sessionId,
    launch,
    summary: result.summary,
    stdout: result.stdout
  };

  const renderedResult = applyUnexpectedChanges(
    {
      payload,
      rendered: renderTransferResult(payload)
    },
    unexpectedChanges
  );
  return {
    ...renderedResult,
    deferCurrentTtyLaunch
  };
}

function readTaskPrompt(cwd, options, positionals) {
  if (options["prompt-file"]) {
    return fs.readFileSync(path.resolve(cwd, options["prompt-file"]), "utf8");
  }

  const positionalPrompt = positionals.join(" ");
  return positionalPrompt || readStdinIfPiped();
}

function requireTaskRequest(prompt, isResume) {
  if (!prompt && !isResume) {
    throw new Error("Provide a prompt, a prompt file, piped stdin, --conversation <id>, or --resume-last.");
  }
}

async function runForegroundCommand(job, runner, options = {}) {
  const { logFile, progress } = createTrackedProgress(job, {
    logFile: options.logFile,
    stderr: !options.json
  });
  const execution = await runTrackedJob(job, () => runner(progress), { logFile });
  outputResult(options.json ? execution.payload : execution.rendered, options.json);
  if (execution.exitStatus !== 0) {
    process.exitCode = execution.exitStatus;
  }
  return execution;
}

function spawnDetachedRunWorker(cwd, jobId) {
  const scriptPath = path.join(ROOT_DIR, "scripts", "agy-bridge.mjs");
  const child = spawn(process.execPath, [scriptPath, "run-worker", "--cwd", cwd, "--job-id", jobId], {
    cwd,
    env: process.env,
    detached: true,
    stdio: "ignore",
    windowsHide: true
  });
  child.unref();
  return child;
}

export function enqueueBackgroundJob(cwd, job, request, options = {}) {
  const { logFile } = createTrackedProgress(job);
  appendLogLine(logFile, "Queued for background execution.");

  const queuedRecord = {
    ...job,
    status: "queued",
    phase: "queued",
    pid: null,
    agentPid: null,
    bridgePid: null,
    logFile,
    request
  };
  writeJobFile(job.workspaceRoot, job.id, queuedRecord);
  upsertJob(job.workspaceRoot, queuedRecord);

  const spawnWorker = options.spawnWorker ?? spawnDetachedRunWorker;
  const child = spawnWorker(cwd, job.id);
  const workerPid = child?.pid ?? null;
  if (workerPid != null) {
    patchJobIfActive(job.workspaceRoot, job.id, {
      status: "queued",
      phase: "queued",
      pid: workerPid,
      bridgePid: workerPid,
      agentPid: null,
      logFile,
      request
    });
  }

  return {
    payload: {
      jobId: job.id,
      status: "queued",
      title: job.title,
      summary: job.summary,
      logFile,
      bridgePid: workerPid,
      pid: workerPid
    },
    logFile
  };
}

async function handleReviewCommand(argv, config) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["base", "scope", "model", "effort", "cwd"],
    multiValueOptions: ["add-dir"],
    booleanOptions: ["json", "background", "wait"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = options.model ? String(options.model).trim() : null;
  const effort = normalizeReasoningEffort(options.effort);
  const addDirs = resolveAddDirOptions(cwd, options["add-dir"]);
  const focusText = positionals.join(" ").trim();
  const target = resolveReviewTarget(cwd, {
    base: options.base,
    scope: options.scope
  });

  const metadata = buildReviewJobMetadata(config.reviewName, target);
  const job = createBridgeJob({
    prefix: "review",
    kind: metadata.kind,
    title: metadata.title,
    workspaceRoot,
    jobClass: "review",
    summary: metadata.summary
  });

  const request = {
    kind: "review",
    cwd,
    base: options.base,
    scope: options.scope,
    model,
    effort,
    addDirs,
    focusText,
    reviewName: config.reviewName
  };

  if (options.background && !options.wait) {
    ensureAgyAvailable(cwd);
    const { payload } = enqueueBackgroundJob(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  await runForegroundCommand(job, (progress) => executeReviewRun({ ...request, onProgress: progress }), {
    json: options.json
  });
}

async function handleReview(argv) {
  return handleReviewCommand(argv, {
    reviewName: "Review"
  });
}

async function handleTask(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["model", "effort", "cwd", "prompt-file", "conversation", "json-schema", "agent", "project"],
    multiValueOptions: ["add-dir"],
    booleanOptions: ["json", "write", "resume-last", "resume", "fresh", "background", "wait", "remote-agent"],
    aliasMap: {
      m: "model",
      r: "conversation"
    }
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const model = options.model ? String(options.model).trim() : null;
  const effort = normalizeReasoningEffort(options.effort);
  const addDirs = resolveAddDirOptions(cwd, options["add-dir"]);
  const jsonSchema = resolveJsonSchemaOption(cwd, options["json-schema"]);
  const agent = options.agent ? String(options.agent).trim() : null;
  const project = options.project ? String(options.project).trim() : null;
  const remoteAgent = Boolean(options["remote-agent"]);
  const prompt = readTaskPrompt(cwd, options, positionals);

  const conversationId = options.conversation ? String(options.conversation).trim() : null;
  if (options.conversation !== undefined && !conversationId) {
    throw new Error("--conversation requires a non-empty conversation ID.");
  }
  const resumeLast = Boolean(options["resume-last"] || options.resume);
  const fresh = Boolean(options.fresh);
  const resumeModeCount = [Boolean(conversationId), resumeLast, fresh].filter(Boolean).length;
  if (resumeModeCount > 1) {
    throw new Error("Choose only one of --conversation <id>, --resume/--resume-last, or --fresh.");
  }
  const write = Boolean(options.write);
  const taskMetadata = buildTaskRunMetadata({
    prompt,
    resumeLast: Boolean(resumeLast || conversationId)
  });

  if (options.background && !options.wait) {
    ensureAgyAvailable(cwd);
    requireTaskRequest(prompt, Boolean(resumeLast || conversationId));
    if (resumeLast) {
      const latestThread = await resolveLatestTrackedTaskThread(workspaceRoot);
      if (!latestThread) {
        throw new Error("No previous Antigravity delegate session was found for this repository.");
      }
    }

    const job = buildTaskJob(workspaceRoot, taskMetadata, write);
    const request = {
      kind: "task",
      ...buildTaskRequest({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        conversationId,
        addDirs,
        jsonSchema,
        agent,
        project,
        remoteAgent,
        jobId: job.id
      })
    };
    const { payload } = enqueueBackgroundJob(cwd, job, request);
    outputCommandResult(payload, renderQueuedTaskLaunch(payload), options.json);
    return;
  }

  const job = buildTaskJob(workspaceRoot, taskMetadata, write);
  await runForegroundCommand(
    job,
    (progress) =>
      executeTaskRun({
        cwd,
        model,
        effort,
        prompt,
        write,
        resumeLast,
        conversationId,
        addDirs,
        jsonSchema,
        agent,
        project,
        remoteAgent,
        jobId: job.id,
        onProgress: progress
      }),
    { json: options.json }
  );
}

async function handleTransfer(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "from", "source", "context", "open", "wait-pid", "model", "effort", "project", "add-dir"],
    multiValueOptions: ["add-dir"],
    booleanOptions: ["json"],
    aliasMap: {
      m: "model"
    }
  });

  const cwd = resolveCommandCwd(options);
  const model = options.model ? String(options.model).trim() : null;
  const effort = normalizeReasoningEffort(options.effort);
  const project = options.project ? String(options.project).trim() : null;
  const addDirs = resolveAddDirOptions(cwd, options["add-dir"]);
  const positionalContext = positionals.join(" ").trim();
  const explicitFrom = String(options.from ?? "").trim().toLowerCase();
  const wantsStdinContext =
    options.context === "-" || explicitFrom === "stdin" || (explicitFrom === "text" && !options.context && !positionalContext);
  const inlineContext =
    (options.context && options.context !== "-" ? String(options.context).trim() : "") ||
    positionalContext ||
    (wantsStdinContext ? readStdinIfPiped().trim() : "");

  const { payload, rendered, deferCurrentTtyLaunch } = await executeTransfer(cwd, {
    from: options.from,
    source: options.source,
    context: inlineContext || null,
    open: options.open,
    waitPid: options["wait-pid"],
    model,
    effort,
    project,
    addDirs,
    dryRun: process.env.AGY_OPEN_DRY_RUN === "1"
  });
  outputCommandResult(payload, rendered, options.json);

  if (deferCurrentTtyLaunch && payload.threadId) {
    launchConversation({
      mode: "current",
      cwd,
      conversationId: payload.threadId,
      dryRun: process.env.AGY_OPEN_DRY_RUN === "1"
    });
  }
}

async function readStoredJobWithRetry(workspaceRoot, jobId, options = {}) {
  const attempts = options.attempts ?? 10;
  const delayMs = options.delayMs ?? 25;
  let last = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    last = readStoredJob(workspaceRoot, jobId);
    if (last) {
      return last;
    }
    await sleep(delayMs);
  }
  return last;
}

async function handleTaskWorker(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd", "job-id"]
  });

  if (!options["job-id"]) {
    throw new Error("Missing required --job-id for run-worker.");
  }

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const storedJob = await readStoredJobWithRetry(workspaceRoot, options["job-id"]);
  if (!storedJob) {
    throw new Error(`No stored job found for ${options["job-id"]}.`);
  }

  const request = storedJob.request;
  if (!request || typeof request !== "object") {
    throw new Error(`Stored job ${options["job-id"]} is missing its run request payload.`);
  }

  const { logFile, progress } = createTrackedProgress(
    {
      ...storedJob,
      workspaceRoot
    },
    {
      logFile: storedJob.logFile ?? null
    }
  );

  const runner =
    request.kind === "review" || storedJob.jobClass === "review"
      ? () => executeReviewRun({ ...request, onProgress: progress })
      : () => executeTaskRun({ ...request, onProgress: progress });

  await runTrackedJob(
    {
      ...storedJob,
      workspaceRoot,
      logFile
    },
    runner,
    { logFile }
  );
}

async function handleStatus(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd", "timeout-ms", "poll-interval-ms"],
    booleanOptions: ["json", "all", "wait"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  if (reference) {
    const snapshot = options.wait
      ? await waitForSingleJobSnapshot(cwd, reference, {
          timeoutMs: options["timeout-ms"],
          pollIntervalMs: options["poll-interval-ms"]
        })
      : buildSingleJobSnapshot(cwd, reference);
    outputCommandResult(snapshot, renderJobStatusReport(snapshot.job), options.json);
    return;
  }

  if (options.wait) {
    throw new Error("`runs --wait` requires a run id.");
  }

  const report = buildStatusSnapshot(cwd, { all: options.all });
  outputResult(renderStatusPayload(report, options.json), options.json);
}

function handleResult(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveResultJob(cwd, reference);
  const storedJob = readStoredJob(workspaceRoot, job.id);
  const payload = {
    job,
    storedJob
  };

  outputCommandResult(payload, renderStoredJobResult(job, storedJob), options.json);
}

function handleTaskResumeCandidate(argv) {
  const { options } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const workspaceRoot = resolveCommandWorkspace(options);
  const sessionId = getCurrentClaudeSessionId();
  const jobs = filterJobsForCurrentClaudeSession(sortJobsNewestFirst(listJobs(workspaceRoot)));
  const candidate = findLatestResumableTaskJob(jobs);

  const payload = {
    available: Boolean(candidate),
    sessionId,
    candidate:
      candidate == null
        ? null
        : {
            id: candidate.id,
            status: candidate.status,
            title: candidate.title ?? null,
            summary: candidate.summary ?? null,
            threadId: candidate.threadId,
            completedAt: candidate.completedAt ?? null,
            updatedAt: candidate.updatedAt ?? null
          }
  };

  const rendered = candidate
    ? `Resumable delegate run found: ${candidate.id} (${candidate.status}).\n`
    : "No resumable delegate run found for this session.\n";
  outputCommandResult(payload, rendered, options.json);
}

function terminateJobProcessTrees(job) {
  const targets = resolveJobKillTargets(job);
  const results = [];
  for (const pid of targets) {
    results.push({ pid, ...terminateProcessTree(pid) });
  }
  if (results.length === 0) {
    return { attempted: false, delivered: false, method: null, results: [] };
  }
  return {
    attempted: results.some((entry) => entry.attempted),
    delivered: results.some((entry) => entry.delivered),
    method: results.map((entry) => entry.method).filter(Boolean).join("+") || null,
    results
  };
}

async function handleCancel(argv) {
  const { options, positionals } = parseCommandInput(argv, {
    valueOptions: ["cwd"],
    booleanOptions: ["json"]
  });

  const cwd = resolveCommandCwd(options);
  const reference = positionals[0] ?? "";
  const { workspaceRoot, job } = resolveCancelableJob(cwd, reference, { env: process.env });
  const existing = readStoredJob(workspaceRoot, job.id) ?? job;
  const preClaimRecord = { ...job, ...existing };
  const killTargets = resolveJobKillTargets(preClaimRecord);

  const claim = claimJobTerminal(workspaceRoot, job.id, "cancelled", {
    errorMessage: "Stopped by user.",
    phase: "cancelled",
    pid: null,
    agentPid: null,
    bridgePid: null,
    logFile: existing.logFile ?? job.logFile ?? null
  });

  const killResult = terminateJobProcessTrees(preClaimRecord);

  if (!claim.claimed && claim.status && claim.status !== "cancelled") {
    const payload = {
      jobId: job.id,
      status: claim.status,
      title: claim.job?.title ?? job.title,
      killAttempted: killResult.attempted,
      killDelivered: killResult.delivered,
      alreadyTerminal: true,
      claimOrder: "claim-before-kill",
      killTargets
    };
    outputCommandResult(
      payload,
      `Job ${job.id} is already ${claim.status}; not overwritten by stop.\n`,
      options.json
    );
    return;
  }

  appendLogLine(
    existing.logFile ?? job.logFile,
    killResult.delivered
      ? "Stopped by user (claim-before-kill)."
      : `Stop claimed; process tree kill delivered=${killResult.delivered} method=${killResult.method ?? "none"}.`
  );

  const merged = claimJobTerminal(workspaceRoot, job.id, "cancelled", {
    errorMessage: killResult.delivered
      ? "Stopped by user."
      : "Stop claimed but process may still be running (kill not delivered).",
    cancelKill: killResult,
    logFile: existing.logFile ?? job.logFile ?? null
  });

  const nextJob = merged.job ?? claim.job ?? {
    ...existing,
    status: "cancelled",
    phase: "cancelled",
    title: job.title
  };
  const payload = {
    jobId: job.id,
    status: "cancelled",
    title: job.title,
    killAttempted: killResult.attempted,
    killDelivered: killResult.delivered,
    killMethod: killResult.method,
    killTargets,
    claimOrder: "claim-before-kill",
    claimed: claim.claimed
  };

  outputCommandResult(payload, renderCancelReport({ ...nextJob, ...payload }), options.json);
}

async function main() {
  const [subcommand, ...argv] = process.argv.slice(2);
  if (!subcommand || subcommand === "help" || subcommand === "--help" || subcommand === "-h") {
    printUsage(subcommand === "help" ? argv[0] ?? null : null);
    return;
  }
  if (subcommand === "--version" || subcommand === "-v") {
    console.log(readPluginVersion());
    return;
  }
  if (Object.prototype.hasOwnProperty.call(SUBCOMMAND_USAGE, subcommand) && hasHelpFlag(subcommand, argv)) {
    printUsage(subcommand);
    return;
  }

  switch (subcommand) {
    case "check":
      await handleCheck(argv);
      break;
    case "usage":
      handleUsage(argv);
      break;
    case "models":
      handleModels(argv);
      break;
    case "agents":
      handleAgents(argv);
      break;
    case "conversations":
      handleConversations(argv);
      break;
    case "review":
      await handleReview(argv);
      break;
    case "critique":
      await handleReviewCommand(argv, {
        reviewName: "Critique"
      });
      break;
    case "run":
      await handleTask(argv);
      break;
    case "import":
      await handleTransfer(argv);
      break;
    case "run-worker":
      await handleTaskWorker(argv);
      break;
    case "runs":
      await handleStatus(argv);
      break;
    case "show":
      handleResult(argv);
      break;
    case "run-resume-candidate":
      handleTaskResumeCandidate(argv);
      break;
    case "stop":
      await handleCancel(argv);
      break;
    default:
      throw new Error(
        `Unknown subcommand: ${subcommand}. Run with --help to see available subcommands.`
      );
  }
}

const isMain =
  Boolean(process.argv[1]) &&
  canonicalPath(process.argv[1]) === canonicalPath(fileURLToPath(import.meta.url));

if (isMain) {
  main().catch((error) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`${message}\n`);
    process.exitCode = 1;
  });
}

export { main, readStoredJobWithRetry };
