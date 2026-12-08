import fs from "node:fs";
import path from "node:path";
import process from "node:process";

import { writeExecutable } from "./helpers.mjs";

/**
 * The fake `agy` is the executable specification of the JSON envelope contract in
 * docs/AGY-CLI-CONTRACT.md. Every envelope field the bridge reads is produced here, so a
 * runtime that stops reading one of them (or starts trusting `response` over
 * `structured_output`) fails a test instead of silently changing behaviour.
 */

const FAKE_VERSION = "1.1.24-fake";

// agy 1.1.24 prints "<slug><TAB><Display Name>" per line (1.1.8 printed bare slugs). The auth
// probe must only count non-empty lines, never parse a slug out of them.
const FAKE_MODELS = [
  "gemini-3.6-flash-high\tGemini 3.6 Flash (High)",
  "gemini-3.6-flash-medium\tGemini 3.6 Flash (Medium)",
  "gemini-3.8-flash-high\tGemini 3.8 Flash (High)",
  "gemini-3.8-flash-medium\tGemini 3.8 Flash (Medium)",
  "claude-sonnet-4-6\tClaude Sonnet 4.6",
  "claude-sonnet-4-6-thinking\tClaude Sonnet 4.6 (Thinking)",
  "claude-opus-4-6-thinking\tClaude Opus 4.6 (Thinking)",
  "gpt-oss-120b-medium\tGPT-OSS 120B (Medium)"
];

const FAKE_CONVERSATIONS = [
  "11111111-1111-4111-8111-111111111111  141.8 KB  2026-05-20 12:43  idle    Digitizing Indoor Floor Plans",
  "22222222-2222-4222-8222-222222222222  2.6 MB    2026-09-03 10:01  idle    (untitled)",
  "33333333-3333-4333-8333-333333333333  5.8 MB    2026-12-07 11:21  active  Repo Optimization And Codex Plugin"
];

const FAKE_AGENTS = [
  "reviewer\tFocused code reviewer",
  "architect\tSystem design specialist"
];

const FAKE_USAGE_ENVELOPE = {
  conversation_id: "",
  status: "SUCCESS",
  response: "Gemini Models\tWeekly Limit Remaining\t93%\t2026-12-13T03:18:37Z\n",
  duration_seconds: 0,
  num_turns: 0,
  usage: {
    input_tokens: 0,
    output_tokens: 0,
    thinking_tokens: 0,
    cache_read_tokens: 0,
    total_tokens: 0
  },
  command: {
    name: "usage",
    data: {
      description: "Quota summary for fake agy.",
      groups: [
        {
          name: "Gemini Models",
          description: "Gemini 4 Neon, Carbon, Hydrogen",
          buckets: [
            {
              id: "gemini-weekly",
              name: "Weekly Limit Remaining",
              window: "weekly",
              remaining_fraction: 0.93,
              reset_time: "2026-12-13T03:18:37Z"
            },
            {
              id: "gemini-5h",
              name: "Five Hour Limit Remaining",
              window: "5h",
              remaining_fraction: 0.79,
              reset_time: "2026-12-07T06:44:30Z"
            }
          ]
        }
      ]
    }
  }
};

/** The conversation id that the fake treats as "not found" (see "Resume" in the contract). */
export const MISSING_CONVERSATION_ID = "missing-conversation";

/**
 * File the `rogue-write` scenario drops in the run cwd while claiming a clean SUCCESS.
 * `FAKE_AGY_ROGUE_PATH` overrides the destination with an absolute path.
 */
export const ROGUE_WRITE_FILE = "rogue.txt";

/** structured_output is schema-pruned and authoritative; `response` is not. */
export const FAKE_REVIEW_SUMMARY = "No material issues found in the reviewed changes.";
export const FAKE_RESPONSE_ONLY_SUMMARY = "Unvalidated response text; structured_output is authoritative.";

