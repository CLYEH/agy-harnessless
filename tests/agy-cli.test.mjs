import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  FAKE_RESPONSE_ONLY_SUMMARY,
  FAKE_REVIEW_SUMMARY,
  MISSING_CONVERSATION_ID,
  buildEnv,
  installFakeAgy
} from "./fake-agy-fixture.mjs";
import { makeTempDir, run } from "./helpers.mjs";
import {
  buildReviewPrompt,
  getAgyAuthStatus,
  getAgyAvailability,
  parseStructuredOutput,
  resolveAgyBinary,
  runHeadlessAgent,
  runTransfer
} from "../plugins/agy/scripts/lib/agy.mjs";
import { buildTranscriptDigest } from "../plugins/agy/scripts/lib/claude-session-transfer.mjs";
import { runCommand } from "../plugins/agy/scripts/lib/process.mjs";

const READ_ONLY_SUFFIX = /Respond directly with your final answer\. Do not create an implementation plan artifact\./;

function fakeAgy(scenario = "default") {
  const binDir = makeTempDir();
  installFakeAgy(binDir, scenario);
  return { binDir, env: buildEnv(binDir) };
}

function promptOf(args) {
  const index = args.indexOf("-p");
  assert.notEqual(index, -1, `expected -p in ${args.join(" ")}`);
  return args[index + 1];
}

function valueOf(args, flag) {
  const index = args.indexOf(flag);
  return index === -1 ? null : args[index + 1];
}

test("resolveAgyBinary prefers AGY_BINARY override", () => {
  assert.equal(resolveAgyBinary({ AGY_BINARY: "/custom/agy" }), "/custom/agy");
  assert.equal(resolveAgyBinary({}), "agy");
});

test("getAgyAvailability reports available with fake agy on PATH", () => {
  const { env } = fakeAgy();

  const status = getAgyAvailability(process.cwd(), { env });
  assert.equal(status.available, true);
  // Why: `-fake` proves the suite is talking to the fixture. Without it a developer machine with
  // a real `agy` on PATH would run real model calls and the tests would still look green.
  assert.match(status.detail, /1\.1\.24-fake/);
});

test("getAgyAuthStatus uses models probe success as logged in", () => {
  const { env } = fakeAgy();

  const auth = getAgyAuthStatus(process.cwd(), { env });
  assert.equal(auth.loggedIn, true);
  assert.equal(auth.source, "models-probe");
});

test("getAgyAuthStatus treats failed models as not logged in", () => {
  const { env } = fakeAgy("not-logged-in");

  const auth = getAgyAuthStatus(process.cwd(), { env });
  assert.equal(auth.loggedIn, false);
  assert.match(auth.detail, /Not logged in|not logged in|failed/i);
});

test("runHeadlessAgent captures stdout and conversation id from fake agy", async () => {
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "check the thing",
    env,
    readOnly: true
  });

  assert.equal(result.status, 0);
  assert.match(result.finalMessage, /Handled the requested task/);
  assert.equal(typeof result.threadId, "string");
  assert.ok(result.threadId.length > 0);
  assert.equal(result.threadId, result.envelope.conversation_id);
  assert.ok(result.args.includes("-p"));
  // Why: without --add-dir the headless agent has no workspace at all and reads/writes land in
  // ~/.gemini/antigravity-cli (VERIFIED). A run without it silently reviews the wrong tree.
  assert.equal(valueOf(result.args, "--add-dir"), cwd);
  // Why: text mode does not return a conversation id, so resume would be impossible.
  assert.equal(valueOf(result.args, "--output-format"), "json");
});

test("read-only runs pass --mode plan --sandbox and never --dangerously-skip-permissions", async () => {
  // Why: headless runs have no user to click Approve. Plan mode is the only real write boundary
  // (--sandbox is a no-op on Windows), so a read-only run that also carries
  // --dangerously-skip-permissions is a review with write access.
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "review the thing",
    env,
    readOnly: true
  });

  assert.equal(valueOf(result.args, "--mode"), "plan");
  assert.ok(result.args.includes("--sandbox"), result.args.join(" "));
  assert.ok(!result.args.includes("--dangerously-skip-permissions"), result.args.join(" "));
  // Why: in plan mode agy answers any prompt with "I created an implementation plan" unless the
  // prompt says otherwise (VERIFIED), so the review text would never reach the user.
  assert.match(promptOf(result.args), READ_ONLY_SUFFIX);
});

