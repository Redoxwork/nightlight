import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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

function createSubdirRemoteSite(rootDir) {
  const workDir = join(rootDir, "work");
  const remoteDir = join(rootDir, "remote.git");
  git(rootDir, ["init", "-b", "main", workDir]);
  mkdirSync(join(workDir, "demo-site"), { recursive: true });
  writeFileSync(join(workDir, "demo-site", "index.html"), '<img class="hero" src="hero.png">\n', "utf8");
  git(workDir, ["add", "-A"]);
  git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  git(rootDir, ["clone", "--bare", workDir, remoteDir]);
  return remoteDir;
}

function writeSite(rootDir, remoteDir) {
  writeFileSync(
    join(rootDir, "sites.json"),
    JSON.stringify({
      sites: [
        {
          name: "Demo",
          url: "https://example.com/nightlight/demo-site/",
          repo: remoteDir,
          subdir: "demo-site",
          mode: "fix"
        }
      ]
    }),
    "utf8"
  );
}

function createSubdirAuditor() {
  const state = { scannedUrls: [], rechecks: 0 };
  const htmlFor = async (url) => {
    if (url.startsWith("http://127.0.0.1")) {
      const response = await fetch(url);
      assert.equal(response.status, 200);
      return response.text();
    }
    return '<img class="hero" src="hero.png">\n';
  };
  const findingsFor = (site, url, html) => {
    if (html.includes('alt="Hero"')) return [];
    return [
      {
        site: site.name,
        siteSlug: site.slug,
        pageUrl: url,
        source: "axe",
        rule: "image-alt",
        impact: "critical",
        description: "Images must have alternate text",
        help: "Ensure images have alternate text",
        helpUrl: "https://example.com/rule",
        selector: "img.hero",
        html: '<img class="hero" src="hero.png">',
        failureSummary: "Add alt"
      }
    ];
  };
  return {
    state,
    auditor: {
      async scanSite(site) {
        state.scannedUrls.push(site.url);
        const html = await htmlFor(site.url);
        const findings = findingsFor(site, site.url, html);
        return {
          pages: [{ url: site.url, score: 100 - findings.length * 15, findings }],
          failedPages: []
        };
      },
      async recheckPage(site, url) {
        state.rechecks += 1;
        const html = await htmlFor(url);
        const findings = findingsFor(site, url, html);
        return { url, score: 100 - findings.length * 15, findings };
      },
      async close() {}
    }
  };
}

async function readRunState(rootDir, runId) {
  const store = openDurableStore(rootDir);
  const records = (await store.list()).filter((record) => record.metadata?.nightlight?.runId === runId);
  return replayCrewRun({ records, runId, now: () => new Date() }).state;
}

const fixedNow = () => new Date("2026-12-21T01:00:00.000Z");

function tirionFixRunner(counter) {
  return async ({ targetDir }) => {
    counter.calls += 1;
    writeFileSync(
      join(targetDir, "demo-site", "index.html"),
      '<img class="hero" src="hero.png" alt="Hero">\n',
      "utf8"
    );
    return { ok: true, exitCode: 0, stdout: "", stderr: "" };
  };
}

test("later loop cycles audit a subdir fix branch locally and do not repeat fixes", async () => {
  const rootDir = projectTempDir("nightlight-branch-audit-");
  try {
    const remoteDir = createSubdirRemoteSite(rootDir);
    writeSite(rootDir, remoteDir);
    const { state: auditState, auditor } = createSubdirAuditor();
    const tirion = { calls: 0 };

    const first = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      tirionRunner: tirionFixRunner(tirion)
    });
    assert.equal(first.status, "complete");
    assert.equal(tirion.calls, 1);
    assert.equal(auditState.scannedUrls[0], "https://example.com/nightlight/demo-site/");
    const firstLog = readFileSync(join(rootDir, "runs", first.runId, "run.log"), "utf8");
    assert.match(firstLog, /"description":"audited live site"/);

    const second = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      tirionRunner: tirionFixRunner(tirion)
    });
    assert.equal(second.status, "complete");
    assert.equal(tirion.calls, 1, "second cycle must not queue the kept fix again");
    assert.match(auditState.scannedUrls[1], /^http:\/\/127\.0\.0\.1:\d+\/$/);
    const secondLog = readFileSync(join(rootDir, "runs", second.runId, "run.log"), "utf8");
    assert.match(secondLog, /"description":"audited fix branch nightlight\/demo-2026-12-21 locally"/);
    const state = await readRunState(rootDir, second.runId);
    const site = state.sites.demo;
    assert.deepEqual(Object.keys(site.pages), ["https://example.com/nightlight/demo-site/"]);
    assert.equal(site.findings.filter((finding) => finding.status === "queued").length, 0);
    const report = readFileSync(join(rootDir, "runs", second.runId, "MORNING_REPORT.md"), "utf8");
    assert.equal(report.includes("127.0.0.1"), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("a kept fix reverted on the subdir branch is reported as one regression", async () => {
  const rootDir = projectTempDir("nightlight-branch-regression-");
  try {
    const remoteDir = createSubdirRemoteSite(rootDir);
    writeSite(rootDir, remoteDir);
    const { auditor } = createSubdirAuditor();
    const tirion = { calls: 0 };
    const first = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      tirionRunner: tirionFixRunner(tirion)
    });
    assert.equal(first.status, "complete");
    assert.equal(tirion.calls, 1);

    const targetDir = join(rootDir, ".nightlight", "targets", "demo");
    writeFileSync(join(targetDir, "demo-site", "index.html"), '<img class="hero" src="hero.png">\n', "utf8");
    git(targetDir, ["add", "-A"]);
    git(targetDir, [
      "-c",
      "user.name=Test",
      "-c",
      "user.email=test@example.com",
      "commit",
      "-m",
      "revert fix in branch"
    ]);

    const second = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      tirionRunner: tirionFixRunner(tirion)
    });
    assert.equal(second.status, "complete");
    const state = await readRunState(rootDir, second.runId);
    const findings = state.sites.demo.findings;
    assert.equal(findings.filter((finding) => finding.regression === true).length, 1);
    assert.equal(findings.length, 1);
    const report = readFileSync(join(rootDir, "runs", second.runId, "MORNING_REPORT.md"), "utf8");
    const regressionRows = report
      .split("\n")
      .filter((line) => line.includes("image-alt") && line.includes("previously fixed"));
    assert.equal(regressionRows.length, 1);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