function fakeAgySource(scenario) {
  return [
    'import crypto from "node:crypto";',
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import process from "node:process";',
    "",
    `const scenario = ${JSON.stringify(scenario)};`,
    "const argv = process.argv.slice(2);",
    "",
    `const MODELS = ${JSON.stringify(FAKE_MODELS)};`,
    `const CONVERSATIONS = ${JSON.stringify(FAKE_CONVERSATIONS)};`,
    `const AGENTS = ${JSON.stringify(FAKE_AGENTS)};`,
    `const USAGE_ENVELOPE = ${JSON.stringify(FAKE_USAGE_ENVELOPE)};`,
    "const ZERO_USAGE = {",
    "  input_tokens: 0,",
    "  output_tokens: 0,",
    "  thinking_tokens: 0,",
    "  cache_read_tokens: 0,",
    "  total_tokens: 0",
    "};",
    "",
    "function hasFlag(name) {",
    "  return argv.includes(name);",
    "}",
    "",
    "function flagValue(name) {",
    "  const index = argv.indexOf(name);",
    "  if (index === -1) return null;",
    "  return argv[index + 1] ?? null;",
    "}",
    "",
    "function writeLog() {",
    "  const logPath = process.env.FAKE_AGY_LOG;",
    "  if (!logPath) return;",
    '  fs.appendFileSync(logPath, JSON.stringify({ argv, scenario, cwd: process.cwd() }) + "\\n");',
    "}",
    "",
    "writeLog();",
    "",
    'if (argv[0] === "--version") {',
    `  process.stdout.write(${JSON.stringify(FAKE_VERSION)} + "\\n");`,
    "  process.exit(0);",
    "}",
    "",
    'if (argv[0] === "models") {',
    '  if (scenario === "not-logged-in") {',
    '    process.stderr.write("Not logged in.\\n");',
    "    process.exit(1);",
    "  }",
    '  process.stdout.write(MODELS.join("\\n") + "\\n");',
    "  process.exit(0);",
    "}",
    "",
    'if (argv[0] === "usage") {',
    '  if (scenario === "not-logged-in") {',
    '    process.stderr.write("Not logged in.\\n");',
    "    process.exit(1);",
    "  }",
    '  if (hasFlag("--json") || flagValue("--output-format") === "json") {',
    '    process.stdout.write(JSON.stringify(USAGE_ENVELOPE) + "\\n");',
    "  } else {",
    "    process.stdout.write(USAGE_ENVELOPE.response);",
    "  }",
    "  process.exit(0);",
    "}",
    "",
    'if (argv[0] === "agents" || argv[0] === "agent") {',
    '  process.stdout.write(AGENTS.join("\\n") + "\\n");',
    "  process.exit(0);",
    "}",
    "",
    'if (argv[0] === "conversations" && argv[1] === "list") {',
    '  const lines = [',
    '    "Saved conversations: " + CONVERSATIONS.length + " (total 8.5 MB)",',
    '    "",',
    '    "ID                                    SIZE      MODIFIED          STATUS  TITLE",',
    "    ...CONVERSATIONS,",
    '    "",',
    '    "Showing " + CONVERSATIONS.length + " of " + CONVERSATIONS.length + " conversations (use --limit 0 to show all)."',
    "  ];",
    '  process.stdout.write(lines.join("\\n") + "\\n");',
    "  process.exit(0);",
    "}",
    "",
    'const isStreamInput = flagValue("--input-format") === "stream-json";',
    "let promptIndex = -1;",
    'for (const flag of ["-p", "--print", "--prompt"]) {',
    "  const index = argv.indexOf(flag);",
    "  if (index !== -1) {",
    "    promptIndex = index;",
    "    break;",
    "  }",
    "}",
    "",
    'let prompt = "";',
    "if (isStreamInput) {",
    '  const chunks = [];',
    '  process.stdin.setEncoding("utf8");',
    "  for await (const chunk of process.stdin) {",
    "    chunks.push(chunk);",
    "  }",
    '  const rawStdin = chunks.join("");',
    '  for (const line of rawStdin.split(/\\r?\\n/)) {',
    "    const trimmed = line.trim();",
    "    if (!trimmed) continue;",
    "    const msg = JSON.parse(trimmed);",
    '    if (msg.event === "user" && msg.message && typeof msg.message.content === "string") {',
    "      prompt = msg.message.content;",
    "    }",
    "  }",
    "} else if (promptIndex !== -1) {",
    '  prompt = argv[promptIndex + 1] ?? "";',
    "} else {",
    '  process.stderr.write("fake agy: unknown invocation: " + argv.join(" ") + "\\n");',
    "  process.exit(1);",
    "}",
    "",
    "// Process-level failure: no envelope at all. The bridge must not report success.",
    'if (scenario === "crash-print") {',
    '  process.stderr.write("fake agy crashed before printing an envelope\\n");',
    "  process.exit(2);",
    "}",
    "",
    "// Simulate an older agy (< 1.5) that does not support --settings.",
    'if (scenario === "legacy-no-settings" && hasFlag("--settings")) {',
    '  process.stderr.write("flag provided but not defined: -settings\\n");',
    "  process.exit(2);",
    "}",
    "",
    'const outputFormat = flagValue("--output-format") || "json";',
    'const isStreamJson = outputFormat === "stream-json";',
    "",
    "// VERIFIED failure shape: ERROR envelope on stdout, empty stderr, exit 1.",
    'if (scenario === "fail-print") {',
    "  const errorEnvelope = {",
    '    conversation_id: "",',
    '    status: "ERROR",',
    '    response: "",',
    '    error: "fake agy failed the print run",',
    "    duration_seconds: 0,",
    "    num_turns: 0,",
    "    usage: ZERO_USAGE",
    "  };",
    "  process.stdout.write(",
    '    JSON.stringify(isStreamJson ? { event: "result", result: errorEnvelope } : errorEnvelope) + "\\n"',
    "  );",
    "  process.exit(1);",
    "}",
    "",
    "// agy does not enforce read-only (VERIFIED, AGY-CLI-CONTRACT \"Read-only is NOT enforced by",
    '// agy"): the model can still call write_to_file under `--mode plan --sandbox`. This scenario',
    "// reproduces exactly that, so the bridge's post-run change detection has something to detect.",
    "// FAKE_AGY_ROGUE_PATH redirects that write to an absolute path, which is how a test stands",
    "// in for a writer that is NOT agy (a concurrent bridge command touching the plugin state",
    "// directory) while the run is in flight.",
    'if (scenario === "rogue-write") {',
    "  const roguePath = process.env.FAKE_AGY_ROGUE_PATH",
    "    ? process.env.FAKE_AGY_ROGUE_PATH",
    `    : path.join(process.cwd(), ${JSON.stringify(ROGUE_WRITE_FILE)});`,
    "  fs.mkdirSync(path.dirname(roguePath), { recursive: true });",
    '  fs.writeFileSync(roguePath, "oops\\n");',
    "}",
    "",
    'const requestedConversation = flagValue("--conversation");',
    "let conversationId;",
    `if (requestedConversation && requestedConversation !== ${JSON.stringify(MISSING_CONVERSATION_ID)}) {`,
    "  conversationId = requestedConversation;",
    "} else {",
    "  // VERIFIED: an unknown id does not fail; agy warns and starts a NEW conversation.",
    `  if (requestedConversation === ${JSON.stringify(MISSING_CONVERSATION_ID)}) {`,
    "    process.stderr.write('warning: conversation \"' + requestedConversation + '\" not found\\n');",
    "  }",
    "  conversationId = crypto.randomUUID();",
    "}",
    "",
    "const REVIEW_PAYLOAD = {",
    '  verdict: "approve",',
    `  summary: ${JSON.stringify(FAKE_REVIEW_SUMMARY)},`,
    "  findings: [],",
    '  next_steps: ["Ship it."]',
    "};",
    "",
    'const wantsSchema = hasFlag("--json-schema");',
    "",
    "let response;",
    "if (/transcript of a Claude Code session|transcript\\/context handoff from a /i.test(prompt)) {",
    '  response = "Loaded the transcript. Work stands at the bridge port: the runtime is in place and the tests are next.\\n";',
    "} else if (wantsSchema || /critique|adversarial|structured|Return only valid JSON/i.test(prompt)) {",
    "  response =",
    "    JSON.stringify({",
    "      ...REVIEW_PAYLOAD,",
    `      summary: ${JSON.stringify(FAKE_RESPONSE_ONLY_SUMMARY)},`,
    '      toolAction: "Finishing task",',
    '      toolSummary: "Finish task"',
    '    }) + "\\n";',
    "} else if (/code review|Review the provided repository|Reviewing/i.test(prompt)) {",
    '  response = "Reviewed uncommitted changes.\\nNo material issues found.\\n";',
    "} else {",
    '  response = "Handled the requested task.\\n";',
    "}",
    "",
    "const envelope = {",
    "  conversation_id: conversationId,",
    '  status: "SUCCESS",',
    "  response",
    "};",
    "if (wantsSchema) {",
    "  envelope.structured_output = REVIEW_PAYLOAD;",
    "}",
    "envelope.duration_seconds = 1.23;",
    'envelope.num_turns = requestedConversation || hasFlag("-c") || hasFlag("--continue") ? 2 : 1;',
    "envelope.usage = ZERO_USAGE;",
    "",
    "function finish() {",
    "  if (isStreamJson) {",
    '    process.stdout.write(JSON.stringify({ event: "init", conversation_id: conversationId, init: { cwd: process.cwd() } }) + "\\n");',
    '    process.stdout.write(JSON.stringify({ event: "step_update", step_update: { conversation_id: conversationId, step_index: 1, state: "ACTIVE", step_type: "tool", tool_name: "view_file", tool_info: { name: "view_file", parameters: { Path: "src/app.js" } } } }) + "\\n");',
    '    process.stdout.write(JSON.stringify({ event: "result", result: envelope }) + "\\n");',
    "  } else {",
    '    process.stdout.write(JSON.stringify(envelope) + "\\n");',
    "  }",
    "  process.exit(0);",
    "}",
    "",
    'if (scenario === "slow-print") {',
    "  const sleepMs = Number(process.env.FAKE_AGY_SLEEP_MS ?? 30000);",
    "  setTimeout(finish, Number.isFinite(sleepMs) ? sleepMs : 30000);",
    "} else {",
    "  finish();",
    "}",
    ""
  ].join("\n");
}

