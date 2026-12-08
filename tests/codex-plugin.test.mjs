import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_ROOT = path.join(ROOT, "plugins", "agy");

function readNoBomJson(filePath) {
  const raw = fs.readFileSync(filePath, "utf8");
  assert.notEqual(raw.charCodeAt(0), 0xfeff, `${filePath} must not contain a UTF-8 BOM`);
  return JSON.parse(raw);
}

test("Codex marketplace manifest is valid and points at plugins/agy", () => {
  const marketplacePath = path.join(ROOT, ".agents", "plugins", "marketplace.json");
  const marketplace = readNoBomJson(marketplacePath);

  assert.equal(marketplace.name, "antigravity-cli");
  assert.equal(typeof marketplace.interface?.displayName, "string");
  assert.ok(Array.isArray(marketplace.plugins) && marketplace.plugins.length >= 1);

  const agyEntry = marketplace.plugins.find((entry) => entry.name === "agy");
  assert.ok(agyEntry, "expected agy plugin entry in .agents/plugins/marketplace.json");
  assert.deepEqual(agyEntry.source, { source: "local", path: "./plugins/agy" });
  assert.equal(agyEntry.policy?.installation, "AVAILABLE");
  assert.equal(agyEntry.policy?.authentication, "ON_USE");
  assert.equal(typeof agyEntry.category, "string");

  const resolvedPluginDir = path.resolve(ROOT, agyEntry.source.path);
  assert.equal(fs.existsSync(path.join(resolvedPluginDir, ".codex-plugin", "plugin.json")), true);
});

test("Codex plugin manifest conforms to schema constraints and matches Claude plugin version", () => {
  const codexPlugin = readNoBomJson(path.join(PLUGIN_ROOT, ".codex-plugin", "plugin.json"));
  const claudePlugin = readNoBomJson(path.join(PLUGIN_ROOT, ".claude-plugin", "plugin.json"));

  assert.equal(codexPlugin.name, "agy");
  assert.equal(codexPlugin.version, claudePlugin.version);
  assert.equal(codexPlugin.skills, "./codex-skills/");
  assert.ok(typeof codexPlugin.interface?.displayName === "string");
  assert.ok(
    typeof codexPlugin.interface?.shortDescription === "string" &&
      codexPlugin.interface.shortDescription.length > 0 &&
      codexPlugin.interface.shortDescription.length <= 30,
    `shortDescription must be <= 30 chars, got: ${JSON.stringify(codexPlugin.interface?.shortDescription)}`
  );

  for (const relPath of [
    codexPlugin.skills,
    codexPlugin.interface?.logo,
    codexPlugin.interface?.composerIcon
  ]) {
    assert.ok(relPath?.startsWith("./"), `manifest path must start with ./: ${relPath}`);
    assert.ok(!relPath.split("/").includes(".."), `manifest path must not traverse upward: ${relPath}`);
    assert.equal(fs.existsSync(path.resolve(PLUGIN_ROOT, relPath)), true, `missing asset/path: ${relPath}`);
  }
});

test("Codex skills are isolated from Claude Code skills and resolve the shared bridge cleanly", () => {
  // Claude Code's skills/ directory stays isolated from Codex's codex-skills/ directory.
  const claudeSkills = fs.readdirSync(path.join(PLUGIN_ROOT, "skills")).sort();
  assert.deepEqual(claudeSkills, [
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

  const codexSkillsDir = path.join(PLUGIN_ROOT, "codex-skills");
  const codexSkills = fs.readdirSync(codexSkillsDir).sort();
  assert.deepEqual(codexSkills, ["agy", "agy-critique", "agy-delegate", "agy-import", "agy-media", "agy-review"]);

  for (const skillName of codexSkills) {
    const skillDir = path.join(codexSkillsDir, skillName);
    const skillText = fs.readFileSync(path.join(skillDir, "SKILL.md"), "utf8");
    assert.match(skillText, new RegExp(`^name:\\s*${skillName}\\s*$`, "m"));
    assert.match(skillText, /^description:\s*\S+/m);
    assert.match(skillText, /\.\.\/\.\.\/scripts\/agy-bridge\.mjs/);
    assert.match(skillText, /AGY_BRIDGE_SCRIPT/);
    assert.match(skillText, /\bagy-bridge\b/);
    // Codex and standalone Agent Skills harnesses do not set CLAUDE_PLUGIN_ROOT; skills must never rely on it.
    assert.doesNotMatch(skillText, /CLAUDE_PLUGIN_ROOT/);

    const openaiYamlPath = path.join(skillDir, "agents", "openai.yaml");
    assert.equal(fs.existsSync(openaiYamlPath), true, `missing agents/openai.yaml for ${skillName}`);
    const yaml = fs.readFileSync(openaiYamlPath, "utf8");
    assert.match(yaml, /display_name:/);
    assert.match(yaml, /short_description:/);
    assert.match(yaml, /default_prompt:/);
    for (const match of yaml.matchAll(/icon_(?:small|large):\s*"([^"]+)"/g)) {
      assert.equal(
        fs.existsSync(path.resolve(path.dirname(openaiYamlPath), match[1])),
        true,
        `missing icon ${match[1]} referenced by ${skillName}`
      );
    }
  }
});

test("package.json exposes agy-bridge CLI bin for standalone non-plugin harnesses", () => {
  const pkg = readNoBomJson(path.join(ROOT, "package.json"));
  assert.equal(pkg.bin?.["agy-bridge"], "./plugins/agy/scripts/agy-bridge.mjs");
  const target = path.resolve(ROOT, pkg.bin["agy-bridge"]);
  assert.equal(fs.existsSync(target), true);
  assert.match(fs.readFileSync(target, "utf8"), /^#!\/usr\/bin\/env node\r?\n/);
});

test("npm run validate script succeeds cleanly", () => {
  const result = run("node", [path.join(ROOT, "scripts", "validate.mjs")], { cwd: ROOT });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(result.stdout, /Validation passed/);
});
