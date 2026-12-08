#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const JSON_FILES = [
  "package.json",
  ".claude-plugin/marketplace.json",
  ".agents/plugins/marketplace.json",
  "plugins/agy/.claude-plugin/plugin.json",
  "plugins/agy/.codex-plugin/plugin.json",
  "plugins/agy/hooks/hooks.json",
  "plugins/agy/schemas/review-output.schema.json"
];

const errors = [];

function fail(message) {
  errors.push(message);
}

function readJsonStrict(relativePath) {
  const fullPath = path.join(ROOT, relativePath);
  if (!fs.existsSync(fullPath)) {
    fail(`Missing required file: ${relativePath}`);
    return null;
  }
  const raw = fs.readFileSync(fullPath, "utf8");
  if (raw.charCodeAt(0) === 0xfeff) {
    fail(`${relativePath}: must be UTF-8 without BOM (Codex JSON parser rejects BOM)`);
  }
  try {
    return JSON.parse(raw);
  } catch (error) {
    fail(`${relativePath}: invalid JSON (${error.message})`);
    return null;
  }
}

function checkRelativeManifestPath(baseDir, value, label) {
  if (typeof value !== "string" || !value.startsWith("./")) {
    fail(`${label}: must be a relative path starting with "./", got ${JSON.stringify(value)}`);
    return null;
  }
  const segments = value.split("/");
  if (segments.includes("..")) {
    fail(`${label}: path traversal ("..") is forbidden (${value})`);
    return null;
  }
  const resolved = path.resolve(baseDir, value);
  if (!fs.existsSync(resolved)) {
    fail(`${label}: target does not exist (${value})`);
    return null;
  }
  return resolved;
}

function collectMjsFiles(relativeDir) {
  const start = path.join(ROOT, relativeDir);
  if (!fs.existsSync(start)) {
    return [];
  }
  const found = [];
  const stack = [start];
  while (stack.length > 0) {
    const dir = stack.pop();
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(fullPath);
      } else if (entry.isFile() && entry.name.endsWith(".mjs")) {
        found.push(fullPath);
      }
    }
  }
  return found.sort();
}

const parsed = {};
for (const file of JSON_FILES) {
  parsed[file] = readJsonStrict(file);
}

// Validate package.json bin entries
const pkg = parsed["package.json"];
if (pkg?.bin && typeof pkg.bin === "object") {
  for (const [binName, binTarget] of Object.entries(pkg.bin)) {
    const resolvedBin = checkRelativeManifestPath(ROOT, binTarget, `package.json bin.${binName}`);
    if (resolvedBin) {
      const firstLine = fs.readFileSync(resolvedBin, "utf8").split(/\r?\n/, 1)[0] ?? "";
      if (!firstLine.startsWith("#!/usr/bin/env node")) {
        fail(`package.json bin.${binName}: target must start with #!/usr/bin/env node (${binTarget})`);
      }
    }
  }
}

// Validate Claude marketplace
const claudeMarketplace = parsed[".claude-plugin/marketplace.json"];
if (claudeMarketplace) {
  for (const plugin of claudeMarketplace.plugins ?? []) {
    checkRelativeManifestPath(ROOT, plugin.source, `.claude-plugin/marketplace.json plugins[${plugin.name}].source`);
  }
}

// Validate Codex marketplace
const codexMarketplace = parsed[".agents/plugins/marketplace.json"];
if (codexMarketplace) {
  if (!codexMarketplace.name || typeof codexMarketplace.name !== "string") {
    fail(".agents/plugins/marketplace.json: missing string `name`");
  }
  if (!Array.isArray(codexMarketplace.plugins) || codexMarketplace.plugins.length === 0) {
    fail(".agents/plugins/marketplace.json: `plugins` must be a non-empty array");
  }
  for (const entry of codexMarketplace.plugins ?? []) {
    if (entry?.source?.source !== "local") {
      fail(`.agents/plugins/marketplace.json plugins[${entry?.name}].source.source must be "local"`);
    }
    const pluginDir = checkRelativeManifestPath(
      ROOT,
      entry?.source?.path,
      `.agents/plugins/marketplace.json plugins[${entry?.name}].source.path`
    );
    if (pluginDir && !fs.existsSync(path.join(pluginDir, ".codex-plugin", "plugin.json"))) {
      fail(`.agents/plugins/marketplace.json plugins[${entry?.name}]: missing .codex-plugin/plugin.json`);
    }
  }
}

