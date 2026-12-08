import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { buildEnv, installFakeAgy } from "./fake-agy-fixture.mjs";
import { initGitRepo, makeTempDir, run, writeExecutable } from "./helpers.mjs";
import { MAX_ARGV_PROMPT_CHARS, runHeadlessAgent } from "../plugins/agy/scripts/lib/agy.mjs";
import {
  buildNewWindowLaunchSpec,
  launchConversation,
  normalizeOpenMode,
  resolveHostWaitTarget
} from "../plugins/agy/scripts/lib/launcher.mjs";
import { buildTranscriptDigest } from "../plugins/agy/scripts/lib/claude-session-transfer.mjs";
import {
  buildCodexTranscriptDigest,
  buildGrokTranscriptDigest,
  resolveTransferSource
} from "../plugins/agy/scripts/lib/session-transfer.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "plugins", "agy", "scripts", "agy-bridge.mjs");

function readFakeAgyLastArgv(logPath) {
  const lines = fs.readFileSync(logPath, "utf8").trim().split(/\r?\n/).filter(Boolean);
  const entry = JSON.parse(lines[lines.length - 1]);
  return Array.isArray(entry) ? entry : entry.argv;
}

test("runHeadlessAgent streams large prompts over --input-format stream-json stdin to avoid ENAMETOOLONG", async () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const logFile = path.join(makeTempDir(), "fake-agy.log");
  installFakeAgy(binDir);
  initGitRepo(repo);
  if (process.platform === "linux") {
    // Headless Linux CI runners have no GUI terminal emulator on PATH; install a stub
    // xterm in binDir so dry-run --open exercises the Linux launcher path deterministically.
    writeExecutable(path.join(binDir, "xterm"), "#!/bin/sh\nexit 0\n");
  }

  // Larger than Windows' 32,767-char CreateProcessW command-line limit.
  const hugePrompt = `This is a Markdown transcript/context handoff from a Codex session.\n\n${"A".repeat(45000)}`;
  assert.ok(hugePrompt.length > MAX_ARGV_PROMPT_CHARS);

  const result = await runHeadlessAgent(repo, {
    prompt: hugePrompt,
    readOnly: true,
    env: buildEnv(binDir, { FAKE_AGY_LOG: logFile })
  });

  assert.equal(result.status, 0, result.stderr);
  assert.match(result.finalMessage, /Loaded the transcript/);
  const argv = readFakeAgyLastArgv(logFile);
  assert.ok(argv.includes("--input-format"), `expected --input-format in argv: ${argv.join(" ")}`);
  assert.equal(argv[argv.indexOf("--input-format") + 1], "stream-json");
  assert.equal(argv[argv.indexOf("--output-format") + 1], "stream-json");
  assert.ok(!argv.includes("-p"), `large prompt must not be placed in -p argv: ${argv.join(" ")}`);
});

test("buildCodexTranscriptDigest strips injected AGENTS/skills boilerplate and preserves conversation turns", () => {
  const lines = [
    JSON.stringify({
      type: "session_meta",
      payload: { session_id: "sess-1", cwd: "C:\\demo-repo" }
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "# AGENTS.md instructions for C:\\demo-repo\n..." }]
      }
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "user",
        content: [{ type: "input_text", text: "Fix the retry lock ordering bug" }]
      }
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "function_call",
        name: "shell_command"
      }
    }),
    JSON.stringify({
      type: "response_item",
      payload: {
        type: "message",
        role: "assistant",
        content: [{ type: "output_text", text: "Moved the ledger lock ahead of the idempotency check." }]
      }
    })
  ].join("\n");

  const digest = buildCodexTranscriptDigest(lines);
  assert.doesNotMatch(digest, /AGENTS\.md instructions/);
  assert.match(digest, /## User\n\nFix the retry lock ordering bug/);
  assert.match(digest, /\[tool: shell_command\]/);
  assert.match(digest, /## Assistant\n\nMoved the ledger lock ahead of the idempotency check\./);
});

