import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { replayCrewRun } from "../src/crew-state.js";
import { ModelBudgetExceededError } from "../src/model.js";
import { openDurableStore } from "../src/omega.js";
import { runNightlight } from "../src/runner.js";
import { auditPage } from "../src/scout.js";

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

function createRemoteSite(rootDir, subdir = null, html = '<img class="hero" src="hero.png">\n') {
  const workDir = join(rootDir, "work");
  const remoteDir = join(rootDir, "remote.git");
  git(rootDir, ["init", "-b", "main", workDir]);
  const pageDir = subdir ? join(workDir, subdir) : workDir;
  mkdirSync(pageDir, { recursive: true });
  writeFileSync(join(pageDir, "index.html"), html, "utf8");
  writeFileSync(join(pageDir, "hero.png"), "png", "utf8");
  git(workDir, ["add", "-A"]);
  git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  git(rootDir, ["clone", "--bare", workDir, remoteDir]);
  return remoteDir;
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
    selector: "img.template",
    html: '<img class="template">',
    failureSummary: "Add alt",
    ...overrides
  };
}

async function readRunState(rootDir, runId) {
  const store = openDurableStore(rootDir);
  const records = (await store.list()).filter((record) => record.metadata?.nightlight?.runId === runId);
  return replayCrewRun({ records, runId, now: () => new Date("2026-12-21T01:00:00.000Z") });
}

function fixedNow() {
  return new Date("2026-12-21T01:00:00.000Z");
}

