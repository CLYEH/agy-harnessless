import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "agy");

function read(relativePath) {
  return fs.readFileSync(path.join(PLUGIN_ROOT, relativePath), "utf8");
}

test("command and Claude skill surfaces are complete and do not expose continue", () => {
  const commandFiles = fs.readdirSync(path.join(PLUGIN_ROOT, "commands")).sort();
  assert.deepEqual(commandFiles, ["delegate.md", "stop.md"]);

  const skillDirs = fs.readdirSync(path.join(PLUGIN_ROOT, "skills")).sort();
  assert.deepEqual(skillDirs, [
    "agy-delegate-runtime",
    "agy-run-output",
    "check",
    "critique",
    "import",
    "media",
    "review",
    "runs",
    "show"
  ]);

  // Every migrated/auto-invocable skill must stay model-invocable (no disable-model-invocation: true)
  // so Claude Code can trigger it from natural language while still exposing /agy:<name>.
  for (const skillName of ["check", "critique", "import", "media", "review", "runs", "show"]) {
    const source = read(`skills/${skillName}/SKILL.md`);
    assert.match(source, new RegExp(`^name:\\s*${skillName}\\s*$`, "m"));
    assert.match(source, /^description:\s*\S+/m);
    assert.doesNotMatch(source, /^disable-model-invocation:\s*true\b/m);
  }

  // Destructive /agy:stop remains a user-only command so the model cannot cancel runs unprompted.
  const stopCmd = read("commands/stop.md");
  assert.match(stopCmd, /^disable-model-invocation:\s*true\b/m);
});

