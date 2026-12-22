import { spawnSync } from "node:child_process";
import {
  accessSync,
  constants,
  existsSync,
  mkdirSync,
  rmSync,
  statSync,
  writeFileSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { cleanErrorMessage, stripTrailingSlashes } from "./util.js";

const EXECUTABLE_DIRS = ["/usr/bin", "/usr/local/bin", "/opt/homebrew/bin"];
const executableCache = new Map();

function isExecutableFile(candidate) {
  try {
    if (!statSync(candidate).isFile()) return false;
    accessSync(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function resolveExecutable(name, override) {
  const key = `${name}\0${override ?? ""}`;
  if (executableCache.has(key)) return executableCache.get(key);
  let resolvedPath = null;
  const trimmed = typeof override === "string" ? override.trim() : "";
  if (trimmed) {
    const candidate = resolve(trimmed);
    resolvedPath = isExecutableFile(candidate) ? candidate : null;
  } else {
    const directories = [...EXECUTABLE_DIRS, dirname(process.execPath)];
    for (const directory of directories) {
      const candidate = resolve(directory, name);
      if (isExecutableFile(candidate)) {
        resolvedPath = candidate;
        break;
      }
    }
  }
  executableCache.set(key, resolvedPath);
  return resolvedPath;
}

export function resolveGitExecutable(env = process.env) {
  return resolveExecutable("git", env?.GIT_BIN);
}

export function resolveGhExecutable(env = process.env) {
  return resolveExecutable("gh", env?.GH_BIN);
}

export function targetDirFor(rootDir, site) {
  return join(rootDir, ".nightlight", "targets", site.slug);
}

export function branchNameFor(site, date) {
  return `nightlight/${site.slug}-${date}`;
}

export function git(cwd, args, { timeoutMs = 120_000 } = {}) {
  const executable = resolveGitExecutable();
  if (!executable) {
    const error = new Error("git executable not found in fixed directories");
    return { ok: false, status: null, stdout: "", stderr: error.message, error };
  }
  const result = spawnSync(executable, args, {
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
    .sort((a, b) => a.localeCompare(b));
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
    if (changed.startsWith('"')) changed = changed.slice(1);
    if (changed.endsWith('"')) changed = changed.slice(0, -1);
    if (changed) paths.push(changed);
  }
  return paths;
}

export function exportSubdirFromRef({ dir, subdir, destDir, ref = "HEAD", timeoutMs = 120_000 }) {
  const listing = git(dir, ["ls-tree", "-r", "-z", "--name-only", ref, "--", subdir], { timeoutMs });
  if (!listing.ok) return { ok: false, reason: `git ls-tree failed: ${gitError(listing)}` };
  const executable = resolveGitExecutable();
  if (!executable) return { ok: false, reason: "git executable not found in fixed directories" };
  const prefix = `${stripTrailingSlashes(subdir)}/`;
  const files = listing.stdout.split("\0").filter((file) => file.startsWith(prefix));
  if (files.length === 0) return { ok: false, reason: `subdir "${subdir}" has no files at ${ref}` };
  for (const file of files) {
    const shown = spawnSync(executable, ["show", `${ref}:${file}`], {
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
  const executable = resolveGhExecutable(env);
  if (!executable) return false;
  const result = spawnSync(executable, ["--version"], {
    encoding: "utf8",
    timeout: 10_000,
    env
  });
  return !result.error && result.status === 0;
}

export function ghCommand(args, { dir = null, env = process.env, timeoutMs = 120_000 } = {}) {
  const executable = resolveGhExecutable(env);
  if (!executable) {
    return {
      ok: false,
      status: null,
      stdout: "",
      stderr: "",
      reason: "gh executable not found in fixed directories"
    };
  }
  const result = spawnSync(executable, args, {
    ...(dir ? { cwd: dir } : {}),
    encoding: "utf8",
    timeout: timeoutMs,
    env
  });
  return {
    ok: !result.error && result.status === 0,
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    reason: result.error || result.status !== 0 ? ghErrorText(result) : null
  };
}

function sleepSync(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(signal, 0, 0, ms);
}

function ghErrorText(result) {
  if (result.error) return cleanErrorMessage(result.error.message, 500);
  const text = [result.stderr, result.stdout]
    .filter((part) => typeof part === "string" && part.trim().length > 0)
    .join("\n");
  return cleanErrorMessage(text || `gh exited ${result.status}`, 500);
}

function runGh(executable, args, { dir, env, timeoutMs }) {
  return spawnSync(executable, args, { cwd: dir, encoding: "utf8", timeout: timeoutMs, env });
}

function parsePullRequestInfo(text) {
  try {
    const parsed = JSON.parse(String(text ?? "").trim());
    if (Array.isArray(parsed)) {
      const found = parsed.find((item) => item && item.number !== undefined && item.number !== null);
      return found ? { number: found.number, url: found.url ?? null } : null;
    }
    if (parsed && parsed.number !== undefined && parsed.number !== null) {
      return { number: parsed.number, url: parsed.url ?? null };
    }
  } catch {
    // Non-JSON output means no usable pull request metadata.
  }
  return null;
}

function findExistingPullRequest(executable, { dir, branch, env, timeoutMs }) {
  const listing = runGh(
    executable,
    ["pr", "list", "--head", branch, "--state", "open", "--json", "number,url"],
    { dir, env, timeoutMs }
  );
  if (!listing.error && listing.status === 0) {
    const output = String(listing.stdout ?? "").trim();
    if (output.startsWith("[") || output.startsWith("{")) {
      return parsePullRequestInfo(output);
    }
  }
  const view = runGh(executable, ["pr", "view", branch, "--json", "number,url"], { dir, env, timeoutMs });
  if (!view.error && view.status === 0) {
    return parsePullRequestInfo(view.stdout);
  }
  return null;
}

function openPullRequestOnce({ executable, dir, branch, title, body, env, timeoutMs }) {
  const existing = findExistingPullRequest(executable, { dir, branch, env, timeoutMs });
  if (existing) {
    const edit = runGh(executable, ["pr", "edit", String(existing.number), "--body", body], {
      dir,
      env,
      timeoutMs
    });
    if (!edit.error && edit.status === 0) return { ok: true, reason: null, url: existing.url };
    return { ok: false, reason: ghErrorText(edit), url: null };
  }
  const created = runGh(
    executable,
    ["pr", "create", "--head", branch, "--title", title, "--body", body, "--draft"],
    { dir, env, timeoutMs }
  );
  if (created.error || created.status !== 0) {
    const reason = ghErrorText(created);
    if (/already exists/i.test(reason)) {
      const found = findExistingPullRequest(executable, { dir, branch, env, timeoutMs });
      const target = found?.number ?? branch;
      const edit = runGh(executable, ["pr", "edit", String(target), "--body", body], {
        dir,
        env,
        timeoutMs
      });
      if (!edit.error && edit.status === 0) {
        return { ok: true, reason: null, url: found?.url ?? null };
      }
      return { ok: false, reason: ghErrorText(edit), url: null };
    }
    return { ok: false, reason, url: null };
  }
  const lines = (created.stdout ?? "").split("\n").map((line) => line.trim()).filter(Boolean);
  const url = lines.at(-1) ?? null;
  return { ok: true, reason: null, url };
}

export function openPullRequest({
  dir,
  branch,
  title,
  body,
  env = process.env,
  timeoutMs = 120_000,
  retryDelayMs = 10_000,
  sleep = sleepSync
}) {
  const executable = resolveGhExecutable(env);
  if (!executable) return { ok: false, reason: "gh executable not found in fixed directories", url: null };
  let last = { ok: false, reason: "pull request failed", url: null };
  for (let attempt = 0; attempt < 2; attempt += 1) {
    try {
      last = openPullRequestOnce({ executable, dir, branch, title, body, env, timeoutMs });
    } catch (err) {
      last = { ok: false, reason: cleanErrorMessage(err?.message ?? String(err), 500), url: null };
    }
    if (last.ok) return last;
    if (attempt === 0) sleep(retryDelayMs);
  }
  return last;
}
