import assert from "node:assert/strict";
import test from "node:test";
import { auditPage, createBrowserAuditor } from "../src/scout.js";

function fakeBrowser({ linksByUrl = {}, failUrls = new Set(), statusByUrl = {}, failLinkUrls = new Set() } = {}) {
  const state = { visited: [], openedContexts: 0, closedContexts: 0, closedPages: 0, closedBrowsers: 0 };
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
      if (failLinkUrls.has(currentUrl)) throw new Error("link extraction failed");
      return callback((linksByUrl[currentUrl] ?? []).map((href) => ({ href })));
    },
    async close() {
      state.closedPages += 1;
    }
  };
  const context = {
    async newPage() {
      return page;
    },
    async close() {
      state.closedContexts += 1;
    }
  };
  const browser = {
    async newContext() {
      state.openedContexts += 1;
      return context;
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
  assert.equal(state.openedContexts, 1);
  assert.equal(state.closedPages, 1);
  assert.equal(state.closedContexts, 1);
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
  assert.equal(failing.state.closedContexts, 1);
});

test("scanner skips HTTP error child pages and rejects a failing start page", async () => {
  const { browser } = fakeBrowser({
    linksByUrl: {
      "https://example.com/": ["https://example.com/missing", "https://example.com/down"]
    },
    statusByUrl: { "https://example.com/missing": 404, "https://example.com/down": 503 }
  });
  const auditor = createBrowserAuditor({
    maxPages: 5,
    launch: async () => browser,
    auditPageFn: async (_page, url) => ({ url, score: 100, findings: [] })
  });
  const result = await auditor.scanSite(site);
  assert.equal(result.pages.length, 1);
  assert.deepEqual(result.failedPages, [
    { url: "https://example.com/down", error: "page returned HTTP 503" }
  ]);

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

test("recheckPage propagates navigation errors and close is safe before launch", async () => {
  const { browser } = fakeBrowser({ failUrls: new Set(["https://example.com/down"]) });
  const idle = createBrowserAuditor({ launch: async () => browser });
  await idle.close();
  const auditor = createBrowserAuditor({
    launch: async () => browser,
    auditPageFn: async (_page, url) => ({ url, score: 90, findings: [] })
  });
  await assert.rejects(() => auditor.recheckPage(site, "https://example.com/down"), /navigation failed/);
});

test("scanner skips malformed, off-origin and failed-audit links and tolerates link extraction errors", async () => {
  const { browser } = fakeBrowser({
    linksByUrl: {
      "https://example.com/": [
        "http://[",
        "mailto:test@example.com",
        "https://other.example/page",
        "https://example.com/bad-audit",
        "https://example.com/good"
      ]
    },
    failLinkUrls: new Set(["https://example.com/good"])
  });
  const auditor = createBrowserAuditor({
    maxPages: 5,
    launch: async () => browser,
    auditPageFn: async (_page, url) => {
      if (url.endsWith("bad-audit")) throw new Error("audit failed");
      return { url, score: 100, findings: [] };
    }
  });
  const result = await auditor.scanSite(site);
  assert.deepEqual(
    result.pages.map((page) => page.url),
    ["https://example.com/", "https://example.com/good"]
  );
});

test("auditPage combines axe violations with broken link, image and unreachable references", async () => {
  const elements = [
    { tagName: "A", href: "https://example.com/ok" },
    { tagName: "A", href: "https://example.com/ok" },
    { tagName: "A", href: "https://other.example/missing" },
    { tagName: "A", href: "mailto:test@example.com" },
    { tagName: "A", href: "http://[" },
    { tagName: "IMG", src: "https://example.com/broken.png" },
    { tagName: "A", href: "https://example.com/unreachable" }
  ];
  const page = {
    async $$eval() {
      return elements.map((element) => ({
        tag: element.tagName.toLowerCase(),
        url: element.tagName === "IMG" ? element.src : element.href
      }));
    }
  };
  const fetched = [];
  const fetchImpl = async (url) => {
    fetched.push(url);
    if (url.includes("unreachable")) throw new Error("network down");
    const status = url.includes("broken.png") ? 503 : url.includes("missing") ? 404 : 200;
    let cancelled = false;
    return {
      status,
      body: {
        cancel() {
          cancelled = true;
        }
      },
      get cancelled() {
        return cancelled;
      }
    };
  };
  const axeBuilder = () => ({
    async analyze() {
      return {
        violations: [
          {
            id: "image-alt",
            impact: "serious",
            description: "Images must have alternate text",
            help: "Ensure images have alternate text",
            helpUrl: "https://example.com/rule",
            nodes: [
              {
                impact: "critical",
                target: ["img", ".hero"],
                html: '<img class="hero">',
                failureSummary: "Add alt"
              }
            ]
          }
        ]
      };
    }
  });
  const result = await auditPage(page, "https://example.com/", { site, axeBuilder, fetchImpl });
  assert.equal(result.url, "https://example.com/");
  assert.equal(result.score, 70);
  assert.equal(result.findings.length, 4);
  const rules = result.findings.map((finding) => finding.rule).sort();
  assert.deepEqual(rules, ["broken-external-link", "broken-image", "broken-internal-link", "image-alt"]);
  const image = result.findings.find((finding) => finding.rule === "broken-image");
  assert.equal(image.isImage, true);
  assert.equal(image.isInternal, true);
  assert.match(image.description, /503/);
  const external = result.findings.find((finding) => finding.rule === "broken-external-link");
  assert.equal(external.isInternal, false);
  const unreachable = result.findings.find((finding) => finding.rule === "broken-internal-link");
  assert.match(unreachable.description, /no response/);
  assert.equal(fetched.length, 4);
  assert.ok(result.findings.every((finding) => typeof finding.id === "string" && finding.id.length === 12));
});

test("auditPage tolerates empty axe results and a page without queryable references", async () => {
  const page = {
    async $$eval() {
      throw new Error("not available");
    }
  };
  const result = await auditPage(page, "https://example.com/", {
    site,
    axeBuilder: () => ({ analyze: async () => ({}) })
  });
  assert.deepEqual(result, { url: "https://example.com/", score: 100, findings: [] });
});

test("scanner honors a per-site maxPages override", async () => {
  const { browser } = fakeBrowser({
    linksByUrl: {
      "https://example.com/": ["https://example.com/about", "https://example.com/contact"]
    }
  });
  const audited = [];
  const auditor = createBrowserAuditor({
    maxPages: 20,
    launch: async () => browser,
    auditPageFn: async (_page, url) => {
      audited.push(url);
      return { url, score: 100, findings: [] };
    }
  });
  await auditor.scanSite({ ...site, maxPages: 1 });
  assert.deepEqual(audited, ["https://example.com/"]);
});

test("partialCopy local audits ignore missing local files while live audits still report them", async () => {
  const elements = [
    { tag: "A", href: "http://127.0.0.1:4321/missing.html" },
    { tag: "IMG", src: "http://127.0.0.1:4321/missing.png" }
  ];
  const page = {
    async $$eval() {
      return elements.map((element) => ({
        tag: element.tag.toLowerCase(),
        url: element.A_OR_SRC ?? element.href ?? element.src
      }));
    }
  };
  const localSite = { name: "Example", slug: "example", url: "http://127.0.0.1:4321/" };
  const localFetch = async () => ({ status: 404, body: { cancel() {} } });
  const axeBuilder = () => ({ analyze: async () => ({ violations: [] }) });
  const partialLocal = await auditPage(page, "http://127.0.0.1:4321/", {
    site: { ...localSite, partialCopy: true },
    axeBuilder,
    fetchImpl: localFetch
  });
  assert.deepEqual(partialLocal.findings, []);
  const fullLocal = await auditPage(page, "http://127.0.0.1:4321/", {
    site: { ...localSite, partialCopy: false },
    axeBuilder,
    fetchImpl: localFetch
  });
  assert.deepEqual(
    fullLocal.findings.map((finding) => finding.rule).sort(),
    ["broken-image", "broken-internal-link"]
  );
  const livePage = {
    async $$eval() {
      return [
        { tag: "a", url: "https://example.com/missing.html" },
        { tag: "img", url: "https://example.com/missing.png" }
      ];
    }
  };
  const live = await auditPage(livePage, "https://example.com/", {
    site: { name: "Example", slug: "example", url: "https://example.com/", partialCopy: true },
    axeBuilder,
    fetchImpl: localFetch
  });
  assert.deepEqual(
    live.findings.map((finding) => finding.rule).sort(),
    ["broken-image", "broken-internal-link"]
  );
});
