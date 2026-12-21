import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { replayCrewRun } from "../src/crew-state.js";
import { openDurableStore } from "../src/omega.js";
import { runNightlight } from "../src/runner.js";

process.env.OMEGA_STORE_ENCRYPTION = "off";

const testTempRoot = join(import.meta.dirname, "..", ".nightlight", "test-tmp");

function projectTempDir(prefix) {
  mkdirSync(testTempRoot, { recursive: true });
  return mkdtempSync(join(testTempRoot, prefix));
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function writeSites(rootDir, site) {
  writeFileSync(join(rootDir, "sites.json"), JSON.stringify({ sites: [site] }), "utf8");
}

function createRemoteSite(rootDir) {
  const workDir = join(rootDir, "work");
  const remoteDir = join(rootDir, "remote.git");
  git(rootDir, ["init", "-b", "main", workDir]);
  writeFileSync(join(workDir, "index.html"), '<img class="hero" src="hero.png">\n', "utf8");
  git(workDir, ["add", "-A"]);
  git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  git(rootDir, ["clone", "--bare", workDir, remoteDir]);
  return remoteDir;
}

function pageFinding(overrides = {}) {
  return {
    site: "Example Site",
    siteSlug: "example-site",
    pageUrl: "https://example.com/",
    source: "axe",
    rule: "image-alt",
    impact: "serious",
    description: "Images must have alternate text",
    help: "Ensure images have alternate text",
    helpUrl: "https://example.com/rule",
    selector: "img.hero",
    html: '<img class="hero" src="hero.png">',
    failureSummary: "Add alt",
    ...overrides
  };
}

async function readRunState(rootDir, runId) {
  const store = openDurableStore(rootDir);
  const records = (await store.list()).filter((record) => record.metadata?.nightlight?.runId === runId);
  return replayCrewRun({ records, runId, now: () => new Date() }).state;
}

test("a failed scan is reported as a failed audit, never a perfect page", async () => {
  const rootDir = projectTempDir("nightlight-scanfail-");
  try {
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: "https://example.com/site.git" });
    const auditor = {
      async scanSite() {
        throw new Error("browser exploded");
      },
      async close() {}
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor
    });
    assert.equal(result.status, "complete");
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /## Failed audits/);
    assert.match(report, /https:\/\/example\.com/);
    assert.match(report, /browser exploded/);
    assert.equal(report.includes("A (100)"), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("audit-only sites report findings as needs-human and never run the Fixer", async () => {
  const rootDir = projectTempDir("nightlight-auditonly-");
  try {
    writeSites(rootDir, { name: "Portfolio", url: "https://portfolio.example/", mode: "audit-only" });
    let tirionCalled = false;
    const auditor = {
      async scanSite() {
        return {
          pages: [
            {
              url: "https://portfolio.example/",
              score: 85,
              findings: [pageFinding({ site: "Portfolio", siteSlug: "portfolio", pageUrl: "https://portfolio.example/" })]
            }
          ]
        };
      },
      async close() {}
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: false,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor,
      tirionRunner: async () => {
        tirionCalled = true;
        return { ok: true, exitCode: 0 };
      }
    });
    assert.equal(result.status, "complete");
    assert.equal(tirionCalled, false);
    const state = await readRunState(rootDir, result.runId);
    const finding = state.sites.portfolio.findings[0];
    assert.equal(finding.status, "needs-human");
    assert.match(finding.triageReason, /audit-only/);
    assert.equal(finding.fixIndex, undefined);
    assert.equal(state.sites.portfolio.pushed, false);
    assert.equal(existsSync(join(rootDir, ".nightlight", "targets", "portfolio")), false);
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /audit-only/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("regression watch reports a previously kept fix that reappears in a later run", async () => {
  const rootDir = projectTempDir("nightlight-regression-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const auditor = {
      async scanSite(site) {
        return {
          pages: [
            {
              url: "https://example.com/",
              score: 85,
              findings: [pageFinding({ site: site.name, siteSlug: site.slug })]
            }
          ]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    const tirionRunner = async ({ targetDir }) => {
      writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const first = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor,
      tirionRunner
    });
    assert.equal(first.status, "complete");
    assert.equal(existsSync(join(rootDir, ".nightlight", "regression-watch.json")), true);

    const second = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor
    });
    assert.equal(second.status, "complete");
    const report = readFileSync(join(rootDir, "runs", second.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /## Regressions/);
    assert.match(report, /previously fixed/);
    const state = await readRunState(rootDir, second.runId);
    assert.equal(state.sites["example-site"].findings[0].regression, true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("fix mode pushes the branch and opens one pull request when GH_TOKEN and gh exist", async () => {
  const rootDir = projectTempDir("nightlight-pr-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const binDir = join(rootDir, "bin");
    mkdirSync(binDir);
    const capturePath = join(rootDir, "gh-args.txt");
    const ghPath = join(binDir, "gh");
    writeFileSync(
      ghPath,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "gh version test"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  printf '%s\\n' "$@" > "$GH_CAPTURE"
  echo "https://github.com/example/site/pull/7"
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    );
    const auditor = {
      async scanSite(site) {
        return {
          pages: [
            {
              url: "https://example.com/",
              score: 85,
              findings: [pageFinding({ site: site.name, siteSlug: site.slug })]
            }
          ]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    const tirionRunner = async ({ targetDir }) => {
      writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      env: {
        GH_TOKEN: "test-token",
        GH_BIN: ghPath,
        GH_CAPTURE: capturePath,
        PATH: `${binDir}:${process.env.PATH ?? ""}`
      },
      auditor,
      tirionRunner
    });
    assert.equal(result.status, "complete");
    const state = await readRunState(rootDir, result.runId);
    assert.equal(state.sites["example-site"].pushed, true);
    assert.equal(state.sites["example-site"].prUrl, "https://github.com/example/site/pull/7");
    const captured = readFileSync(capturePath, "utf8");
    assert.match(captured, /--title\nNightlight: 1 accessibility fixes for Example Site/);
    assert.match(captured, /image-alt on https:\/\/example\.com\//);
    const branches = spawnSync("git", ["--git-dir", remoteDir, "branch", "--list"], { encoding: "utf8" });
    assert.match(branches.stdout, /nightlight\/example-site-/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