test("buildGrokTranscriptDigest unwraps <user_query>, drops <system-reminder>, and summarizes tool calls", () => {
  const lines = [
    JSON.stringify({ type: "system", content: "You are Grok..." }),
    JSON.stringify({
      type: "user",
      content: [{ type: "text", text: "<system-reminder>\nAvailable skills...\n</system-reminder>" }]
    }),
    JSON.stringify({
      type: "user",
      content: [{ type: "text", text: "<user_query>\nAudit our webhook verifier\n</user_query>" }]
    }),
    JSON.stringify({
      type: "assistant",
      content: "Checking HMAC verification now.",
      tool_calls: [{ id: "call-1", name: "read_file" }]
    })
  ].join("\n");

  const digest = buildGrokTranscriptDigest(lines);
  assert.doesNotMatch(digest, /<system-reminder>/);
  assert.doesNotMatch(digest, /<user_query>/);
  assert.match(digest, /## User\n\nAudit our webhook verifier/);
  assert.match(digest, /Checking HMAC verification now\./);
  assert.match(digest, /\[tool: read_file\]/);
});

test("import supports --from codex, --from grok, and --from cursor --context end-to-end with dry-run --open", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const codexHome = makeTempDir();
  const grokHome = makeTempDir();
  installFakeAgy(binDir);
  initGitRepo(repo);
  if (process.platform === "linux") {
    // Headless Linux CI runners have no GUI terminal emulator on PATH; install a stub
    // xterm in binDir so dry-run --open exercises the Linux launcher path deterministically.
    writeExecutable(path.join(binDir, "xterm"), "#!/bin/sh\nexit 0\n");
  }

  // Create Codex session matching repo cwd
  const codexSessionDir = path.join(codexHome, "sessions", "2026", "12", "07");
  fs.mkdirSync(codexSessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexSessionDir, "rollout-demo.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: repo } }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Debug checkout race" }] }
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Found double POST." }] }
      })
    ].join("\n") + "\n",
    "utf8"
  );

  // Create Grok session matching encoded repo cwd
  const grokSessionDir = path.join(grokHome, "sessions", encodeURIComponent(repo), "01a2-grok-sess");
  fs.mkdirSync(grokSessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(grokSessionDir, "chat_history.jsonl"),
    [
      JSON.stringify({ type: "user", content: [{ type: "text", text: "<user_query>\nCheck rate limiter\n</user_query>" }] }),
      JSON.stringify({ type: "assistant", content: "Token bucket refill looks off by 10x." })
    ].join("\n") + "\n",
    "utf8"
  );

  const env = buildEnv(binDir, {
    AGY_PLUGIN_DATA: pluginDataDir,
    CODEX_HOME: codexHome,
    GROK_HOME: grokHome,
    AGY_OPEN_DRY_RUN: "1"
  });

  // 1. Codex import + --open new-window (dry run)
  const codexRes = run("node", [SCRIPT, "import", "--from", "codex", "--open", "new-window", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(codexRes.status, 0, `${codexRes.stderr}\n${codexRes.stdout}`);
  const codexPayload = JSON.parse(codexRes.stdout);
  assert.equal(codexPayload.sourceKind, "codex");
  assert.equal(codexPayload.launch.mode, "new-window");
  assert.equal(codexPayload.launch.status, "dry-run");
  assert.match(codexPayload.resumeCommand, /^agy --conversation [0-9a-f-]{36}$/i);

  // 2. Grok import + --open after-exit (dry run)
  const grokRes = run("node", [SCRIPT, "import", "--from", "grok", "--open", "after-exit", "--json"], {
    cwd: repo,
    env
  });
  assert.equal(grokRes.status, 0, `${grokRes.stderr}\n${grokRes.stdout}`);
  const grokPayload = JSON.parse(grokRes.stdout);
  assert.equal(grokPayload.sourceKind, "grok");
  assert.equal(grokPayload.launch.mode, "after-exit");
  assert.equal(grokPayload.launch.status, "dry-run");

  // 3. Cursor / arbitrary agent inline context import
  const cursorRes = run(
    "node",
    [SCRIPT, "import", "--from", "cursor", "--context", "Working on OAuth callback refactor in src/auth.ts", "--json"],
    { cwd: repo, env }
  );
  assert.equal(cursorRes.status, 0, `${cursorRes.stderr}\n${cursorRes.stdout}`);
  const cursorPayload = JSON.parse(cursorRes.stdout);
  assert.equal(cursorPayload.sourceKind, "cursor");
  assert.equal(cursorPayload.sourcePath, null);
  assert.equal(cursorPayload.launch.mode, "none");
});

