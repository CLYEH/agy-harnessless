import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";

import { makeTempDir, run } from "./helpers.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SCRIPT = path.join(ROOT, "scripts", "bump-version.mjs");

function writeJson(filePath, json) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, `${JSON.stringify(json, null, 2)}\n`);
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function makeVersionFixture() {
  const root = makeTempDir();

  writeJson(path.join(root, "package.json"), {
    name: "@clyeh/agy-harnessless",
    version: "0.1.0"
  });
  writeJson(path.join(root, "plugins", "agy", ".claude-plugin", "plugin.json"), {
    name: "agy",
    version: "0.1.0"
  });
  writeJson(path.join(root, "plugins", "agy", ".codex-plugin", "plugin.json"), {
    name: "agy",
    version: "0.1.0"
  });
  writeJson(path.join(root, ".claude-plugin", "marketplace.json"), {
    metadata: {
      version: "0.1.0"
    },
    plugins: [
      {
        name: "agy",
        version: "0.1.0"
      }
    ]
  });

  return root;
}

test("bump-version updates every release manifest", () => {
  // Why: Claude Code resolves the plugin by the marketplace entry, not package.json. A partial
  // bump ships a plugin whose advertised version does not match what is installed.
  const root = makeVersionFixture();

  const result = run("node", [SCRIPT, "--root", root, "1.2.3"], {
    cwd: ROOT
  });

  assert.equal(result.status, 0, result.stderr);
  assert.equal(readJson(path.join(root, "package.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "plugins", "agy", ".claude-plugin", "plugin.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, "plugins", "agy", ".codex-plugin", "plugin.json")).version, "1.2.3");
  assert.equal(readJson(path.join(root, ".claude-plugin", "marketplace.json")).metadata.version, "1.2.3");
  assert.equal(readJson(path.join(root, ".claude-plugin", "marketplace.json")).plugins[0].version, "1.2.3");
});

test("bump-version check mode reports stale metadata", () => {
  const root = makeVersionFixture();
  writeJson(path.join(root, "package.json"), {
    name: "@clyeh/agy-harnessless",
    version: "0.2.0"
  });

  const result = run("node", [SCRIPT, "--root", root, "--check"], {
    cwd: ROOT
  });

  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /plugins\/agy\/\.claude-plugin\/plugin\.json version/);
  assert.match(result.stderr, /plugins\/agy\/\.codex-plugin\/plugin\.json version/);
  assert.match(result.stderr, /\.claude-plugin\/marketplace\.json metadata\.version/);
});

test("repo manifests are in sync with package.json version", () => {
  const pkgVersion = readJson(path.join(ROOT, "package.json")).version;
  const result = run("node", [SCRIPT, "--check", pkgVersion], { cwd: ROOT });
  assert.equal(result.status, 0, result.stderr);
});