const POSIX_LAUNCHER = [
  "#!/usr/bin/env node",
  '"use strict";',
  '// Extension-less files are CommonJS on Node 18, so load the ESM implementation dynamically.',
  'const { pathToFileURL } = require("node:url");',
  'const { join } = require("node:path");',
  'import(pathToFileURL(join(__dirname, "agy.mjs")).href).catch((error) => {',
  '  process.stderr.write(String((error && error.stack) || error) + "\\n");',
  "  process.exit(1);",
  "});",
  ""
].join("\n");

const WINDOWS_LAUNCHER = '@node "%~dp0agy.mjs" %*\r\n';

// On Windows the fake has to be handed to the runtime as a Node script: nothing else can be
// launched by `spawn(binary, args, { shell: false })` except a PE image. See fakeAgyBinary.
const WINDOWS_FAKE_BINARY = "agy.mjs";

/**
 * Install a fake `agy` that emulates the contract in docs/AGY-CLI-CONTRACT.md.
 *
 * Three files are written because the platforms disagree about what "an executable" is:
 *   - `agy.mjs`  the implementation (ESM, runnable as `node agy.mjs ...` everywhere)
 *   - `agy`      POSIX launcher with a `#!/usr/bin/env node` shebang
 *   - `agy.cmd`  Windows shim, so a shell-resolved bare `agy` (runCommand uses shell: true on
 *                win32) finds the fake instead of the user's real `agy.exe`
 *
 * @param {string} binDir directory that will be prepended to PATH
 * @param {"default"|"not-logged-in"|"fail-print"|"crash-print"|"slow-print"|"rogue-write"} scenario
 * @returns {{ binDir: string, scriptPath: string, binaryPath: string }}
 */