test("resolveTransferSource refuses --from codex/grok files outside their trusted session roots", () => {
  const repo = makeTempDir();
  const stray = path.join(makeTempDir(), "secret.jsonl");
  fs.writeFileSync(stray, '{"type":"user","content":"secret"}\n', "utf8");

  assert.throws(
    () => resolveTransferSource(repo, { from: "codex", source: stray, env: { CODEX_HOME: makeTempDir() } }),
    /only from/i
  );
  assert.throws(
    () => resolveTransferSource(repo, { from: "grok", source: stray, env: { GROK_HOME: makeTempDir() } }),
    /only from/i
  );
});

test("launcher validates modes, guards conversation IDs, and builds safe cross-platform commands", () => {
  assert.equal(normalizeOpenMode(undefined), "none");
  assert.equal(normalizeOpenMode("terminal"), "new-window");
  assert.equal(normalizeOpenMode("same-terminal"), "current");
  assert.equal(normalizeOpenMode("on-exit"), "after-exit");
  assert.throws(() => normalizeOpenMode("app"), /Unsupported --open mode/);
  assert.throws(() => normalizeOpenMode("invalid-mode"), /Unsupported --open mode/);

  const macSpec = buildNewWindowLaunchSpec({
    cwd: "/tmp/my repo",
    conversationId: "abc-123",
    binary: "agy",
    platform: "darwin",
    env: {}
  });
  assert.equal(macSpec.command, "osascript");
  assert.equal(macSpec.shell, false);

  assert.throws(
    () =>
      launchConversation({
        mode: "new-window",
        cwd: process.cwd(),
        conversationId: "abc; rm -rf /",
        dryRun: true
      }),
    /Invalid conversation ID/
  );

  const nonTtyCurrent = launchConversation({
    mode: "current",
    cwd: process.cwd(),
    conversationId: "11111111-1111-4111-8111-111111111111",
    isTTY: false,
    dryRun: true,
    // No agent session above this process: keep the test independent of the machine running it.
    ancestors: [],
    processes: []
  });
  assert.equal(nonTtyCurrent.launched, false);
  assert.match(nonTtyCurrent.message, /non-TTY/i);
});