test("one fix settles 599 other findings, logs once and rebuilds on restart without a second audit", async () => {
  const rootDir = projectTempDir("nightlight-settle-600-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeFileSync(
      join(rootDir, "sites.json"),
      JSON.stringify({
        sites: [{ name: "Three Template Site", url: "https://example.com/", repo: remoteDir, mode: "fix" }]
      }),
      "utf8"
    );
    const state = { scans: 0, rechecks: 0 };
    const auditor = {
      async scanSite(site) {
        state.scans += 1;
        const findings = [];
        for (let index = 0; index < 600; index += 1) {
          findings.push(
            pageFinding(site, {
              selector: `img.template-${index}`,
              html: '<img class="template">'
            })
          );
        }
        return { pages: [{ url: "https://example.com/", score: 0, findings }], failedPages: [] };
      },
      async recheckPage(site, url) {
        state.rechecks += 1;
        return { url, score: 100, findings: [] };
      },
      async close() {}
    };
    const tirion = { calls: 0 };
    const tirionRunner = async ({ targetDir }) => {
      tirion.calls += 1;
      writeFileSync(join(targetDir, "index.html"), '<img class="template" alt="Template">\n', "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    let modelCalls = 0;
    const pausedModel = {
      available: true,
      unavailableReason: null,
      async ask() {
        modelCalls += 1;
        if (modelCalls === 1) return { text: "Triage note.", calls: 0, usage: {} };
        throw new ModelBudgetExceededError({ maxCalls: 1, used: 1 });
      }
    };
    const paused = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 10,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      modelClient: pausedModel,
      tirionRunner
    });
    assert.equal(paused.status, "paused");
    assert.equal(paused.paused.at, "report");
    assert.equal(tirion.calls, 1);
    assert.equal(state.rechecks, 1);
    assert.equal(state.scans, 1);

    const first = await readRunState(rootDir, paused.runId);
    const firstFindings = first.state.sites["three-template-site"].findings;
    assert.equal(firstFindings.length, 600);
    assert.ok(firstFindings.every((finding) => finding.status === "fixed"));
    const codeFix = firstFindings.find((finding) => finding.codeFix === true);
    assert.ok(codeFix);
    const settled = firstFindings.filter((finding) => finding.id !== codeFix.id);
    assert.equal(settled.length, 599);
    assert.ok(settled.every((finding) => finding.reason === "already fixed by an earlier fix"));
    assert.ok(settled.every((finding) => finding.solvedBy === codeFix.id));
    assert.equal(
      first.records.filter(
        (record) =>
          record.status === "succeeded" &&
          record.metadata.nightlight.step === "fixer" &&
          record.metadata.nightlight.phase === "apply"
      ).length,
      1
    );
    assert.equal(
      first.records.filter(
        (record) => record.status === "succeeded" && record.metadata.nightlight.step === "gatekeeper"
      ).length,
      1
    );
    const gatekeeperRecord = first.records.find(
      (record) => record.status === "succeeded" && record.metadata.nightlight.step === "gatekeeper"
    );
    assert.equal(gatekeeperRecord.output.nightlight.result.settled.length, 599);
    const logPath = join(rootDir, "runs", paused.runId, "run.log");
    const firstLog = readFileSync(logPath, "utf8");
    assert.match(firstLog, /"description":"1 fix solved 599 findings on https:\/\/example\.com\/"/);

    const resumed = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 10,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      modelClient: {
        available: true,
        unavailableReason: null,
        async ask() {
          return { text: "All 600 findings were solved by one code fix.", calls: 0, usage: {} };
        }
      },
      tirionRunner
    });
    assert.equal(resumed.status, "complete");
    assert.equal(resumed.runId, paused.runId);
    assert.equal(tirion.calls, 1);
    assert.equal(state.rechecks, 1, "restart must not run another re-check audit");
    assert.equal(state.scans, 1, "restart must not scan again");
    const second = await readRunState(rootDir, resumed.runId);
    assert.equal(second.state.sites["three-template-site"].findings.filter((finding) => finding.status === "fixed").length, 600);
    assert.equal(
      second.records.filter(
        (record) =>
          record.status === "succeeded" &&
          record.metadata.nightlight.step === "gatekeeper"
      ).length,
      1
    );

    const report = readFileSync(join(rootDir, "runs", resumed.runId, "MORNING_REPORT.md"), "utf8");
    const html = readFileSync(join(rootDir, "runs", resumed.runId, "MORNING_REPORT.html"), "utf8");
    assert.match(report, /1 code fix, 600 findings solved/);
    assert.match(report, /Code fixes \(commits\): 1/);
    assert.match(report, /Findings solved: 600/);
    assert.match(report, /\| 600 findings \|/);
    assert.equal(report.includes("600 fixes"), false);
    assert.match(html, /1 code fix, 600 findings solved/);
    assert.match(html, /<td>600 findings<\/td>/);
    assert.equal(html.includes("600 fixes"), false);
    assert.equal(report.includes("127.0.0.1"), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("a queued finding whose fingerprint is still present stays queued and gets its own fix", async () => {
  const rootDir = projectTempDir("nightlight-settle-still-present-");
  try {
    const remoteDir = createRemoteSite(rootDir, null, '<img class="one" src="hero.png">\n<img class="two" src="hero.png">\n');
    writeFileSync(
      join(rootDir, "sites.json"),
      JSON.stringify({
        sites: [{ name: "Still Present", url: "https://example.com/", repo: remoteDir, mode: "fix" }]
      }),
      "utf8"
    );
    const targetHtml = join(rootDir, ".nightlight", "targets", "still-present", "index.html");
    const auditFindings = (site, html) => {
      const findings = [];
      for (const name of ["one", "two"]) {
        const tag = html.match(new RegExp(`<img[^>]*class="${name}"[^>]*>`))?.[0] ?? "";
        if (/\balt=/.test(tag)) continue;
        findings.push(
          pageFinding(site, {
            selector: `img.${name}`,
            html: `<img class="${name}" src="hero.png">`
          })
        );
      }
      return findings;
    };
    const counts = { scans: 0, rechecks: 0 };
    const auditor = {
      async scanSite(site) {
        counts.scans += 1;
        const findings = auditFindings(site, '<img class="one" src="hero.png">\n<img class="two" src="hero.png">\n');
        return { pages: [{ url: "https://example.com/", score: 75, findings }], failedPages: [] };
      },
      async recheckPage(site, url) {
        counts.rechecks += 1;
        const html = readFileSync(targetHtml, "utf8");
        const findings = auditFindings(site, html);
        return { url, score: findings.length > 0 ? 85 : 100, findings };
      },
      async close() {}
    };
    const tirion = { calls: 0 };
    const tirionRunner = async ({ targetDir, prompt }) => {
      tirion.calls += 1;
      const selector = prompt.match(/Element selector: (img\.\w+)/)?.[1];
      const current = readFileSync(join(targetDir, "index.html"), "utf8");
      const name = selector === "img.one" ? "one" : "two";
      const next = current.includes(`class="${name}" alt=`)
        ? current
        : current.replace(`<img class="${name}" src="hero.png">`, `<img class="${name}" src="hero.png" alt="Fixed">`);
      writeFileSync(join(targetDir, "index.html"), `${next}<!-- fix -->\n`, "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      tirionRunner
    });
    assert.equal(result.status, "complete");
    assert.equal(tirion.calls, 2);
    assert.equal(counts.rechecks, 3);
    const replay = await readRunState(rootDir, result.runId);
    const findings = replay.state.sites["still-present"].findings;
    assert.equal(findings.length, 2);
    assert.ok(findings.every((finding) => finding.status === "fixed"));
    assert.ok(findings.every((finding) => finding.codeFix === true));
    assert.equal(findings.some((finding) => finding.reason === "already fixed by an earlier fix"), false);
    const gatekeepers = replay.records.filter(
      (record) => record.status === "succeeded" && record.metadata.nightlight.step === "gatekeeper"
    );
    assert.equal(gatekeepers.length, 2);
    assert.equal(gatekeepers[0].output.nightlight.result.settled.length, 0);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

function localHtmlPage(url) {
  const getHtml = async () => {
    const response = await fetch(url);
    assert.equal(response.status, 200);
    return response.text();
  };
  return {
    getHtml,
    async $$eval(_selector, callback) {
      const html = await getHtml();
      const elements = [];
      for (const match of html.matchAll(/<a\b[^>]*\bhref="([^"]*)"/gi)) {
        elements.push({ tagName: "A", href: new URL(match[1], url).href });
      }
      for (const match of html.matchAll(/<img\b[^>]*\bsrc="([^"]*)"/gi)) {
        elements.push({ tagName: "IMG", src: new URL(match[1], url).href });
      }
      return callback(elements);
    }
  };
}

function axeForHtml(htmlPromise) {
  return {
    async analyze() {
      const html = await htmlPromise();
      const nodes = [];
      for (const match of html.matchAll(/<img\b([^>]*)>/gi)) {
        const attrs = match[1];
        if (/\balt=/i.test(attrs)) continue;
        const classMatch = attrs.match(/\bclass="([^"]*)"/i);
        nodes.push({
          impact: "critical",
          target: [classMatch ? `img.${classMatch[1]}` : "img"],
          html: match[0],
          failureSummary: "Add alt"
        });
      }
      return {
        violations: nodes.length > 0
          ? [
              {
                id: "image-alt",
                impact: "critical",
                description: "Images must have alternate text",
                help: "Ensure images have alternate text",
                helpUrl: "https://example.com/rule",
                nodes
              }
            ]
          : []
      };
    }
  };
}

test("partialCopy local gatekeeper and branch scan ignore missing files while preserving maxPages", async () => {
  const rootDir = projectTempDir("nightlight-partial-copy-");
  try {
    const html =
      '<img class="hero" src="hero.png">\n<a href="missing.html">Missing</a>\n<img src="missing.png" alt="Missing">\n';
    const remoteDir = createRemoteSite(rootDir, "demo-site", html);
    writeFileSync(
      join(rootDir, "sites.json"),
      JSON.stringify({
        sites: [
          {
            name: "Demo",
            url: "https://example.com/nightlight/demo-site/",
            repo: remoteDir,
            subdir: "demo-site",
            mode: "fix",
            maxPages: 7,
            partialCopy: true
          }
        ]
      }),
      "utf8"
    );
    const seenSites = [];
    const auditor = {
      async scanSite(site) {
        seenSites.push({ url: site.url, maxPages: site.maxPages, partialCopy: site.partialCopy, localCopy: site.localCopy });
        if (!site.url.startsWith("http://127.0.0.1")) {
          return {
            pages: [
              {
                url: site.url,
                score: 85,
                findings: [
                  pageFinding(site, {
                    pageUrl: site.url,
                    selector: "img.hero",
                    html: '<img class="hero" src="hero.png">'
                  })
                ]
              }
            ],
            failedPages: []
          };
        }
        const page = localHtmlPage(site.url);
        const audit = await auditPage(page, site.url, {
          site,
          axeBuilder: () => axeForHtml(page.getHtml)
        });
        return { pages: [audit], failedPages: [] };
      },
      async recheckPage(site, url) {
        const page = localHtmlPage(url);
        return auditPage(page, url, {
          site,
          axeBuilder: () => axeForHtml(page.getHtml)
        });
      },
      async close() {}
    };
    let calls = 0;
    const tirionRunner = async ({ targetDir }) => {
      calls += 1;
      writeFileSync(
        join(targetDir, "demo-site", "index.html"),
        '<img class="hero" src="hero.png" alt="Hero">\n<a href="missing.html">Missing</a>\n<img src="missing.png" alt="Missing">\n',
        "utf8"
      );
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const first = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      tirionRunner
    });
    assert.equal(first.status, "complete");
    assert.equal(calls, 1);
    assert.equal(seenSites[0].maxPages, 7);
    assert.equal(seenSites[0].partialCopy, true);
    const firstState = await readRunState(rootDir, first.runId);
    const firstFindings = firstState.state.sites.demo.findings;
    assert.equal(firstFindings.length, 1);
    assert.equal(firstFindings[0].status, "fixed");
    assert.equal(firstFindings[0].rule, "image-alt");

    const second = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      now: fixedNow,
      auditor,
      tirionRunner
    });
    assert.equal(second.status, "complete");
    assert.equal(calls, 1);
    assert.equal(seenSites[1].url.startsWith("http://127.0.0.1"), true);
    assert.equal(seenSites[1].maxPages, 7);
    assert.equal(seenSites[1].partialCopy, true);
    assert.equal(seenSites[1].localCopy, true);
    const secondState = await readRunState(rootDir, second.runId);
    const secondFindings = secondState.state.sites.demo.findings;
    assert.deepEqual(secondFindings, []);
    const report = readFileSync(join(rootDir, "runs", second.runId, "MORNING_REPORT.md"), "utf8");
    assert.equal(report.includes("127.0.0.1"), false);
    assert.equal(report.includes("broken-internal-link"), false);
    assert.equal(report.includes("broken-image"), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