// Validate Codex plugin manifest & skills
const pluginRoot = path.join(ROOT, "plugins", "agy");
const codexPlugin = parsed["plugins/agy/.codex-plugin/plugin.json"];
if (codexPlugin) {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(codexPlugin.name ?? "")) {
    fail(`plugins/agy/.codex-plugin/plugin.json: name must be kebab-case, got ${JSON.stringify(codexPlugin.name)}`);
  }
  const shortDesc = codexPlugin.interface?.shortDescription;
  if (typeof shortDesc !== "string" || shortDesc.length === 0 || shortDesc.length > 30) {
    fail(
      `plugins/agy/.codex-plugin/plugin.json: interface.shortDescription must be 1-30 chars (got ${shortDesc?.length ?? 0})`
    );
  }
  const skillsDir = checkRelativeManifestPath(
    pluginRoot,
    codexPlugin.skills,
    "plugins/agy/.codex-plugin/plugin.json skills"
  );
  if (codexPlugin.interface?.logo) {
    checkRelativeManifestPath(
      pluginRoot,
      codexPlugin.interface.logo,
      "plugins/agy/.codex-plugin/plugin.json interface.logo"
    );
  }
  if (codexPlugin.interface?.composerIcon) {
    checkRelativeManifestPath(
      pluginRoot,
      codexPlugin.interface.composerIcon,
      "plugins/agy/.codex-plugin/plugin.json interface.composerIcon"
    );
  }

  if (skillsDir) {
    const skillDirs = fs
      .readdirSync(skillsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    if (skillDirs.length === 0) {
      fail(`${codexPlugin.skills}: must contain at least one skill directory`);
    }
    for (const skillName of skillDirs) {
      const skillDir = path.join(skillsDir, skillName);
      const skillFile = path.join(skillDir, "SKILL.md");
      if (!fs.existsSync(skillFile)) {
        fail(`Codex skill "${skillName}" is missing SKILL.md`);
        continue;
      }
      const content = fs.readFileSync(skillFile, "utf8");
      if (!/^---\r?\n[\s\S]*?\r?\n---/.test(content)) {
        fail(`Codex skill "${skillName}" SKILL.md is missing YAML frontmatter`);
      }
      if (!new RegExp(`^name:\\s*${skillName}\\s*$`, "m").test(content)) {
        fail(`Codex skill "${skillName}" SKILL.md frontmatter name must match directory "${skillName}"`);
      }
      if (!/^description:\s*\S+/m.test(content)) {
        fail(`Codex skill "${skillName}" SKILL.md frontmatter is missing description`);
      }
      const openaiYaml = path.join(skillDir, "agents", "openai.yaml");
      if (fs.existsSync(openaiYaml)) {
        const yamlContent = fs.readFileSync(openaiYaml, "utf8");
        for (const match of yamlContent.matchAll(/icon_(?:small|large):\s*"([^"]+)"/g)) {
          const iconPath = path.resolve(path.dirname(openaiYaml), match[1]);
          if (!fs.existsSync(iconPath)) {
            fail(`Codex skill "${skillName}" agents/openai.yaml icon missing: ${match[1]}`);
          }
        }
      }
    }
  }
}

// Validate Claude Code skills frontmatter
const claudeSkillsDir = path.join(pluginRoot, "skills");
if (fs.existsSync(claudeSkillsDir)) {
  const claudeSkillDirs = fs
    .readdirSync(claudeSkillsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  for (const skillName of claudeSkillDirs) {
    const skillFile = path.join(claudeSkillsDir, skillName, "SKILL.md");
    if (!fs.existsSync(skillFile)) {
      fail(`Claude skill "${skillName}" is missing SKILL.md`);
      continue;
    }
    const content = fs.readFileSync(skillFile, "utf8");
    if (!/^---\r?\n[\s\S]*?\r?\n---/.test(content)) {
      fail(`Claude skill "${skillName}" SKILL.md is missing YAML frontmatter`);
    }
    if (!new RegExp(`^name:\\s*${skillName}\\s*$`, "m").test(content)) {
      fail(`Claude skill "${skillName}" SKILL.md frontmatter name must match directory "${skillName}"`);
    }
    if (!/^description:\s*\S+/m.test(content)) {
      fail(`Claude skill "${skillName}" SKILL.md frontmatter is missing description`);
    }
  }
}

// Validate version sync
const versionCheck = spawnSync(process.execPath, [path.join(ROOT, "scripts", "bump-version.mjs"), "--check"], {
  cwd: ROOT,
  encoding: "utf8",
  windowsHide: true
});
if (versionCheck.status !== 0) {
  fail((versionCheck.stderr || versionCheck.stdout || "bump-version --check failed").trim());
}

// Syntax-check all .mjs files
const mjsFiles = [
  ...collectMjsFiles("plugins/agy/scripts"),
  ...collectMjsFiles("scripts"),
  ...collectMjsFiles("tests")
];
for (const file of mjsFiles) {
  const syntax = spawnSync(process.execPath, ["--check", file], {
    cwd: ROOT,
    encoding: "utf8",
    windowsHide: true
  });
  if (syntax.status !== 0) {
    fail(`Syntax check failed for ${path.relative(ROOT, file)}: ${(syntax.stderr || "").trim()}`);
  }
}

if (errors.length > 0) {
  process.stderr.write(`Validation failed (${errors.length} issue${errors.length === 1 ? "" : "s"}):\n`);
  for (const err of errors) {
    process.stderr.write(`- ${err}\n`);
  }
  process.exit(1);
}

console.log(
  `Validation passed (${JSON_FILES.length} JSON manifests, ${mjsFiles.length} .mjs files, versions in sync).`
);
