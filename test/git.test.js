import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { commitAll, prepareTargetRepo, pushBranch, targetDirFor } from "../src/git.js";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

test("item 11: a fresh clone checks out an existing origin branch tracking it and fast-forwards on push", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-git-"));
  try {
    const workDir = join(rootDir, "work");
    const remoteDir = join(rootDir, "remote.git");
    git(rootDir, ["init", "-b", "main", workDir]);
    writeFileSync(join(workDir, "index.html"), "<p>main</p>\n", "utf8");
    git(workDir, ["add", "-A"]);
    git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
    git(rootDir, ["clone", "--bare", workDir, remoteDir]);

    const branch = "nightlight/demo-2026-12-21";
    const firstClone = join(rootDir, "first");
    git(rootDir, ["clone", remoteDir, firstClone]);
    git(firstClone, ["checkout", "-b", branch]);
    writeFileSync(join(firstClone, "index.html"), "<p>fix one</p>\n", "utf8");
    git(firstClone, ["add", "-A"]);
    git(firstClone, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "fix one"]);
    git(firstClone, ["push", "-u", "origin", branch]);

    const site = { slug: "demo", repo: remoteDir };
    const prepared = prepareTargetRepo({ rootDir, site, branch });
    assert.equal(prepared.ok, true, prepared.reason);
    const targetDir = targetDirFor(rootDir, site);
    assert.equal(readFileSync(join(targetDir, "index.html"), "utf8"), "<p>fix one</p>\n");
    assert.equal(
      git(targetDir, ["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{u}"]).trim(),
      `origin/${branch}`
    );

    const remoteBefore = git(rootDir, ["--git-dir", remoteDir, "rev-parse", `refs/heads/${branch}`]).trim();
    writeFileSync(join(targetDir, "index.html"), "<p>fix two</p>\n", "utf8");
    const commit = commitAll(targetDir, "Nightlight fix: second");
    assert.equal(commit.ok, true, commit.reason);
    const pushed = pushBranch(targetDir, branch);
    assert.equal(pushed.ok, true, pushed.reason);
    const remoteAfter = git(rootDir, ["--git-dir", remoteDir, "rev-parse", `refs/heads/${branch}`]).trim();
    assert.notEqual(remoteAfter, remoteBefore);
    assert.equal(
      git(targetDir, ["merge-base", "--is-ancestor", remoteBefore, remoteAfter]).trim(),
      ""
    );
    assert.equal(git(rootDir, ["--git-dir", remoteDir, "show", `${branch}:index.html`]), "<p>fix two</p>\n");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
