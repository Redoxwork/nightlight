import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ModelBudgetExceededError } from "../src/model.js";
import { runNightlight } from "../src/runner.js";

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function writeSites(rootDir, site) {
  const siteConfig = {
    sites: [
      {
        name: site.name,
        url: site.url ?? "https://example.com",
        repo: site.repo ?? "https://example.com/site.git"
      }
    ]
  };
  writeFileSync(join(rootDir, "sites.json"), JSON.stringify(siteConfig), "utf8");
}

function pageFinding(site, overrides = {}) {
  return {
    site: site.name,
    siteSlug: site.slug,
    pageUrl: "https://example.com/",
    source: "axe",
    rule: "image-alt",
    impact: "serious",
    description: "Images must have alternate text",
    help: "Ensure images have alternate text",
    helpUrl: "https://example.com/rule",
    selector: "img.hero",
    html: '<img class="hero" src="hero.png">',
    failureSummary: "Fix any of the following: Element does not have an alt attribute",
    ...overrides
  };
}

function createRemoteSite(rootDir) {
  const workDir = join(rootDir, "work");
  const remoteDir = join(rootDir, "remote.git");
  spawnSync("git", ["init", "-b", "main", workDir], { encoding: "utf8" });
  writeFileSync(join(workDir, "index.html"), '<img class="hero" src="hero.png">\n', "utf8");
  git(workDir, ["add", "-A"]);
  git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  git(rootDir, ["clone", "--bare", workDir, remoteDir]);
  return remoteDir;
}

function fakeAuditor({ findings, afterFindings = [], afterScore = 100 }) {
  const state = { scanned: 0, rechecked: 0, closed: 0 };
  return {
    state,
    auditor: {
      async scanSite(site) {
        state.scanned += 1;
        return {
          pages: [
            {
              url: "https://example.com/",
              score: 75,
              findings: findings.map((finding) => pageFinding(site, finding))
            }
          ]
        };
      },
      async recheckPage() {
        state.rechecked += 1;
        return {
          url: "https://example.com/",
          score: afterScore,
          findings: afterFindings.map((finding) => pageFinding({ name: "Example Site", slug: "example-site" }, finding))
        };
      },
      async close() {
        state.closed += 1;
      }
    }
  };
}