test("plugin surfaces use /agy names and the agy binary, with no upstream names left", () => {
  // Why: the command and skill text is the only contract Claude Code reads. A stale name here
  // routes the model to a command that does not exist, and the run silently never happens.
  const files = [
    "commands/delegate.md",
    "commands/stop.md",
    "agents/agy-delegate.md",
    "hooks/hooks.json",
    "skills/agy-delegate-runtime/SKILL.md",
    "skills/agy-run-output/SKILL.md",
    "skills/check/SKILL.md",
    "skills/review/SKILL.md",
    "skills/critique/SKILL.md",
    "skills/import/SKILL.md",
    "skills/media/SKILL.md",
    "skills/runs/SKILL.md",
    "skills/show/SKILL.md",
    "scripts/agy-bridge.mjs"
  ];

  for (const file of files) {
    const source = read(file);
    assert.doesNotMatch(source, /\bcodex\b/i, `${file} should not mention codex`);
    assert.doesNotMatch(source, /codex-companion/, `${file} should not reference codex-companion`);
    assert.doesNotMatch(source, /\bgrok\b/i, `${file} should not mention grok`);
  }

  const bridge = read("scripts/agy-bridge.mjs");
  assert.match(bridge, /agy-bridge/);
  assert.match(bridge, /AGY_BINARY|resolveAgyBinary|getAgyAvailability/);
  assert.doesNotMatch(bridge, /enable-review-gate|stopReviewGate|stop-review-gate/);

  const review = read("skills/review/SKILL.md");
  assert.match(review, /\/agy:review/);
  assert.match(review, /agy-bridge\.mjs" review/);
  assert.match(review, /AskUserQuestion/);
  assert.match(review, /run_in_background:\s*true/);
  assert.match(review, /review --background/);
  assert.match(review, /Prefer the bridge's own detached worker/i);
  assert.match(review, /Bridge `--background` owns the long-running process group/i);
  assert.doesNotMatch(review, /is what actually detaches the run/);
  assert.match(review, /Do not fix issues/i);
  assert.match(review, /return Antigravity's output verbatim to the user/i);
  assert.match(review, /The bridge script parses `--wait` and `--background`/);
  assert.match(review, /\(Recommended\)/);
  assert.match(review, /--model <model>/);
  assert.match(review, /--effort <low\|medium\|high\|xhigh\|max>/);
  assert.match(review, /--add-dir <dir>/);
  // Why: review must advertise the read-only boundary it actually runs under. If this text ever
  // says something weaker than plan mode, a "review" could start editing the repository.
  assert.match(review, /--mode plan/);

  const critique = read("skills/critique/SKILL.md");
  assert.match(critique, /\/agy:critique/);
  assert.match(critique, /critique --background/);
  assert.match(critique, /uses the same review target selection as `\/agy:review`/i);
  assert.match(critique, /can still take extra focus text after the flags/i);
  assert.match(critique, /--model <model>/);
  assert.match(critique, /--effort <low\|medium\|high\|xhigh\|max>/);
  assert.match(critique, /--add-dir <dir>/);

  const delegate = read("commands/delegate.md");
  assert.match(delegate, /subagent_type: "agy:agy-delegate"/);
  assert.match(delegate, /do not call `Skill\(agy:agy-delegate\)`/i);
  assert.doesNotMatch(delegate, /^context:\s*fork\b/m);
  assert.match(delegate, /run-resume-candidate --json/);
  assert.match(delegate, /Continue current Antigravity thread/);
  assert.match(delegate, /Start a new Antigravity thread/);

  const agent = read("agents/agy-delegate.md");
  assert.match(agent, /agy-bridge\.mjs" run/);
  assert.match(agent, /--resume-last/);
  assert.match(agent, /thin forwarding wrapper/i);
  // Why: the delegate defaults to a write-capable run. The agent file has to name the flag that
  // grants it, so nobody "simplifies" --write into an always-on skip-permissions default.
  assert.match(agent, /--dangerously-skip-permissions/);

  const hooks = read("hooks/hooks.json");
  assert.match(hooks, /SessionStart/);
  assert.match(hooks, /SessionEnd/);
  assert.doesNotMatch(hooks, /stop-review-gate-hook\.mjs/);
  assert.doesNotMatch(hooks, /"Stop"/);
  assert.match(hooks, /session-lifecycle-hook\.mjs/);

  const importCmd = read("skills/import/SKILL.md");
  assert.match(importCmd, /agy --conversation <id>/);
  assert.match(importCmd, /agy-bridge\.mjs" import/);
  assert.match(importCmd, /--include-tools/);

  const mediaSkill = read("skills/media/SKILL.md");
  assert.match(mediaSkill, /agy-bridge\.mjs" run/);
  assert.match(mediaSkill, /generate_image/);
  assert.match(mediaSkill, /--add-dir/);

  const check = read("skills/check/SKILL.md");
  assert.match(check, /agy-bridge\.mjs" check --json/);
  assert.doesNotMatch(check, /enable-review-gate|disable-review-gate/);
  // Why: /agy:check is where an unauthenticated user lands. It must name the real probe.
  assert.match(check, /agy models/);

  const readme = fs.readFileSync(path.join(ROOT, "README.md"), "utf8");
  assert.match(readme, /### `\/agy:check`/);
  assert.match(readme, /### `\/agy:review`/);
  assert.match(readme, /### `\/agy:critique`/);
  assert.match(readme, /### `\/agy:delegate`/);
  assert.match(readme, /### `\/agy:media`/);
  assert.match(readme, /### `\/agy:import`/);
  assert.match(readme, /### `\/agy:runs`/);
  assert.match(readme, /### `\/agy:show`/);
  assert.match(readme, /### `\/agy:stop`/);
  assert.match(readme, /--include-tools/);
  assert.match(readme, /plugin install agy@antigravity-cli/);
  assert.match(readme, /codex plugin marketplace add CLYEH\/agy-harnessless/);
  assert.match(readme, /codex plugin add agy@antigravity-cli/);
  assert.match(readme, /AGY_BINARY/);
  assert.match(readme, /AGY_PRINT_TIMEOUT/);
  assert.match(readme, /AGY_PLUGIN_DATA/);
  assert.match(readme, /CLAUDE_CONFIG_DIR/);
  assert.doesNotMatch(readme, /codex-companion|openai-codex|\/codex:/i);
  assert.doesNotMatch(readme, /review-gate|enable-review-gate/i);
});

test("runtime skill only forwards run once", () => {
  const runtimeSkill = read("skills/agy-delegate-runtime/SKILL.md");
  assert.match(runtimeSkill, /agy-bridge\.mjs" run "<raw arguments>"/);
  assert.match(runtimeSkill, /Use `run` for every delegate request/i);
  assert.match(runtimeSkill, /run --resume-last/i);
  assert.match(runtimeSkill, /Do not call `check`, `review`, `critique`, `runs`, `show`, or `stop`/);
  assert.match(runtimeSkill, /natural-language task text/);
  // Why: the skill is what tells the delegate which permission mode it is asking for. If it
  // stops distinguishing --write from the read-only default, every delegate run becomes writable.
  assert.match(runtimeSkill, /--dangerously-skip-permissions/);
  assert.match(runtimeSkill, /--mode plan --sandbox/);

  const resultHandling = read("skills/agy-run-output/SKILL.md");
  assert.match(
    resultHandling,
    /do not turn a failed or incomplete Antigravity run into a Claude-side implementation attempt/i
  );
  assert.match(
    resultHandling,
    /if Antigravity was never successfully invoked, do not generate a substitute answer at all/i
  );
});