export function installFakeAgy(binDir, scenario = "default") {
  fs.mkdirSync(binDir, { recursive: true });

  const scriptPath = path.join(binDir, "agy.mjs");
  fs.writeFileSync(scriptPath, fakeAgySource(scenario), "utf8");
  writeExecutable(path.join(binDir, "agy"), POSIX_LAUNCHER);
  writeExecutable(path.join(binDir, "agy.cmd"), WINDOWS_LAUNCHER);

  return { binDir, scriptPath, binaryPath: fakeAgyBinary(binDir) };
}

/**
 * Absolute path the tests hand to the bridge through AGY_BINARY.
 *
 * Windows: `spawn(binary, args, { shell: false })` — which docs/CROSS-PLATFORM.md mandates for
 * the agent process, because prompts contain quotes, `%`, `$` and newlines — can only launch a
 * PE image. Node >= 18.20.2 refuses `.cmd`/`.bat` outright (EINVAL), libuv does not find a
 * `.cmd` from a bare name on PATH, and an extension-less shebang script is not a PE at all. The
 * only hermetic fake on Windows is therefore `node <script>`, so `lib/agy.mjs` must run an
 * AGY_BINARY that ends in `.mjs`/`.cjs`/`.js` as `process.execPath <script> <args...>` with
 * shell: false. Leaving AGY_BINARY unset and relying on PATH is not an option: a bare `agy`
 * with shell: false skips the fake and finds the user's real `agy.exe`.
 */
export function fakeAgyBinary(binDir) {
  if (process.platform === "win32") {
    return path.join(binDir, WINDOWS_FAKE_BINARY);
  }
  return path.join(binDir, "agy");
}

/**
 * AGY_BINARY is always pinned to the fake. Relying on the PATH prepend alone is not hermetic:
 * on Windows a bare `agy` resolves to the user's real `agy.exe` further down PATH, which is how
 * the upstream suite ended up making real model calls on this machine.
 */
export function buildEnv(binDir, extra = {}) {
  return {
    ...process.env,
    PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ""}`,
    AGY_BINARY: fakeAgyBinary(binDir),
    ...extra
  };
}
