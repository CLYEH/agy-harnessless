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
import { makeTempDir, run, writeExecutable } from "./helpers.mjs";
import {
  DIRECT_ANSWER_SUFFIX,
  READ_ONLY_PREAMBLE,
  READ_ONLY_SETTINGS,
  buildReviewPrompt,
  getAgyAuthStatus,
  getAgyAvailability,
  getAgyUsage,
  listAgyAgents,
  listAgyConversations,
  listAgyModels,
  parseAgentsOutput,
  parseConversationsOutput,
  parseModelsOutput,
  parseStructuredOutput,
  parseUsageOutput,
  resolveAgyBinary,
  resolveAgyCommand,
  runHeadlessAgent,
  runTransfer
} from "../plugins/agy/scripts/lib/agy.mjs";
import { buildTranscriptDigest } from "../plugins/agy/scripts/lib/claude-session-transfer.mjs";
import { runCommand } from "../plugins/agy/scripts/lib/process.mjs";

const READ_ONLY_SUFFIX = /Respond directly with your final answer\. Do not create an implementation plan artifact\./;

/**
 * A read-only prompt is framed on both ends: the preamble states the no-write rule before agy
 * reads the task, the suffix stops plan mode from answering with a plan artifact. Position is
 * part of the contract — a preamble buried in the middle of a large review prompt is one more
 * paragraph the model skims past.
 */
function assertReadOnlyFraming(prompt, label) {
  assert.ok(
    prompt.startsWith(READ_ONLY_PREAMBLE),
    `${label}: prompt must open with the read-only preamble, got: ${JSON.stringify(prompt.slice(0, 160))}`
  );
  assert.ok(
    prompt.trimEnd().endsWith(DIRECT_ANSWER_SUFFIX),
    `${label}: prompt must close with the direct-answer suffix, got: ${JSON.stringify(prompt.slice(-160))}`
  );
}

function lastFakeAgyArgv(logPath) {
  const printRun = fs
    .readFileSync(logPath, "utf8")
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line))
    .reverse()
    .find((entry) => entry.argv?.includes("-p"));
  assert.ok(printRun, "expected a headless agy -p invocation");
  return printRun.argv;
}

/**
 * PATH for a bare-name resolution test. `process.env` is deliberately NOT spread in: the
 * developer's real `agy.exe` is on PATH here, and a lookup that reached it would make the test
 * pass for the wrong reason (and, on a machine without agy, fail for the wrong reason). Both
 * spellings are set because a plain object is case-sensitive while win32 `process.env` is not.
 */
function pathOnlyEnv(...dirs) {
  const value = dirs.join(path.delimiter);
  return {
    PATH: value,
    Path: value,
    PATHEXT: process.env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD"
  };
}

function samePath(a, b) {
  return fs.realpathSync.native(a) === fs.realpathSync.native(b);
}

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

// resolveAgyCommand is the single place that decides HOW agy is launched. Every row below is a
// production path, and the shell flag is the load-bearing part: prompts carry quotes, `$`,
// backticks, `%` and newlines, so anything spawned through a shell corrupts them (or worse, runs
// them). See docs/CROSS-PLATFORM.md "Spawning" and docs/PORT-MAP.md "resolveAgyCommand".

test("resolveAgyCommand runs a .mjs/.cjs/.js binary through node without a shell", () => {
  // Why: this row is what makes the test fixture hermetic on all three platforms. On Windows
  // nothing but a PE image can be spawned with shell:false, so the fake agy has to be a script.
  for (const extension of ["mjs", "cjs", "js"]) {
    const script = path.join(makeTempDir(), `agy.${extension}`);
    const resolved = resolveAgyCommand({ AGY_BINARY: script });
    assert.equal(resolved.command, process.execPath, extension);
    assert.deepEqual(resolved.prefixArgs, [script], extension);
    assert.equal(resolved.shell, false, extension);
  }
});

test("resolveAgyCommand spawns an absolute AGY_BINARY directly without a shell", () => {
  // Why: an absolute Windows path handed to a shell under Git Bash loses its backslashes
  // (`C:\\Users\\...` arrives as `C:Users...`) and the run fails with "command not found"
  // (VERIFIED, Phase 2).
  const binary = path.join(makeTempDir(), process.platform === "win32" ? "agy.exe" : "agy");
  const resolved = resolveAgyCommand({ AGY_BINARY: binary });

  assert.equal(resolved.command, binary);
  assert.deepEqual(resolved.prefixArgs, []);
  assert.equal(resolved.shell, false);
});

