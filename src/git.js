import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export function targetDirFor(rootDir, site) {
  return join(rootDir, ".nightlight", "targets", site.slug);
}

export function branchNameFor(site, date) {
  return `nightlight/${site.slug}-${date}`;
}

export function git(cwd, args, { timeoutMs = 120_000 } = {}) {
  const result = spawnSync("git", args, {
    ...(cwd ? { cwd } : {}),
    encoding: "utf8",
    timeout: timeoutMs,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    error: result.error
  };
}

function gitError(result) {
  if (result.error) return result.error.message;
  const text = (result.stderr || result.stdout || `git exited ${result.status}`).trim();
  return text.split("\n").slice(-3).join(" | ");
}

function checkoutBranch(dir, branch, timeoutMs) {
  const branchExists = git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
  if (branchExists) {
    return git(dir, ["checkout", branch], { timeoutMs });
  }
  const remoteBranch = `origin/${branch}`;
  if (git(dir, ["show-ref", "--verify", "--quiet", `refs/remotes/${remoteBranch}`]).ok) {
    return git(dir, ["checkout", "-b", branch, "--track", remoteBranch], { timeoutMs });
  }
  let base = "HEAD";
  for (const candidate of ["origin/HEAD", "origin/main", "origin/master"]) {
    if (git(dir, ["rev-parse", "--verify", candidate]).ok) {
      base = candidate;
      break;
    }
  }
  return git(dir, ["checkout", "-B", branch, base], { timeoutMs });
}

export function branchExists(dir, branch) {
  return git(dir, ["show-ref", "--verify", "--quiet", `refs/heads/${branch}`]).ok;
}

export function resolveExistingBranch(dir, branch, prefix) {
  if (branch && branchExists(dir, branch)) return branch;
  if (!prefix) return null;
  const listing = git(dir, ["branch", "--list", `${prefix}*`, "--format=%(refname:short)"]);
  if (!listing.ok) return null;
  const branches = listing.stdout
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .sort();
  return branches.at(-1) ?? null;
}

export function cleanWorktree(dir, timeoutMs = 120_000) {
  const reset = git(dir, ["reset", "--hard", "HEAD"], { timeoutMs });
  if (!reset.ok) return reset;
  return git(dir, ["clean", "-fd"], { timeoutMs });
}

export function prepareTargetRepo({ rootDir, site, branch, timeoutMs }) {
  const dir = targetDirFor(rootDir, site);
  if (!existsSync(join(dir, ".git"))) {
    if (existsSync(dir)) rmSync(dir, { recursive: true, force: true });
    mkdirSync(dirname(dir), { recursive: true });
    const clone = git(dirname(dir), ["clone", "--no-tags", site.repo, dir], { timeoutMs });
    if (!clone.ok) return { ok: false, reason: `git clone failed: ${gitError(clone)}` };
  } else {
    git(dir, ["fetch", "origin", "--prune"], { timeoutMs });
  }
  const checkout = checkoutBranch(dir, branch, timeoutMs);
  if (!checkout.ok) {
    return { ok: false, reason: `git checkout ${branch} failed: ${gitError(checkout)}` };
  }
  const clean = cleanWorktree(dir, timeoutMs);
  if (!clean.ok) {
    return { ok: false, reason: `git clean failed: ${gitError(clean)}` };
  }
  return { ok: true, dir, branch };
}

export function hasWorkingChanges(dir) {
  const status = git(dir, ["status", "--porcelain"]);
  return status.ok && status.stdout.trim().length > 0;
}

export function commitAll(dir, message) {
  const add = git(dir, ["add", "-A"]);
  if (!add.ok) return { ok: false, reason: `git add failed: ${gitError(add)}` };
  const commit = git(dir, [
    "-c",
    "user.name=Nightlight",
    "-c",
    "user.email=nightlight@localhost",
    "commit",
    "-m",
    message
  ]);
  if (!commit.ok) return { ok: false, reason: `git commit failed: ${gitError(commit)}` };
  return { ok: true, reason: null };
}

export function pushBranch(dir, branch, timeoutMs = 120_000) {
  const push = git(dir, ["push", "-u", "origin", branch], { timeoutMs });
  if (!push.ok) return { ok: false, reason: gitError(push) };
  return { ok: true, reason: null };
}

export function changedPaths(dir) {
  const status = git(dir, ["status", "--porcelain"]);
  if (!status.ok) return null;
  const paths = [];
  for (const line of status.stdout.split("\n")) {
    if (line.trim().length === 0) continue;
    let changed = line.slice(3).trim();
    if (changed.includes(" -> ")) changed = changed.split(" -> ").pop().trim();
    changed = changed.replace(/^"|"$/g, "");
    if (changed) paths.push(changed);
  }
  return paths;
}

export function exportSubdirFromRef({ dir, subdir, destDir, ref = "HEAD", timeoutMs = 120_000 }) {
  const listing = git(dir, ["ls-tree", "-r", "-z", "--name-only", ref, "--", subdir], { timeoutMs });
  if (!listing.ok) return { ok: false, reason: `git ls-tree failed: ${gitError(listing)}` };
  const prefix = `${subdir.replace(/\/+$/, "")}/`;
  const files = listing.stdout.split("\0").filter((file) => file.startsWith(prefix));
  if (files.length === 0) return { ok: false, reason: `subdir "${subdir}" has no files at ${ref}` };
  for (const file of files) {
    const shown = spawnSync("git", ["show", `${ref}:${file}`], {
      cwd: dir,
      timeout: timeoutMs,
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" }
    });
    if (shown.error || shown.status !== 0) {
      const reason = shown.error ? shown.error.message : `git show ${file} failed`;
      return { ok: false, reason };
    }
    const relative = file.slice(prefix.length);
    const outPath = join(destDir, ...relative.split("/"));
    mkdirSync(dirname(outPath), { recursive: true });
    writeFileSync(outPath, shown.stdout);
  }
  return { ok: true, reason: null };
}

export function exportSubdirFromHead(options) {
  return exportSubdirFromRef({ ...options, ref: "HEAD" });
}

export function ghCliExists(env = process.env) {
  const result = spawnSync("gh", ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    env
  });
  return !result.error && result.status === 0;
}

export function openPullRequest({ dir, branch, title, body, env = process.env, timeoutMs = 120_000 }) {
  const result = spawnSync(
    "gh",
    ["pr", "create", "--head", branch, "--title", title, "--body", body],
    { cwd: dir, encoding: "utf8", timeout: timeoutMs, env }
  );
  if (result.error) return { ok: false, reason: result.error.message, url: null };
  if (result.status !== 0) {
    const text = (result.stderr || result.stdout || `gh exited ${result.status}`).trim();
    return { ok: false, reason: text.split("\n").slice(-3).join(" | "), url: null };
  }
  const lines = (result.stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const url = lines.at(-1) ?? null;
  return { ok: true, reason: null, url };
}