test("dry-run pauses cleanly on the model budget and resumes from the saved checkpoint", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-runner-"));
  try {
    writeSites(rootDir, { name: "Example Site" });
    const { auditor, state: auditState } = fakeAuditor({
      findings: [
        { rule: "image-alt", selector: "img.hero" },
        { source: "link-check", rule: "broken-internal-link", targetUrl: "https://example.com/old", isInternal: true },
        { rule: "button-name", selector: "button.menu", impact: "critical" }
      ]
    });
    const fixedNow = () => new Date("2026-12-21T01:00:00.000Z");
    const budgetClient = {
      available: true,
      unavailableReason: null,
      async ask() {
        throw new ModelBudgetExceededError({ maxCalls: 1, used: 1 });
      }
    };
    const paused = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 1,
      heartbeatMs: 0,
      auditor,
      modelClient: budgetClient,
      now: fixedNow
    });
    assert.equal(paused.status, "paused");
    assert.equal(paused.paused.at, "triage Example Site");
    assert.equal(existsSync(join(rootDir, ".nightlight", "active-run.json")), true);
    const checkpoint = JSON.parse(
      readFileSync(join(rootDir, "runs", paused.runId, "checkpoint.json"), "utf8")
    );
    assert.equal(checkpoint.status, "paused");
    assert.equal(checkpoint.sites["example-site"].phase, "scanned");

    const logPath = join(rootDir, "runs", paused.runId, "run.log");
    const firstLog = readFileSync(logPath, "utf8");
    assert.match(firstLog, /"agent":"triage".*"description":"paused: Model call budget exhausted/);

    const resumed = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 1,
      heartbeatMs: 0,
      auditor,
      modelClient: { available: false, unavailableReason: "test", async ask() { return null; } },
      now: fixedNow
    });
    assert.equal(resumed.status, "complete");
    assert.equal(resumed.runId, paused.runId);
    assert.equal(auditState.closed >= 1, true);
    assert.equal(auditState.rechecked, 0);
    assert.equal(existsSync(join(rootDir, ".nightlight", "active-run.json")), false);
    const secondLog = readFileSync(logPath, "utf8");
    assert.match(secondLog, /"agent":"system".*"description":"resumed run /);
    const finalCheckpoint = JSON.parse(
      readFileSync(join(rootDir, "runs", resumed.runId, "checkpoint.json"), "utf8")
    );
    assert.equal(finalCheckpoint.status, "complete");
    const findings = finalCheckpoint.sites["example-site"].findings;
    assert.equal(findings.filter((finding) => finding.status === "skipped").length, 2);
    assert.equal(findings.filter((finding) => finding.status === "needs-human").length, 1);
    const report = readFileSync(join(rootDir, "runs", resumed.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /Skipped \(dry run\)/);
    assert.match(report, /Needs human/);
    assert.match(report, /Estimated cost/);
    assert.equal(finalCheckpoint.memoryStored, true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("live run applies a safe fix through Tirion, gatekeeps it, commits and pushes the branch", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-runner-live-"));
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", repo: remoteDir });
    const { auditor, state: auditState } = fakeAuditor({
      findings: [
        { rule: "image-alt", selector: "img.hero" },
        { rule: "button-name", selector: "button.menu", impact: "critical" }
      ]
    });
    let tirionPrompt = "";
    const tirionRunner = async ({ targetDir, prompt }) => {
      tirionPrompt = prompt;
      writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
      return { ok: true, exitCode: 0, stdout: "done", stderr: "" };
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: false,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor,
      tirionRunner
    });
    assert.equal(result.status, "complete");
    assert.equal(auditState.rechecked, 1);
    assert.match(tirionPrompt, /Rule: image-alt/);
    assert.match(tirionPrompt, /img\.hero/);
    const checkpoint = JSON.parse(
      readFileSync(join(rootDir, "runs", result.runId, "checkpoint.json"), "utf8")
    );
    const siteState = checkpoint.sites["example-site"];
    assert.equal(siteState.pushError, null);
    assert.equal(siteState.pushed, true);
    assert.equal(siteState.findings.find((finding) => finding.rule === "image-alt").status, "fixed");
    assert.equal(siteState.findings.find((finding) => finding.rule === "button-name").status, "needs-human");
    assert.equal(siteState.pages["https://example.com/"].score, 100);
    const targetFile = readFileSync(join(rootDir, ".nightlight", "targets", "example-site", "index.html"), "utf8");
    assert.match(targetFile, /alt="Hero"/);
    const branches = spawnSync("git", ["--git-dir", remoteDir, "branch", "--list"], { encoding: "utf8" });
    assert.match(branches.stdout, /nightlight\/example-site-/);
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /## Fixes kept/);
    assert.match(report, /C \(75\) -> A \(100\)/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("gatekeeper rejects and reverts a fix that leaves the violation or adds a new one", async () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-runner-reject-"));
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", repo: remoteDir });
    const { auditor } = fakeAuditor({
      findings: [{ rule: "image-alt", selector: "img.hero" }],
      afterFindings: [
        { rule: "image-alt", selector: "img.hero" },
        { rule: "label", selector: "form input" }
      ]
    });
    const tirionRunner = async ({ targetDir }) => {
      writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
      return { ok: true, exitCode: 0, stdout: "done", stderr: "" };
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: false,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor,
      tirionRunner
    });
    assert.equal(result.status, "complete");
    const checkpoint = JSON.parse(
      readFileSync(join(rootDir, "runs", result.runId, "checkpoint.json"), "utf8")
    );
    const siteState = checkpoint.sites["example-site"];
    const finding = siteState.findings[0];
    assert.equal(finding.status, "rejected");
    assert.match(finding.reason, /still present/);
    assert.equal(siteState.pushed, false);
    assert.equal(
      readFileSync(join(rootDir, ".nightlight", "targets", "example-site", "index.html"), "utf8"),
      '<img class="hero" src="hero.png">\n'
    );
    const branches = spawnSync("git", ["--git-dir", remoteDir, "branch", "--list"], { encoding: "utf8" });
    assert.equal(branches.stdout.includes("nightlight/"), false);
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /## Fixes rejected/);
    assert.match(report, /still present/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