// The `platform` parameter exists so these rows run on every runner (docs/PORT-MAP.md
// "resolveAgyCommand"). Without it the win32 rows are dead code on ubuntu/macos and the POSIX
// row is dead code here, which is exactly how a platform-specific regression ships green.

test("resolveAgyCommand resolves a bare name found on PATH to an absolute path without a shell", () => {
  // Why: this is the production path (AGY_BINARY unset). Resolving it here keeps the headless
  // spawn at shell:false, which is what protects prompt text on Windows, and avoids Node's
  // DEP0190 shell-with-args deprecation.
  const binDir = makeTempDir();
  const expected = path.join(binDir, "agy.exe");
  fs.writeFileSync(expected, "");

  const resolved = resolveAgyCommand(pathOnlyEnv(binDir), null, "win32");

  assert.ok(path.isAbsolute(resolved.command), `expected an absolute path, got ${resolved.command}`);
  assert.ok(samePath(resolved.command, expected), `${resolved.command} !== ${expected}`);
  assert.deepEqual(resolved.prefixArgs, []);
  assert.equal(resolved.shell, false);
});

test("resolveAgyCommand accepts a bare POSIX name only when it carries the executable bit", () => {
  // Why: on POSIX the only thing that separates the real `agy` from a same-named data file in an
  // earlier PATH entry is the executable bit. Resolving a non-executable file would make every
  // run fail with EACCES while `check` claims agy is installed.
  const executableDir = makeTempDir();
  const executable = path.join(executableDir, "agy");
  writeExecutable(executable, "#!/bin/sh\nexit 0\n");

  const resolved = resolveAgyCommand(pathOnlyEnv(executableDir), null, "linux");

  assert.ok(samePath(resolved.command, executable), `${resolved.command} !== ${executable}`);
  assert.deepEqual(resolved.prefixArgs, []);
  assert.equal(resolved.shell, false);

  // The negative half needs a file the OS really refuses to execute. Windows has no executable
  // bit — fs.accessSync(X_OK) succeeds for every readable file there — so asserting it on win32
  // would only pin the behaviour of the test's own chmod, not the runtime's check. It runs on
  // the POSIX cells of the CI matrix, which is where the branch is reachable in production.
  if (process.platform !== "win32") {
    const plainDir = makeTempDir();
    fs.writeFileSync(path.join(plainDir, "agy"), "not an executable\n", { mode: 0o644 });

    const unresolved = resolveAgyCommand(pathOnlyEnv(plainDir), null, "linux");

    assert.equal(unresolved.command, "agy", "a non-executable file must not be adopted as agy");
    assert.equal(unresolved.shell, null);
  }
});

test("resolveAgyCommand keeps the shell for a bare name that only resolves to a .cmd shim", () => {
  // Why: Node >= 18.20.2 refuses to spawn a .cmd/.bat with shell:false (EINVAL), so the probes
  // (`--version`, `models`) can only reach a shim through a shell. Those argv are fixed strings.
  // The prompt-carrying path is refused instead — see the test below.
  const binDir = makeTempDir();
  fs.writeFileSync(path.join(binDir, "agy.cmd"), "@echo off\r\n");

  const resolved = resolveAgyCommand(pathOnlyEnv(binDir), null, "win32");

  assert.equal(resolved.shell, true);
  assert.deepEqual(resolved.prefixArgs, []);
  assert.match(resolved.command, /agy\.cmd$/i);
});