test("resolveHostWaitTarget walks past ephemeral bash/cmd subshells and background daemons to find the real host session PID", () => {
  // Claude Code interactive session -> cmd.exe tool subshell -> node agy-bridge
  const claudeTarget = resolveHostWaitTarget({
    ancestors: [
      { pid: 46844, ppid: 42044, name: "cmd.exe", cmd: "cmd.exe /c node agy-bridge.mjs import --open after-exit" },
      { pid: 42044, ppid: 8832, name: "claude.exe", cmd: '"C:\\Users\\demo\\.local\\bin\\claude.exe" -c' },
      { pid: 8832, ppid: 10452, name: "pwsh.exe", cmd: "pwsh.exe" },
      { pid: 10452, ppid: 6956, name: "WindowsTerminal.exe", cmd: "WindowsTerminal.exe" }
    ]
  });
  assert.equal(claudeTarget.pid, 42044);
  assert.equal(claudeTarget.name, "claude.exe");
  assert.equal(claudeTarget.source, "ancestor-agent");

  // Claude Code session spawned under --bg-pty-host daemon -> must pick the session PID, not the daemon
  const claudeSessionUnderDaemon = resolveHostWaitTarget({
    ancestors: [
      { pid: 50001, ppid: 36180, name: "bash.exe", cmd: "bash -c 'node agy-bridge.mjs import --open after-exit'" },
      { pid: 36180, ppid: 488, name: "claude.exe", cmd: "claude.exe --session-id cbb95554" },
      { pid: 488, ppid: 11484, name: "claude.exe", cmd: "claude.exe --bg-pty-host \\\\.\\pipe\\cc-daemon" }
    ]
  });
  assert.equal(claudeSessionUnderDaemon.pid, 36180);
  assert.equal(claudeSessionUnderDaemon.name, "claude.exe");

  // Plain interactive shell without an agent host -> skips transient `bash -c` and waits on interactive `zsh`
  const plainShell = resolveHostWaitTarget({
    ancestors: [
      { pid: 2002, ppid: 2001, name: "bash", cmd: "bash -c 'agy-bridge import --open after-exit'" },
      { pid: 2001, ppid: 1000, name: "zsh", cmd: "-zsh" },
      { pid: 1000, ppid: 1, name: "iTerm2", cmd: "iTerm2" }
    ]
  });
  assert.equal(plainShell.pid, 2001);
  assert.equal(plainShell.name, "zsh");

  // Explicit --wait-pid always wins
  const explicit = resolveHostWaitTarget({ waitPid: 77777, ancestors: [] });
  assert.equal(explicit.pid, 77777);
  assert.equal(explicit.source, "explicit");
});

test("includeTools defaults to off and includes compact tool inputs + results across Claude, Codex, and Grok when enabled", () => {
  const claudeLines = [
    JSON.stringify({
      type: "user",
      message: { role: "user", content: "Check src/auth.ts" }
    }),
    JSON.stringify({
      type: "assistant",
      message: {
        role: "assistant",
        content: [
          { type: "text", text: "Reading auth.ts now." },
          { type: "tool_use", name: "Read", input: { file_path: "src/auth.ts", limit: 20 } }
        ]
      }
    }),
    JSON.stringify({
      type: "user",
      message: {
        role: "user",
        content: [
          { type: "tool_result", is_error: true, content: "ENOENT: src/auth.ts not found" }
        ]
      }
    }),
    JSON.stringify({
      type: "assistant",
      message: { role: "assistant", content: "File is missing." }
    })
  ].join("\n");

  const claudeCompact = buildTranscriptDigest(claudeLines);
  assert.match(claudeCompact, /\[tool: Read\]/);
  assert.doesNotMatch(claudeCompact, /file_path/);
  assert.doesNotMatch(claudeCompact, /ENOENT: src\/auth\.ts/);

  const claudeWithTools = buildTranscriptDigest(claudeLines, { includeTools: true });
  assert.match(claudeWithTools, /\[tool: Read input=\{"file_path":"src\/auth\.ts","limit":20\}\]/);
  assert.match(claudeWithTools, /\[tool_result \(error\): ENOENT: src\/auth\.ts not found\]/);

  const codexLines = [
    JSON.stringify({
      type: "response_item",
      payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Run tests" }] }
    }),
    JSON.stringify({
      type: "response_item",
      payload: { type: "function_call", name: "shell_command", arguments: '{"command":"npm test"}' }
    }),
    JSON.stringify({
      type: "response_item",
      payload: { type: "function_call_output", output: "ok 12 - all tests passed" }
    })
  ].join("\n");

  const codexCompact = buildCodexTranscriptDigest(codexLines);
  assert.match(codexCompact, /\[tool: shell_command\]/);
  assert.doesNotMatch(codexCompact, /npm test/);
  assert.doesNotMatch(codexCompact, /all tests passed/);

  const codexWithTools = buildCodexTranscriptDigest(codexLines, { includeTools: true });
  assert.match(codexWithTools, /\[tool: shell_command input=\{"command":"npm test"\}\]/);
  assert.match(codexWithTools, /\[tool_result: ok 12 - all tests passed\]/);

  const grokLines = [
    JSON.stringify({ type: "user", content: [{ type: "text", text: "<user_query>\nInspect config\n</user_query>" }] }),
    JSON.stringify({
      type: "assistant",
      content: "Reading config.",
      tool_calls: [{ id: "tc-1", name: "read_file", arguments: '{"path":"config.json"}' }]
    }),
    JSON.stringify({ type: "tool_result", name: "read_file", content: '{"timeout":3000}' })
  ].join("\n");

  const grokCompact = buildGrokTranscriptDigest(grokLines);
  assert.match(grokCompact, /\[tool: read_file\]/);
  assert.doesNotMatch(grokCompact, /config\.json/);
  assert.doesNotMatch(grokCompact, /3000/);

  const grokWithTools = buildGrokTranscriptDigest(grokLines, { includeTools: true });
  assert.match(grokWithTools, /\[tool: read_file input=\{"path":"config\.json"\}\]/);
  assert.match(grokWithTools, /\[tool_result: \{"timeout":3000\}\]/);
});

