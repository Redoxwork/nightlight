import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  commitAll,
  exportSubdirFromRef,
  ghCliExists,
  openPullRequest,
  prepareTargetRepo,
  pushBranch,
  resolveGhExecutable,
  resolveGitExecutable,
  targetDirFor
} from "../src/git.js";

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

test("git and gh executables resolve to absolute paths and honor env overrides", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-git-bin-"));
  try {
    const gitPath = resolveGitExecutable();
    assert.ok(gitPath && gitPath.startsWith("/"), "git should resolve to an absolute path");
    assert.equal(existsSync(gitPath), true);
    const ghPath = resolveGhExecutable();
    if (ghPath) assert.equal(ghPath.startsWith("/"), true);

    const fake = join(rootDir, "fake-gh");
    writeFileSync(fake, "#!/bin/sh\necho https://example.com/pr/1\n", "utf8");
    chmodSync(fake, 0o755);
    assert.equal(resolveGitExecutable({ GIT_BIN: fake }), fake);
    assert.equal(resolveGhExecutable({ GH_BIN: fake }), fake);
    assert.equal(resolveGitExecutable({ GIT_BIN: join(rootDir, "missing") }), null);
    assert.equal(ghCliExists({ GH_BIN: fake }), true);
    assert.equal(ghCliExists({ GH_BIN: join(rootDir, "missing") }), false);
    const opened = openPullRequest({
      dir: rootDir,
      branch: "branch",
      title: "title",
      body: "body",
      env: { GH_BIN: fake }
    });
    assert.deepEqual(opened, { ok: true, reason: null, url: "https://example.com/pr/1" });
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("openPullRequest updates an existing pull request body instead of creating a new one", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-git-pr-update-"));
  try {
    const capturePath = join(rootDir, "edit-args.txt");
    const fake = join(rootDir, "gh");
    writeFileSync(
      fake,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "gh version test"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  echo '[{"number":7,"url":"https://example.com/pr/7"}]'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then
  printf '%s\\n' "$@" > "$GH_CAPTURE"
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    );
    const opened = openPullRequest({
      dir: rootDir,
      branch: "nightlight/demo",
      title: "title",
      body: "updated body",
      env: { GH_BIN: fake, GH_CAPTURE: capturePath }
    });
    assert.deepEqual(opened, { ok: true, reason: null, url: "https://example.com/pr/7" });
    const captured = readFileSync(capturePath, "utf8");
    assert.match(captured, /^7$/m);
    assert.match(captured, /updated body/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("openPullRequest retries once and caps the full ANSI-stripped gh error at 500 chars", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-git-pr-retry-"));
  try {
    const countPath = join(rootDir, "count.txt");
    const fake = join(rootDir, "gh");
    writeFileSync(
      fake,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "gh version test"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  count=$(cat "$GH_COUNT" 2>/dev/null || echo 0)
  count=$((count + 1))
  echo "$count" > "$GH_COUNT"
  printf '\\033[31mGraphQL: Something went wrong\\033[0m\\nsecond-line-marker\\n' >&2
  i=0
  while [ $i -lt 600 ]; do
    printf 'x' >&2
    i=$((i + 1))
  done
  exit 1
fi
exit 1
`,
      { mode: 0o755 }
    );
    const opened = openPullRequest({
      dir: rootDir,
      branch: "nightlight/demo",
      title: "title",
      body: "body",
      env: { GH_BIN: fake, GH_COUNT: countPath },
      retryDelayMs: 0,
      sleep: () => {}
    });
    assert.equal(opened.ok, false);
    assert.equal(readFileSync(countPath, "utf8").trim(), "2");
    assert.match(opened.reason, /^GraphQL: Something went wrong second-line-marker/);
    assert.equal(opened.reason.includes("\u001b"), false);
    assert.equal(opened.reason.length, 500);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("exportSubdirFromRef strips trailing slashes from the subdir prefix", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-git-export-"));
  try {
    const workDir = join(rootDir, "work");
    mkdirSync(join(workDir, "demo-site"), { recursive: true });
    writeFileSync(join(workDir, "demo-site", "index.html"), "<p>exported</p>\n", "utf8");
    git(rootDir, ["init", "-b", "main", workDir]);
    git(workDir, ["add", "-A"]);
    git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
    const destDir = join(rootDir, "exported");
    mkdirSync(destDir);
    const exported = exportSubdirFromRef({ dir: workDir, subdir: "demo-site/", destDir });
    assert.equal(exported.ok, true, exported.reason);
    assert.equal(readFileSync(join(destDir, "index.html"), "utf8"), "<p>exported</p>\n");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
