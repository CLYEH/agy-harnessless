import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import assert from "node:assert/strict";

import {
  collectReviewContext,
  collectWorkingTreeSnapshot,
  resolveReviewTarget
} from "../plugins/agy/scripts/lib/git.mjs";
import { initGitRepo, makeTempDir, run } from "./helpers.mjs";

test("resolveReviewTarget prefers working tree when repo is dirty", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");

  const target = resolveReviewTarget(cwd, {});

  assert.equal(target.mode, "working-tree");
});

test("resolveReviewTarget falls back to branch diff when repo is clean", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.match(target.label, /main/);
  assert.match(context.content, /Branch Diff/);
});

test("default branch names with special characters are passed to git literally", () => {
  const cwd = makeTempDir();
  const branchName = "main&branch-helper&x";
  const helperOutputPath = path.join(cwd, "branch-helper-output");
  initGitRepo(cwd);
  // Windows-style batch helper; if shell expansion occurs, running it writes this marker.
  fs.writeFileSync(path.join(cwd, "branch-helper.cmd"), "@echo branch-helper>branch-helper-output\r\n");
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('base');\n");
  run("git", ["add", "app.js", "branch-helper.cmd"], { cwd });
  run("git", ["commit", "-m", "base"], { cwd });
  run("git", ["branch", "-m", branchName], { cwd, shell: false });
  run("git", ["update-ref", `refs/remotes/origin/${branchName}`, branchName], { cwd, shell: false });
  run("git", ["symbolic-ref", "refs/remotes/origin/HEAD", `refs/remotes/origin/${branchName}`], {
    cwd,
    shell: false
  });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('feature');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "feature"], { cwd });

  const target = resolveReviewTarget(cwd, {});
  const context = collectReviewContext(cwd, target);

  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, branchName);
  assert.match(context.content, /Branch Diff/);
  assert.equal(fs.existsSync(helperOutputPath), false);
});

test("resolveReviewTarget honors explicit base overrides", () => {
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v1');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  run("git", ["checkout", "-b", "feature/test"], { cwd });
  fs.writeFileSync(path.join(cwd, "app.js"), "console.log('v2');\n");
  run("git", ["add", "app.js"], { cwd });
  run("git", ["commit", "-m", "change"], { cwd });

  const target = resolveReviewTarget(cwd, { base: "main" });
  assert.equal(target.mode, "branch");
  assert.equal(target.baseRef, "main");
  assert.equal(target.explicit, true);
});

test("collectWorkingTreeSnapshot lists tracked and untracked changes in a stable order", () => {
  // Why: this snapshot is the only evidence that a read-only run wrote to the repository. agy
  // does not enforce read-only (VERIFIED, AGY-CLI-CONTRACT "Read-only is NOT enforced by agy"),
  // so a run that quietly creates a file has to surface as a NEW line here. Untracked files are
  // the common case (the model writes a file that git has never seen), and the order has to be
  // stable or an unrelated reordering would look like the run changed something.
  const cwd = makeTempDir();
  initGitRepo(cwd);
  fs.writeFileSync(path.join(cwd, "tracked.js"), "export const value = 1;\n");
  run("git", ["add", "tracked.js"], { cwd });
  run("git", ["commit", "-m", "init"], { cwd });
  fs.writeFileSync(path.join(cwd, "tracked.js"), "export const value = 2;\n");
  fs.writeFileSync(path.join(cwd, "zeta.txt"), "z\n");
  fs.writeFileSync(path.join(cwd, "alpha.txt"), "a\n");
  fs.mkdirSync(path.join(cwd, "nested"));
  fs.writeFileSync(path.join(cwd, "nested", "deep.txt"), "d\n");

  const snapshot = collectWorkingTreeSnapshot(cwd);

  assert.ok(Array.isArray(snapshot), `expected an array of porcelain lines, got ${typeof snapshot}`);
  const joined = snapshot.join("\n");
  assert.match(joined, /tracked\.js/);
  // --untracked-files=all: a file inside a brand-new directory must be listed by name, not
  // collapsed into "nested/", or the warning cannot tell the user which file was written.
  assert.match(joined, /nested\/deep\.txt/);
  assert.match(joined, /alpha\.txt/);
  assert.match(joined, /zeta\.txt/);
  assert.deepEqual(snapshot, [...snapshot].sort(), "snapshot lines must be sorted");

  const before = collectWorkingTreeSnapshot(cwd);
  fs.writeFileSync(path.join(cwd, "rogue.txt"), "oops\n");
  const after = collectWorkingTreeSnapshot(cwd);
  const added = after.filter((line) => !before.includes(line));
  // Why exactly one: the pre-existing dirt (tracked.js, alpha, zeta, nested) must not be blamed
  // on the run, or every review of a dirty tree would cry wolf.
  assert.equal(added.length, 1, `expected exactly one new line, got ${JSON.stringify(added)}`);
  assert.match(added[0], /rogue\.txt/);
});

test("collectWorkingTreeSnapshot returns null outside a git repository", () => {
  // Why: change detection has to degrade to "unknown" in a non-git workspace, not to a crash and
  // not to a snapshot that compares equal and silently reports "nothing changed".
  const cwd = makeTempDir();
  fs.writeFileSync(path.join(cwd, "loose.txt"), "x\n");

  assert.equal(collectWorkingTreeSnapshot(cwd), null);
});