test("import CLI respects --include-tools (off by default, forwards tool history when enabled)", () => {
  const repo = makeTempDir();
  const binDir = makeTempDir();
  const pluginDataDir = makeTempDir();
  const codexHome = makeTempDir();
  const logFile = path.join(makeTempDir(), "fake-agy.log");
  installFakeAgy(binDir);
  initGitRepo(repo);

  const codexSessionDir = path.join(codexHome, "sessions", "2026", "12", "08");
  fs.mkdirSync(codexSessionDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexSessionDir, "rollout-tools.jsonl"),
    [
      JSON.stringify({ type: "session_meta", payload: { cwd: repo } }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "message", role: "user", content: [{ type: "input_text", text: "Check build error" }] }
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call", name: "shell_command", arguments: '{"command":"npm run validate"}' }
      }),
      JSON.stringify({
        type: "response_item",
        payload: { type: "function_call_output", output: "Validation passed (7 JSON manifests)" }
      })
    ].join("\n") + "\n",
    "utf8"
  );

  const env = buildEnv(binDir, {
    AGY_PLUGIN_DATA: pluginDataDir,
    CODEX_HOME: codexHome,
    FAKE_AGY_LOG: logFile
  });

  // Default: includeTools is false and tool args/results are omitted
  const defaultRes = run("node", [SCRIPT, "import", "--from", "codex", "--json"], { cwd: repo, env });
  assert.equal(defaultRes.status, 0, `${defaultRes.stderr}\n${defaultRes.stdout}`);
  const defaultPayload = JSON.parse(defaultRes.stdout);
  assert.equal(defaultPayload.includeTools, false);
  const defaultPrompt = readFakeAgyLastArgv(logFile).join(" ");
  assert.doesNotMatch(defaultPrompt, /npm run validate/);
  assert.doesNotMatch(defaultPrompt, /Validation passed \(7 JSON manifests\)/);

  // With --include-tools: includeTools is true and tool args/results reach agy
  const toolsRes = run("node", [SCRIPT, "import", "--from", "codex", "--include-tools", "--json"], { cwd: repo, env });
  assert.equal(toolsRes.status, 0, `${toolsRes.stderr}\n${toolsRes.stdout}`);
  const toolsPayload = JSON.parse(toolsRes.stdout);
  assert.equal(toolsPayload.includeTools, true);
  const toolsPrompt = readFakeAgyLastArgv(logFile).join(" ");
  assert.match(toolsPrompt, /npm run validate/);
  assert.match(toolsPrompt, /Validation passed \(7 JSON manifests\)/);
});
