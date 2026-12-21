import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyFix, buildFixBrief, buildPullRequestDescription, buildPullRequestTitle } from "../src/fixer.js";

const site = { name: "Example", slug: "example-site", url: "https://example.com", repo: "https://example.com/site.git" };

test("buildFixBrief includes the finding detail and safety constraints", () => {
  const brief = buildFixBrief(site, {
    rule: "image-alt",
    pageUrl: "https://example.com/",
    selector: "img.hero",
    html: '<img src="hero.png">',
    targetUrl: null,
    failureSummary: "Element does not have an alt attribute"
  });
  assert.match(brief, /Fix one safe image-alt/);
  assert.match(brief, /Element selector: img\.hero/);
  assert.match(brief, /Element HTML: <img src="hero\.png">/);
  assert.match(brief, /Audit detail: Element does not have an alt attribute/);
  assert.match(brief, /do not touch unrelated files/);
  assert.match(brief, /If you cannot resolve it safely, make no changes/);

  const linkBrief = buildFixBrief(site, {
    rule: "broken-internal-link",
    pageUrl: "https://example.com/",
    targetUrl: "https://example.com/old"
  });
  assert.match(linkBrief, /Broken URL: https:\/\/example\.com\/old/);
  assert.equal(linkBrief.includes("Element selector:"), false);

  const subdirBrief = buildFixBrief(
    { ...site, subdir: "demo-site" },
    { rule: "image-alt", pageUrl: "https://example.com/nightlight/demo-site/" }
  );
  assert.match(subdirBrief, /Keep every change inside the "demo-site" directory/);
});

test("pull request helpers include the kept fix count, site name and fix list", () => {
  const kept = [
    { rule: "image-alt", pageUrl: "https://example.com/", triageReason: "missing alt text" },
    { rule: "label", pageUrl: "https://example.com/contact" }
  ];
  const prSite = { ...site, name: "Crumb & Co demo", branch: "nightlight/crumb-co-demo-2026-12-21" };
  assert.equal(buildPullRequestTitle(prSite, kept), "Nightlight: 2 accessibility fixes for Crumb & Co demo");
  const body = buildPullRequestDescription(prSite, kept);
  assert.match(body, /image-alt on https:\/\/example\.com\/: missing alt text/);
  assert.match(body, /label on https:\/\/example\.com\/contact/);
});

test("applyFix blocks and reverts Tirion changes outside the configured subdir", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-fixer-subdir-"));
  try {
    const workDir = join(rootDir, "work");
    const remoteDir = join(rootDir, "remote.git");
    spawnSync("git", ["init", "-b", "main", workDir], { encoding: "utf8" });
    mkdirSync(join(workDir, "demo-site"), { recursive: true });
    writeFileSync(join(workDir, "demo-site", "index.html"), '<img class="hero" src="hero.png">\n', "utf8");
    spawnSync("git", ["add", "-A"], { cwd: workDir });
    spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], {
      cwd: workDir
    });
    assert.equal(spawnSync("git", ["clone", "--bare", workDir, remoteDir], { cwd: rootDir }).status, 0);
    const result = await applyFix({
      rootDir,
      site: { ...site, repo: remoteDir, subdir: "demo-site" },
      finding: { rule: "image-alt", pageUrl: "https://example.com/nightlight/demo-site/", selector: "img.hero" },
      branch: "nightlight/example-2026-12-21",
      tirionBin: "tirion",
      tirionTimeoutMs: 1000,
      tirionRunner: async ({ targetDir }) => {
        writeFileSync(join(targetDir, "outside.txt"), "changed", "utf8");
        return { ok: true, exitCode: 0 };
      }
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, "blocked");
    assert.match(result.reason, /outside subdir/);
    assert.equal(existsSync(join(rootDir, ".nightlight", "targets", "example-site", "outside.txt")), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("applyFix records a clone failure as blocked without running Tirion", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-fixer-"));
  try {
    let tirionCalled = false;
    const result = await applyFix({
      rootDir,
      site: { ...site, repo: join(rootDir, "missing-repo") },
      finding: { rule: "image-alt", pageUrl: "https://example.com/", selector: "img" },
      branch: "nightlight/example-site-2026-12-21",
      tirionBin: "tirion",
      tirionTimeoutMs: 1000,
      tirionRunner: async () => {
        tirionCalled = true;
        return { ok: true, exitCode: 0 };
      }
    });
    assert.equal(result.ok, false);
    assert.equal(result.status, "blocked");
    assert.match(result.reason, /git clone failed/);
    assert.equal(tirionCalled, false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("applyFix accepts a subdir with trailing slashes and keeps changes inside it", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-fixer-subdir-slash-"));
  try {
    const workDir = join(rootDir, "work");
    const remoteDir = join(rootDir, "remote.git");
    spawnSync("git", ["init", "-b", "main", workDir], { encoding: "utf8" });
    mkdirSync(join(workDir, "demo-site"), { recursive: true });
    writeFileSync(join(workDir, "demo-site", "index.html"), '<img class="hero" src="hero.png">\n', "utf8");
    spawnSync("git", ["add", "-A"], { cwd: workDir });
    spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], {
      cwd: workDir
    });
    assert.equal(spawnSync("git", ["clone", "--bare", workDir, remoteDir], { cwd: rootDir }).status, 0);
    const result = await applyFix({
      rootDir,
      site: { ...site, repo: remoteDir, subdir: "demo-site//" },
      finding: { rule: "image-alt", pageUrl: "https://example.com/nightlight/demo-site/", selector: "img.hero" },
      branch: "nightlight/example-2026-12-21",
      tirionBin: "tirion",
      tirionTimeoutMs: 1000,
      tirionRunner: async ({ targetDir }) => {
        writeFileSync(join(targetDir, "demo-site", "index.html"), '<img class="hero" alt="Hero">\n', "utf8");
        return { ok: true, exitCode: 0 };
      }
    });
    assert.equal(result.ok, true, result.reason);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