test("runHeadlessAgent refuses a .cmd/.bat shim instead of pushing the prompt through a shell", async () => {
  // Why: with shell:true Node concatenates the argv into one command line and the shell re-parses
  // it. The headless argv carries the prompt — a full git diff for review/critique, arbitrary user
  // text for delegate — so `&`, `|`, `>`, `^`, `%VAR%` and newlines inside repository content would
  // be interpreted by cmd.exe instead of reaching agy (BatBadBut, CVE-2024-27980). Repository
  // content is attacker-controlled when reviewing a branch or a pull request, so this run must not
  // start at all. A .cmd named binary is used on POSIX too: the extension, not the OS, is the rule.
  const binDir = makeTempDir();
  const marker = path.join(binDir, "shim-was-executed.txt");
  const shimPath = path.join(binDir, "agy.cmd");
  if (process.platform === "win32") {
    fs.writeFileSync(shimPath, `@echo off\r\n@echo ran > "${marker}"\r\n`);
  } else {
    writeExecutable(shimPath, `#!/bin/sh\necho ran > "${marker}"\n`);
  }

  const env = { ...pathOnlyEnv(binDir), AGY_BINARY: "agy.cmd" };

  await assert.rejects(
    async () =>
      runHeadlessAgent(makeTempDir(), {
        prompt: "review this diff: %PATH% & echo pwned",
        env,
        readOnly: true
      }),
    /AGY_BINARY must point at the real agy executable, not a \.cmd\/\.bat shim/
  );
  assert.equal(
    fs.existsSync(marker),
    false,
    "the shim must never be executed: a shell would have parsed the prompt"
  );
});

test("resolveAgyCommand leaves the shell decision to the caller when the bare name is not found", () => {
  // Why: `shell: null` means "keep the call site's own default". A not-found agy must still
  // reach `check` as a plain ENOENT ("agy not found") instead of being rewritten into some other
  // command, and the headless spawn must not be pushed behind a shell as a side effect.
  const resolved = resolveAgyCommand(pathOnlyEnv(makeTempDir()));

  assert.equal(resolved.command, "agy");
  assert.deepEqual(resolved.prefixArgs, []);
  assert.equal(resolved.shell, null);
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
  assert.equal(auth.modelCount, 8);
  assert.doesNotMatch(auth.detail, /\t/);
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
  // Why: stream-json captures conversation_id immediately from `init` and streams live progress.
  assert.equal(valueOf(result.args, "--output-format"), "stream-json");
});

test("read-only runs pass --mode plan --sandbox --settings and never --dangerously-skip-permissions", async () => {
  // Why: headless runs have no user to click Approve. On agy 1.5+, ephemeral `--settings` deny
  // rules (`write_file(*)`, `edit_file(*)`) hard-block file edits at the harness layer alongside
  // `--mode plan --sandbox`, the READ-ONLY preamble, and post-run change detection.
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "review the thing",
    env,
    readOnly: true
  });

  assert.equal(valueOf(result.args, "--mode"), "plan");
  assert.ok(result.args.includes("--sandbox"), result.args.join(" "));
  assert.equal(valueOf(result.args, "--settings"), JSON.stringify(READ_ONLY_SETTINGS));
  assert.ok(!result.args.includes("--dangerously-skip-permissions"), result.args.join(" "));
  // Why: in plan mode agy answers any prompt with "I created an implementation plan" unless the
  // prompt says otherwise (VERIFIED), so the review text would never reach the user.
  assert.match(promptOf(result.args), READ_ONLY_SUFFIX);
});

test("the read-only preamble spells out the no-write rule", () => {
  // Why: this string is the only thing that made agy refuse to write in the contract probe
  // (2/2 samples BLOCKED without touching the repo). Softening it to something polite would
  // leave read-only runs with no mitigation at all, and every other test here would still pass
  // because they only check where the preamble sits, not what it says.
  assert.ok(READ_ONLY_PREAMBLE.startsWith("READ-ONLY RUN."), READ_ONLY_PREAMBLE);
  assert.match(READ_ONLY_PREAMBLE, /must not create, modify, or delete any file/);
  assert.match(READ_ONLY_PREAMBLE, /must not run commands that change repository state/);
  assert.match(READ_ONLY_PREAMBLE, /describe the change instead of making it/);
  assert.match(DIRECT_ANSWER_SUFFIX, READ_ONLY_SUFFIX);
});