test("write runs pass --dangerously-skip-permissions and drop plan mode", async () => {
  // Why: --write is the only thing that may unlock edits. If plan mode leaked into a write run
  // the delegate would silently produce plan artifacts instead of changes.
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "make the change",
    env,
    write: true
  });

  assert.ok(result.args.includes("--dangerously-skip-permissions"), result.args.join(" "));
  assert.ok(!result.args.includes("--mode"), result.args.join(" "));
  assert.doesNotMatch(promptOf(result.args), READ_ONLY_SUFFIX);
});

test("runs never pass legacy flags that agy would reject with exit 2", async () => {
  // Why: agy exits 2 on an unknown flag, so a leftover --permission-mode/--session-id/--agent
  // turns every run into a hard failure with no envelope.
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, { prompt: "anything", env, readOnly: true });

  for (const flag of ["--permission-mode", "--session-id", "--agent", "--always-approve", "-r", "--cwd"]) {
    assert.ok(!result.args.includes(flag), `${flag} must not be passed: ${result.args.join(" ")}`);
  }
});

test("print timeout defaults to 30m and honors AGY_PRINT_TIMEOUT", async () => {
  // Why: agy's own default is 5m, which times out large reviews with an ERROR envelope.
  const { binDir } = fakeAgy();
  const cwd = makeTempDir();

  const byDefault = await runHeadlessAgent(cwd, {
    prompt: "default timeout",
    env: buildEnv(binDir),
    readOnly: true
  });
  assert.equal(valueOf(byDefault.args, "--print-timeout"), "30m");

  const overridden = await runHeadlessAgent(cwd, {
    prompt: "override timeout",
    env: buildEnv(binDir, { AGY_PRINT_TIMEOUT: "45m" }),
    readOnly: true
  });
  assert.equal(valueOf(overridden.args, "--print-timeout"), "45m");
});

test("runHeadlessAgent prefers structured_output over the response text", async () => {
  // Why: structured_output is validated and pruned against the schema; `response` may carry
  // extra keys and unvalidated text. Trusting `response` means shipping a verdict the schema
  // never approved.
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "critique the approach",
    env,
    readOnly: true,
    jsonSchema: { type: "object" }
  });

  assert.equal(result.status, 0);
  assert.equal(result.structuredOutput?.summary, FAKE_REVIEW_SUMMARY);
  assert.match(result.finalMessage, new RegExp(FAKE_RESPONSE_ONLY_SUMMARY.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  assert.notEqual(result.structuredOutput.summary, FAKE_RESPONSE_ONLY_SUMMARY);
});

test("an ERROR envelope on exit 1 fails the run and surfaces the error text", async () => {
  // Why: a failed agy run prints an ERROR envelope on stdout with EMPTY stderr and exit 1.
  // If the bridge only looked at stderr the user would see a blank failure.
  const { env } = fakeAgy("fail-print");
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, { prompt: "will fail", env, readOnly: true });

  assert.notEqual(result.status, 0);
  assert.equal(result.envelope?.status, "ERROR");
  assert.match(result.stderr, /fake agy failed the print run/);
  assert.equal(result.threadId, null);
});

test("a non-SUCCESS envelope fails the run even when agy exits 0", async () => {
  // Why: docs list CANCELED / INTERRUPTED / INVALID / WAITING statuses. Only the exit code being
  // checked would report a cancelled run as a completed one and store its output as a result.
  const binDir = makeTempDir();
  installFakeAgy(binDir);
  const scriptPath = path.join(binDir, "agy.mjs");
  const source = fs
    .readFileSync(scriptPath, "utf8")
    .replace('status: "SUCCESS"', 'status: "CANCELED"');
  fs.writeFileSync(scriptPath, source, "utf8");

  const result = await runHeadlessAgent(makeTempDir(), {
    prompt: "cancelled run",
    env: buildEnv(binDir),
    readOnly: true
  });

  assert.notEqual(result.status, 0, "a CANCELED envelope must not be reported as success");
});

test("a crashed run with no envelope fails instead of reporting raw stderr as an answer", async () => {
  // Why: process-level failure produces no envelope at all. The bridge must not treat the
  // absence of an envelope as an empty successful answer.
  const { env } = fakeAgy("crash-print");
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, { prompt: "will crash", env, readOnly: true });

  assert.notEqual(result.status, 0);
  assert.equal(result.envelope, null);
  assert.equal(result.threadId, null);
  assert.match(result.stderr, /crashed before printing an envelope/);
});

test("resuming a known conversation passes --conversation and keeps the same id", async () => {
  const { env } = fakeAgy();
  const cwd = makeTempDir();
  const conversationId = "11111111-2222-4333-8444-555555555555";

  const result = await runHeadlessAgent(cwd, {
    prompt: "keep going",
    env,
    readOnly: true,
    resumeSessionId: conversationId
  });

  assert.equal(result.status, 0);
  assert.equal(valueOf(result.args, "--conversation"), conversationId);
  assert.equal(result.threadId, conversationId);
});

