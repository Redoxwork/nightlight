import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { replayCrewRun } from "../src/crew-state.js";
import { mapFindingUrls } from "../src/findings.js";
import { liveUrlForLocalPage, startStaticServer } from "../src/local-site.js";
import { openDurableStore } from "../src/omega.js";
import { runNightlight } from "../src/runner.js";
import { auditPage } from "../src/scout.js";

process.env.OMEGA_STORE_ENCRYPTION = "off";

const testTempRoot = join(import.meta.dirname, "..", ".nightlight", "test-tmp");

function projectTempDir(prefix) {
  mkdirSync(testTempRoot, { recursive: true });
  return mkdtempSync(join(testTempRoot, prefix));
}

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "broken-site");

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function htmlPage(url, initialHtml = null) {
  let htmlPromise = initialHtml === null ? null : Promise.resolve(initialHtml);
  const getHtml = () => {
    htmlPromise ??= fetch(url).then(async (response) => {
      assert.equal(response.status, 200);
      return response.text();
    });
    return htmlPromise;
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

function fixtureAxe(page) {
  return {
    async analyze() {
      const html = await page.getHtml();
      const missingAlt = /<img\b(?![^>]*\balt=)[^>]*>/i.test(html);
      return {
        violations: missingAlt
          ? [
              {
                id: "image-alt",
                impact: "critical",
                description: "Images must have alternate text",
                help: "Ensure images have alternate text",
                helpUrl: "https://example.com/rule",
                nodes: [
                  {
                    impact: "critical",
                    target: ["img"],
                    html: "<img>",
                    failureSummary: "Add alt"
                  }
                ]
              }
            ]
          : []
      };
    }
  };
}

async function auditFixturePage(site, url, { html = null, fetchImpl = fetch } = {}) {
  const page = htmlPage(url, html);
  return auditPage(page, url, {
    site,
    fetchImpl,
    axeBuilder: () => fixtureAxe(page)
  });
}

async function readRunState(rootDir, runId) {
  const store = openDurableStore(rootDir);
  const records = (await store.list()).filter((record) => record.metadata?.nightlight?.runId === runId);
  return replayCrewRun({ records, runId, now: () => new Date() }).state;
}

test("local re-audit of the broken-site fixture keeps its broken-internal-link finding", async () => {
  const server = await startStaticServer({ root: fixtureDir });
  try {
    const site = { name: "Broken fixture", slug: "broken-fixture", url: "https://example.com/broken/" };
    const localUrl = `${server.url}/`;
    const result = await auditFixturePage(site, localUrl);
    const finding = result.findings.find((item) => item.rule === "broken-internal-link");
    assert.ok(finding, "expected the local re-audit to keep the broken internal link");
    assert.equal(finding.isInternal, true);
    assert.equal(finding.targetUrl, `${server.url}/missing.html`);
    const mapUrl = (url) => liveUrlForLocalPage(server.url, site.url, url);
    const mapped = mapFindingUrls(site, finding, mapUrl);
    assert.equal(mapped.pageUrl, site.url);
    assert.equal(mapped.targetUrl, "https://example.com/broken/missing.html");
    assert.doesNotMatch(`${mapped.selector} ${mapped.help}`, /127\.0\.0\.1/);
  } finally {
    await server.close();
  }
});

test("pre-check does not mark a broken internal link already fixed when the local copy still has it", async () => {
  const rootDir = projectTempDir("nightlight-local-link-");
  try {
    const workDir = join(rootDir, "work");
    const remoteDir = join(rootDir, "remote.git");
    git(rootDir, ["init", "-b", "main", workDir]);
    mkdirSync(join(workDir, "demo-site"), { recursive: true });
    const fixtureHtml = readFileSync(join(fixtureDir, "index.html"), "utf8");
    writeFileSync(join(workDir, "demo-site", "index.html"), fixtureHtml, "utf8");
    writeFileSync(
      join(workDir, "demo-site", "logo.svg"),
      readFileSync(join(fixtureDir, "logo.svg"), "utf8"),
      "utf8"
    );
    git(workDir, ["add", "-A"]);
    git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
    git(rootDir, ["clone", "--bare", workDir, remoteDir]);
    writeFileSync(
      join(rootDir, "sites.json"),
      JSON.stringify({
        sites: [
          {
            name: "Broken fixture",
            url: "https://example.com/nightlight/demo-site/",
            repo: remoteDir,
            subdir: "demo-site",
            mode: "fix"
          }
        ]
      }),
      "utf8"
    );
    const scanFetch = async (url) => {
      const status = new URL(url).pathname.endsWith("/missing.html") ? 404 : 200;
      return { status, body: { cancel() {} } };
    };
    const auditor = {
      async scanSite(site) {
        const audit = await auditFixturePage(site, site.url, {
          html: fixtureHtml,
          fetchImpl: scanFetch
        });
        return { pages: [audit], failedPages: [] };
      },
      async recheckPage(site, url) {
        return auditFixturePage(site, url);
      },
      async close() {}
    };
    const prompts = [];
    const tirionRunner = async ({ targetDir, prompt }) => {
      prompts.push(prompt);
      const filePath = join(targetDir, "demo-site", "index.html");
      const html = readFileSync(filePath, "utf8");
      if (prompt.includes("Rule: image-alt")) {
        writeFileSync(filePath, html.replace("<img ", '<img alt="Logo" '), "utf8");
      } else {
        // Leave the broken link in place, with a change so Tirion counts as having acted.
        writeFileSync(filePath, `${html}<!-- touched -->\n`, "utf8");
      }
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      now: () => new Date("2026-12-21T01:00:00.000Z"),
      auditor,
      tirionRunner
    });
    assert.equal(result.status, "complete");
    assert.equal(prompts.length, 2, "broken link must not be skipped as already fixed");
    assert.ok(prompts.some((prompt) => prompt.includes("Rule: broken-internal-link")));
    const state = await readRunState(rootDir, result.runId);
    const linkFinding = state.sites["broken-fixture"].findings.find(
      (finding) => finding.rule === "broken-internal-link"
    );
    assert.ok(linkFinding);
    assert.notEqual(linkFinding.status, "fixed");
    assert.notEqual(linkFinding.reason, "already fixed by an earlier fix");
    assert.equal(linkFinding.status, "rejected");
    assert.match(linkFinding.reason, /still present/);
    assert.match(linkFinding.reason, /https:\/\/example\.com\/nightlight\/demo-site\/missing\.html/);
    assert.doesNotMatch(linkFinding.reason, /127\.0\.0\.1/);
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.doesNotMatch(report, /127\.0\.0\.1/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
