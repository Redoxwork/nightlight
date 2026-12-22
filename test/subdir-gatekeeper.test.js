import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { gateSubdirFix } from "../src/gatekeeper.js";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function createSubdirRepo(rootDir, html) {
  const dir = join(rootDir, "target");
  git(rootDir, ["init", "-b", "main", dir]);
  mkdirSync(join(dir, "demo-site"), { recursive: true });
  writeFileSync(join(dir, "demo-site", "index.html"), html, "utf8");
  git(dir, ["add", "-A"]);
  git(dir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  return dir;
}

const site = {
  name: "Demo",
  slug: "demo",
  url: "https://example.com/nightlight/demo-site/",
  subdir: "demo-site"
};
const pageUrl = "https://example.com/nightlight/demo-site/";

test("subdir gatekeeper compares local audits of unfixed HEAD and the fixed worktree", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-subdir-gate-"));
  try {
    const dir = createSubdirRepo(rootDir, '<img class="hero" src="logo.svg">\n<p class="fine">Fine</p>\n');
    writeFileSync(
      join(dir, "demo-site", "index.html"),
      '<img class="hero" src="logo.svg" alt="Hero">\n<p class="fine">Fine</p>\n',
      "utf8"
    );
    const recheckPage = async (url) => {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      const html = await response.text();
      const findings = [
        { source: "axe", rule: "document-title", selector: "html", pageUrl: url, impact: "serious" }
      ];
      if (!html.includes('alt="Hero"')) {
        findings.push({ source: "axe", rule: "image-alt", selector: "img.hero", pageUrl: url, impact: "critical" });
      }
      return { url, score: 100 - findings.length * 10, findings };
    };
    const outcome = await gateSubdirFix({
      site,
      finding: { id: "f1", source: "axe", rule: "image-alt", selector: "img.hero", pageUrl },
      dir,
      dryRun: false,
      recheckPage
    });
    assert.equal(outcome.kept, true);
    assert.deepEqual(outcome.findings, ["document-title|html"]);
    assert.match(git(dir, ["log", "-1", "--pretty=%s"]), /Nightlight fix: image-alt/);
    assert.match(readFileSync(join(dir, "demo-site", "index.html"), "utf8"), /alt="Hero"/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("subdir gatekeeper maps live broken-link targets to the local server", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-subdir-link-"));
  try {
    const dir = createSubdirRepo(rootDir, '<a href="menu.html">Menu</a>\n');
    const recheckPage = async (url) => ({
      url,
      score: 95,
      findings: [
        {
          source: "link-check",
          rule: "broken-internal-link",
          targetUrl: new URL("/menu.html", url).href,
          isInternal: true,
          pageUrl: url,
          impact: "serious"
        }
      ]
    });
    const outcome = await gateSubdirFix({
      site,
      finding: {
        id: "l1",
        source: "link-check",
        rule: "broken-internal-link",
        targetUrl: "https://example.com/nightlight/demo-site/menu.html",
        pageUrl
      },
      dir,
      dryRun: false,
      recheckPage
    });
    assert.equal(outcome.kept, false);
    assert.match(outcome.reason, /still present/);
    assert.equal(readFileSync(join(dir, "demo-site", "index.html"), "utf8"), '<a href="menu.html">Menu</a>\n');
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("subdir gatekeeper strips repeated trailing slashes from the site URL", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-subdir-gate-slash-"));
  try {
    const dir = createSubdirRepo(rootDir, '<img class="hero" src="logo.svg">\n');
    writeFileSync(
      join(dir, "demo-site", "index.html"),
      '<img class="hero" src="logo.svg" alt="Hero">\n',
      "utf8"
    );
    const slashedSite = { ...site, url: "https://example.com/nightlight/demo-site///" };
    const recheckPage = async (url) => {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      const html = await response.text();
      const findings = html.includes('alt="Hero"')
        ? []
        : [{ source: "axe", rule: "image-alt", selector: "img.hero", pageUrl: url, impact: "critical" }];
      return { url, score: findings.length ? 85 : 100, findings };
    };
    const outcome = await gateSubdirFix({
      site: slashedSite,
      finding: { id: "f1", source: "axe", rule: "image-alt", selector: "img.hero", pageUrl },
      dir,
      dryRun: false,
      recheckPage
    });
    assert.equal(outcome.kept, true, outcome.reason);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("subdir gatekeeper rejects a fix whose issue is not reproduced in the local copy", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-subdir-not-reproduced-"));
  try {
    const dir = createSubdirRepo(rootDir, '<img class="hero" src="logo.svg">\n');
    writeFileSync(
      join(dir, "demo-site", "index.html"),
      '<img class="hero" src="logo.svg" alt="Hero">\n',
      "utf8"
    );
    const seenSites = [];
    const recheckPage = async (url, localSite) => {
      seenSites.push(localSite);
      return { url, score: 100, findings: [] };
    };
    const outcome = await gateSubdirFix({
      site: { ...site, partialCopy: true },
      finding: { id: "f1", source: "axe", rule: "image-alt", selector: "img.hero", pageUrl },
      dir,
      dryRun: false,
      recheckPage
    });
    assert.equal(outcome.kept, false);
    assert.equal(outcome.reason, "issue not reproduced in the local copy");
    assert.equal(seenSites.length, 1);
    assert.equal(seenSites[0].partialCopy, true);
    assert.equal(seenSites[0].localCopy, true);
    assert.equal(readFileSync(join(dir, "demo-site", "index.html"), "utf8").includes('alt="Hero"'), false);
    assert.equal(git(dir, ["log", "--oneline"]).trim().split("\n").length, 1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