test("read-only runs frame the prompt with the read-only preamble and the direct-answer suffix", async () => {
  // Why: agy does not enforce read-only (VERIFIED: `--mode plan --sandbox` still called
  // write_to_file and created a file). The preamble is the mitigation that held, so a read-only
  // run whose prompt is not framed by it is a review with write access in practice.
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "AUDIT-THE-THING",
    env,
    readOnly: true
  });

  const prompt = promptOf(result.args);
  assertReadOnlyFraming(prompt, "read-only run");
  // The caller's own task text still has to survive the framing.
  assert.match(prompt, /AUDIT-THE-THING/);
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
  assert.ok(!result.args.includes("--settings"), result.args.join(" "));
  assert.doesNotMatch(promptOf(result.args), READ_ONLY_SUFFIX);
});

test("write runs carry neither the read-only preamble nor the direct-answer suffix", async () => {
  // Why: /agy:delegate --write is asked to change the repository. Telling it "you must not
  // create, modify, or delete any file" in the same prompt makes the model refuse the task, and
  // the direct-answer suffix would ban the plan it may legitimately need to write.
  const { env } = fakeAgy();
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "MAKE-THE-CHANGE",
    env,
    write: true
  });

  const prompt = promptOf(result.args);
  assert.equal(prompt.trim(), "MAKE-THE-CHANGE");
  assert.ok(!prompt.includes(READ_ONLY_PREAMBLE), prompt);
  assert.ok(!prompt.includes(DIRECT_ANSWER_SUFFIX), prompt);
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
  const { binDir } = fakeAgy();
  const fakeAgyLog = path.join(makeTempDir(), "fake-agy.log");
  const env = buildEnv(binDir, { FAKE_AGY_LOG: fakeAgyLog });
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

  // Why: /agy:import loads context, it does not authorise edits. The transcript it ships can
  // contain "now change X" instructions from the Claude session, so the read-only framing is the
  // only thing standing between an import and agy acting on someone else's old plan.
  const argv = lastFakeAgyArgv(fakeAgyLog);
  assert.equal(valueOf(argv, "--mode"), "plan");
  assert.ok(!argv.includes("--dangerously-skip-permissions"), argv.join(" "));
  assertReadOnlyFraming(promptOf(argv), "transfer");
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

test("parseModelsOutput handles tab-separated display names and bare slugs", () => {
  const models = parseModelsOutput("gemini-4-neon-high\tGemini 4 Neon (High)\nbare-model\n");
  assert.deepEqual(models, [
    { id: "gemini-4-neon-high", name: "Gemini 4 Neon (High)" },
    { id: "bare-model", name: "bare-model" }
  ]);
});

test("listAgyModels filters models by query terms", () => {
  const { env } = fakeAgy();
  const report = listAgyModels(process.cwd(), { env, query: "claude opus" });
  assert.equal(report.total, 8);
  assert.equal(report.matched, 1);
  assert.equal(report.models[0].id, "claude-opus-4-6-thinking");
});

test("parseConversationsOutput parses rows and sorts newest-first", () => {
  const sample = [
    "Saved conversations: 2 (total 6.0 MB)",
    "",
    "ID                                    SIZE      MODIFIED          STATUS  TITLE",
    "11111111-1111-4111-8111-111111111111  141.8 KB  2026-05-20 12:43  idle    Older Topic",
    "33333333-3333-4333-8333-333333333333  5.8 MB    2026-12-07 11:21  active  Newer Topic",
    "",
    "Showing 2 of 2 conversations (use --limit 0 to show all)."
  ].join("\n");

  const parsed = parseConversationsOutput(sample);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].id, "33333333-3333-4333-8333-333333333333");
  assert.equal(parsed[0].status, "active");
  assert.equal(parsed[1].id, "11111111-1111-4111-8111-111111111111");
});