test("resuming an unknown conversation fails instead of adopting the new one", async () => {
  // Why: agy does NOT error on an unknown --conversation id; it warns on stderr and silently
  // starts a fresh conversation. Adopting that id would tell the user their thread continued
  // when in fact all prior context was lost.
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "keep going",
    env,
    readOnly: true,
    resumeSessionId: MISSING_CONVERSATION_ID
  });

  assert.notEqual(result.status, 0);
  assert.equal(result.threadId, null, "a not-found resume must not record the new conversation id");
  assert.match(result.stderr, /not found/i);
});

test("runHeadlessAgent reports agentPid from the spawned child", async () => {
  const { env } = fakeAgy();
  const cwd = makeTempDir();
  const progressEvents = [];

  const result = await runHeadlessAgent(cwd, {
    prompt: "pid check",
    env,
    readOnly: true,
    onProgress: (event) => progressEvents.push(event)
  });

  assert.equal(typeof result.agentPid, "number");
  assert.ok(result.agentPid > 0);
  assert.ok(progressEvents.some((event) => event?.agentPid === result.agentPid));
  // Why: agy cannot pre-assign a conversation id, so the very first progress event has none.
  // Anything consuming progress must tolerate that instead of recording "undefined".
  const starting = progressEvents.find((event) => event?.phase === "starting");
  assert.ok(starting, "expected a starting progress event");
  assert.ok(starting.threadId == null, `starting event must not invent a conversation id: ${starting.threadId}`);
});

test("runTransfer starts a read-only conversation and returns an agy resume command", async () => {
  const { env } = fakeAgy();
  const cwd = makeTempDir();
  const sourcePath = path.join(makeTempDir(), "sess.jsonl");
  fs.writeFileSync(
    sourcePath,
    [
      JSON.stringify({ type: "user", message: { role: "user", content: "port the plugin" } }),
      JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "done" }] } })
    ].join("\n") + "\n",
    "utf8"
  );

  const result = await runTransfer(cwd, { sourcePath, env });

  assert.equal(result.status, 0);
  assert.ok(result.threadId);
  assert.equal(result.resumeCommand, `agy --conversation ${result.threadId}`);
  assert.match(result.summary, /Loaded the transcript/);
});

test("parseStructuredOutput extracts fenced JSON", () => {
  const raw = 'Here you go:\n```json\n{"verdict":"approve","summary":"ok","findings":[],"next_steps":[]}\n```\n';
  const parsed = parseStructuredOutput(raw);
  assert.equal(parsed.parseError, null);
  assert.equal(parsed.parsed.verdict, "approve");
});

test("parseStructuredOutput does not let fallback clobber canonical fields", () => {
  const parsed = parseStructuredOutput('{"verdict":"approve","summary":"ok","findings":[],"next_steps":[]}', {
    parsed: { verdict: "needs-attention" },
    parseError: "stale",
    rawOutput: "stale",
    status: 7
  });
  assert.equal(parsed.parseError, null);
  assert.equal(parsed.parsed.verdict, "approve");
  assert.equal(parsed.status, 7);
});

test("buildReviewPrompt includes target and focus", () => {
  const prompt = buildReviewPrompt({
    targetLabel: "working tree diff",
    focusText: "auth boundaries",
    collectionGuidance: "Use the repository context below as primary evidence.",
    reviewInput: "## Git Status\n M app.js"
  });
  assert.match(prompt, /working tree diff/);
  assert.match(prompt, /auth boundaries/);
  assert.match(prompt, /Git Status/);
});

const TRANSCRIPT_LINES = [
  JSON.stringify({ type: "user", message: { role: "user", content: "FIRST-QUESTION" } }),
  JSON.stringify({
    type: "assistant",
    message: {
      role: "assistant",
      content: [
        { type: "text", text: "FIRST-ANSWER" },
        { type: "tool_use", name: "Bash", input: { command: "SECRET-TOOL-INPUT" } }
      ]
    }
  }),
  JSON.stringify({
    type: "user",
    message: { role: "user", content: [{ type: "tool_result", content: "SECRET-TOOL-OUTPUT" }] }
  }),
  JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "LAST-ANSWER" }] } })
];

