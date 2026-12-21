import assert from "node:assert/strict";
import test from "node:test";
import { createBrowserAuditor } from "../src/scout.js";

function fakeBrowser({ linksByUrl = {}, failUrls = new Set(), statusByUrl = {} } = {}) {
  const state = { visited: [], closedPages: 0, closedBrowsers: 0 };
  let currentUrl = null;
  const page = {
    async goto(url) {
      currentUrl = url;
      state.visited.push(url);
      if (failUrls.has(url)) throw new Error("navigation failed");
      return { status: () => statusByUrl[url] ?? 200 };
    },
    async $$eval(selector, callback) {
      if (selector !== "a[href]") return [];
      return callback((linksByUrl[currentUrl] ?? []).map((href) => ({ href })));
    },
    async close() {
      state.closedPages += 1;
    }
  };
  const browser = {
    async newPage() {
      return page;
    },
    async close() {
      state.closedBrowsers += 1;
    }
  };
  return { state, browser };
}

const site = { name: "Example", slug: "example", url: "https://example.com/", repo: "/tmp/repo" };

test("scanner crawls same-origin pages up to maxPages and closes its page", async () => {
  const { state, browser } = fakeBrowser({
    linksByUrl: {
      "https://example.com/": [
        "https://example.com/about#team",
        "https://other.example/page",
        "mailto:test@example.com",
        "https://example.com/about"
      ],
      "https://example.com/about": ["https://example.com/contact"]
    }
  });
  const audited = [];
  const auditor = createBrowserAuditor({
    maxPages: 2,
    launch: async () => browser,
    auditPageFn: async (_page, url) => {
      audited.push(url);
      return { url, score: 90, findings: [] };
    }
  });
  const result = await auditor.scanSite(site);
  assert.deepEqual(audited, ["https://example.com/", "https://example.com/about"]);
  assert.equal(result.pages.length, 2);
  assert.equal(state.closedPages, 1);
  await auditor.close();
  assert.equal(state.closedBrowsers, 1);
  await auditor.close();
  assert.equal(state.closedBrowsers, 1);
});

test("scanner skips a broken child page but fails when the start page fails", async () => {
  const { browser } = fakeBrowser({
    linksByUrl: {
      "https://example.com/": ["https://example.com/broken"]
    },
    failUrls: new Set(["https://example.com/broken"])
  });
  const auditor = createBrowserAuditor({
    maxPages: 5,
    launch: async () => browser,
    auditPageFn: async (_page, url) => ({ url, score: 100, findings: [] })
  });
  const result = await auditor.scanSite(site);
  assert.deepEqual(
    result.pages.map((page) => page.url),
    ["https://example.com/"]
  );

  const failing = fakeBrowser({ failUrls: new Set(["https://example.com/"]) });
  const failingAuditor = createBrowserAuditor({
    maxPages: 5,
    launch: async () => failing.browser,
    auditPageFn: async (_page, url) => ({ url, score: 100, findings: [] })
  });
  await assert.rejects(() => failingAuditor.scanSite(site), /navigation failed/);
  assert.equal(failing.state.closedPages, 1);
});

test("scanner skips HTTP error child pages and rejects a failing start page", async () => {
  const { browser } = fakeBrowser({
    linksByUrl: {
      "https://example.com/": ["https://example.com/missing"]
    },
    statusByUrl: { "https://example.com/missing": 404 }
  });
  const auditor = createBrowserAuditor({
    maxPages: 5,
    launch: async () => browser,
    auditPageFn: async (_page, url) => ({ url, score: 100, findings: [] })
  });
  const result = await auditor.scanSite(site);
  assert.equal(result.pages.length, 1);

  const badStart = fakeBrowser({ statusByUrl: { "https://example.com/": 500 } });
  const badAuditor = createBrowserAuditor({
    maxPages: 5,
    launch: async () => badStart.browser,
    auditPageFn: async (_page, url) => ({ url, score: 100, findings: [] })
  });
  await assert.rejects(() => badAuditor.scanSite(site), /HTTP 500/);
});

test("recheckPage navigates and audits the page, rejecting HTTP errors", async () => {
  const { state, browser } = fakeBrowser({
    statusByUrl: { "https://example.com/gone": 410 }
  });
  const audited = [];
  const auditor = createBrowserAuditor({
    launch: async () => browser,
    auditPageFn: async (_page, url) => {
      audited.push(url);
      return { url, score: 100, findings: [] };
    }
  });
  const result = await auditor.recheckPage(site, "https://example.com/about");
  assert.equal(result.score, 100);
  assert.deepEqual(audited, ["https://example.com/about"]);
  await assert.rejects(
    () => auditor.recheckPage(site, "https://example.com/gone"),
    /HTTP 410/
  );
  assert.equal(state.closedPages, 2);
});

test("recheckPage skips navigation error handling when page has no response", async () => {
  const { browser } = fakeBrowser();
  const auditor = createBrowserAuditor({
    launch: async () => browser,
    auditPageFn: async (_page, url) => ({ url, score: 88, findings: [] })
  });
  const result = await auditor.recheckPage(site, "https://example.com/about");
  assert.equal(result.score, 88);
});