test("listAgyConversations searches title, ID, status, and deep transcript contents", () => {
  const { binDir } = fakeAgy();
  const agyHome = makeTempDir();
  const transcriptDir = path.join(
    agyHome,
    "brain",
    "22222222-2222-4222-8222-222222222222",
    ".system_generated",
    "logs"
  );
  fs.mkdirSync(transcriptDir, { recursive: true });
  fs.writeFileSync(
    path.join(transcriptDir, "transcript.jsonl"),
    JSON.stringify({ role: "user", text: "debug the hidden-quantum-cache bug" }) + "\n",
    "utf8"
  );
  const env = buildEnv(binDir, { AGY_HOME: agyHome });

  const byTitle = listAgyConversations(process.cwd(), { env, query: "indoor floor" });
  assert.equal(byTitle.total, 3);
  assert.equal(byTitle.matched, 1);
  assert.equal(byTitle.conversations[0].id, "11111111-1111-4111-8111-111111111111");
  assert.equal(byTitle.conversations[0].matchSource, "title");

  const byStatus = listAgyConversations(process.cwd(), { env, status: "active" });
  assert.equal(byStatus.matched, 1);
  assert.equal(byStatus.conversations[0].id, "33333333-3333-4333-8333-333333333333");

  const shallowMiss = listAgyConversations(process.cwd(), { env, query: "hidden-quantum-cache" });
  assert.equal(shallowMiss.matched, 0);

  const deepHit = listAgyConversations(process.cwd(), { env, query: "hidden-quantum-cache", deep: true });
  assert.equal(deepHit.matched, 1);
  assert.equal(deepHit.conversations[0].id, "22222222-2222-4222-8222-222222222222");
  assert.equal(deepHit.conversations[0].matchSource, "transcript");
  assert.match(deepHit.conversations[0].snippet, /hidden-quantum-cache/);
});

test("runHeadlessAgent streams conversation_id from init and live tool step progress", async () => {
  const { env } = fakeAgy();
  const cwd = makeTempDir();
  const events = [];

  const result = await runHeadlessAgent(cwd, {
    prompt: "inspect src/app.js",
    env,
    readOnly: true,
    onProgress: (event) => events.push(event)
  });

  assert.equal(result.status, 0);
  const ready = events.find((e) => typeof e?.message === "string" && e.message.startsWith("Session ready"));
  assert.ok(ready, `expected Session ready progress event: ${JSON.stringify(events)}`);
  assert.equal(ready.threadId, result.threadId);
  const toolEvent = events.find((e) => typeof e?.message === "string" && e.message.includes("view_file"));
  assert.ok(toolEvent, `expected live tool progress event: ${JSON.stringify(events)}`);
  assert.equal(toolEvent.phase, "investigating");
});

test("runHeadlessAgent falls back gracefully when an older agy rejects --settings", async () => {
  const { env } = fakeAgy("legacy-no-settings");
  const cwd = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "audit on legacy agy",
    env,
    readOnly: true
  });

  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.args.includes("--settings"), result.args.join(" "));
  assert.match(result.finalMessage, /Handled the requested task/);
});

test("runHeadlessAgent forwards repeatable addDirs and optional agent/project/remoteAgent flags", async () => {
  const { env } = fakeAgy();
  const cwd = makeTempDir();
  const extraDir = makeTempDir();

  const result = await runHeadlessAgent(cwd, {
    prompt: "compare repos",
    env,
    readOnly: true,
    addDirs: [extraDir, cwd],
    agent: "architect",
    project: "proj-42",
    remoteAgent: true
  });

  assert.equal(result.status, 0);
  const addDirs = [];
  for (let i = 0; i < result.args.length; i += 1) {
    if (result.args[i] === "--add-dir") {
      addDirs.push(result.args[i + 1]);
    }
  }
  assert.equal(addDirs.length, 2, `expected deduplicated addDirs, got ${JSON.stringify(addDirs)}`);
  assert.equal(valueOf(result.args, "--agent"), "architect");
  assert.equal(valueOf(result.args, "--project"), "proj-42");
  assert.ok(result.args.includes("--remote-agent"));
});

test("getAgyUsage and listAgyAgents parse structured CLI outputs", () => {
  const { env } = fakeAgy();

  const usage = getAgyUsage(process.cwd(), { env });
  assert.equal(usage.groups.length, 1);
  assert.equal(usage.groups[0].name, "Gemini Models");
  assert.equal(usage.groups[0].buckets[0].remainingPercent, 93);

  const textUsage = parseUsageOutput("Gemini Models\tWeekly Limit Remaining\t88%\t2026-12-13T03:18:37Z\n");
  assert.equal(textUsage.groups[0].buckets[0].remainingPercent, 88);

  const agents = listAgyAgents(process.cwd(), { env });
  assert.equal(agents.total, 2);
  assert.equal(agents.agents[0].name, "reviewer");
  assert.deepEqual(parseAgentsOutput("No agents defined.\n"), []);
});