test("buildTranscriptDigest keeps turn order and reduces tool traffic to a marker", () => {
  // Why: the digest is the whole context agy gets. Losing turn order rewrites the history, and
  // replaying tool bodies both blows the budget and hands agy stale command output as fact.
  const digest = buildTranscriptDigest(`${TRANSCRIPT_LINES.join("\n")}\n`);

  assert.match(digest, /## User/);
  assert.match(digest, /## Assistant/);
  assert.ok(
    digest.indexOf("FIRST-QUESTION") < digest.indexOf("FIRST-ANSWER"),
    "user turn must come before the assistant answer"
  );
  assert.ok(
    digest.indexOf("FIRST-ANSWER") < digest.indexOf("LAST-ANSWER"),
    "turns must stay in transcript order"
  );
  assert.match(digest, /\[tool: Bash\]/);
  assert.doesNotMatch(digest, /SECRET-TOOL-INPUT/);
  assert.doesNotMatch(digest, /SECRET-TOOL-OUTPUT/);
});

test("buildTranscriptDigest truncates from the front and says so", () => {
  // Why: the recent turns are the ones that matter for "where does the work stand". Truncating
  // from the end would hand agy an outdated view and it would resume the wrong task.
  const digest = buildTranscriptDigest(`${TRANSCRIPT_LINES.join("\n")}\n`, { maxChars: 80 });

  assert.ok(digest.length <= 80, `digest should respect maxChars, got ${digest.length}`);
  assert.match(digest, /\[\.\.\. earlier turns omitted \.\.\.\]/);
  assert.match(digest, /LAST-ANSWER/);
  assert.doesNotMatch(digest, /FIRST-QUESTION/);
});

test("live agy --help advertises the flags the bridge builds (opt-in, AGY_LIVE_SMOKE=1)", () => {
  // Hermetic by default: this only runs when a maintainer opts in with AGY_LIVE_SMOKE=1. It is a
  // contract-drift detector against the real CLI, never part of `npm test`.
  if (process.env.AGY_LIVE_SMOKE !== "1") {
    return;
  }
  const help = runCommand("agy", ["--help"], { cwd: process.cwd() });
  if (help.error?.code === "ENOENT" || help.status !== 0) {
    return;
  }
  const text = `${help.stdout}\n${help.stderr}`;
  for (const flag of [
    "-p",
    "--print",
    "--conversation",
    "--add-dir",
    "--output-format",
    "--json-schema",
    "--mode",
    "--sandbox",
    "--dangerously-skip-permissions",
    "--print-timeout",
    "--effort"
  ]) {
    assert.match(text, new RegExp(flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  }
});

test("resolveClaudeSessionPath honors CLAUDE_CONFIG_DIR and refuses paths outside it", () => {
  // Why: this machine runs Claude Code with CLAUDE_CONFIG_DIR=~/.claude-account-b. Hard-coding
  // ~/.claude makes /agy:import unusable there. The containment check is what keeps `--source`
  // from turning the import command into an arbitrary-file reader.
  const configDir = makeTempDir();
  const projects = path.join(configDir, "projects", "demo");
  fs.mkdirSync(projects, { recursive: true });
  const sessionPath = path.join(projects, "sess.jsonl");
  fs.writeFileSync(sessionPath, '{"type":"user","message":{"role":"user","content":"hi"}}\n', "utf8");

  const outsidePath = path.join(makeTempDir(), "outside.jsonl");
  fs.writeFileSync(outsidePath, "{}\n", "utf8");

  const driverDir = makeTempDir();
  const driver = path.join(driverDir, "driver.mjs");
  const moduleUrl = new URL("../plugins/agy/scripts/lib/claude-session-transfer.mjs", import.meta.url).href;
  fs.writeFileSync(
    driver,
    [
      `const { resolveClaudeSessionPath } = await import(${JSON.stringify(moduleUrl)});`,
      "const [source] = process.argv.slice(2);",
      "try {",
      "  process.stdout.write(JSON.stringify({ ok: true, path: resolveClaudeSessionPath(process.cwd(), { source }) }));",
      "} catch (error) {",
      "  process.stdout.write(JSON.stringify({ ok: false, message: String(error.message) }));",
      "}"
    ].join("\n"),
    "utf8"
  );

  const inside = run("node", [driver, sessionPath], {
    cwd: driverDir,
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }
  });
  assert.equal(inside.status, 0, inside.stderr);
  const insidePayload = JSON.parse(inside.stdout);
  assert.equal(insidePayload.ok, true, insidePayload.message);
  assert.equal(fs.realpathSync(insidePayload.path), fs.realpathSync(sessionPath));

  const outside = run("node", [driver, outsidePath], {
    cwd: driverDir,
    env: { ...process.env, CLAUDE_CONFIG_DIR: configDir }
  });
  assert.equal(outside.status, 0, outside.stderr);
  assert.equal(JSON.parse(outside.stdout).ok, false, "a transcript outside the projects dir must be rejected");
});
