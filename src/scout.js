import AxeBuilder from "@axe-core/playwright";
import { chromium } from "playwright";
import { createFindingId, scoreFindings } from "./findings.js";
import { truncate } from "./util.js";

const MAX_REFS_PER_PAGE = 100;
const REF_TIMEOUT_MS = 10_000;
const NAVIGATION_TIMEOUT_MS = 30_000;
const REF_CHUNK_SIZE = 5;

function normalizePageUrl(rawUrl, base) {
  const url = new URL(rawUrl, base);
  url.hash = "";
  return url.href;
}

function isHttpUrl(url) {
  return url.protocol === "http:" || url.protocol === "https:";
}

function axeFindings(site, pageUrl, violations) {
  const findings = [];
  for (const violation of violations) {
    for (const node of violation.nodes ?? []) {
      findings.push({
        site: site.name,
        siteSlug: site.slug,
        pageUrl,
        source: "axe",
        rule: violation.id,
        impact: node.impact ?? violation.impact ?? "moderate",
        description: violation.description ?? "",
        help: violation.help ?? "",
        helpUrl: violation.helpUrl ?? "",
        selector: (node.target ?? []).map(String).join(" "),
        html: truncate(node.html ?? "", 500),
        failureSummary: truncate(node.failureSummary ?? "", 500)
      });
    }
  }
  return findings;
}

async function collectPageRefs(page) {
  try {
    const refs = await page.$$eval("a[href], img[src]", (elements) =>
      elements.map((element) => {
        const tag = element.tagName.toLowerCase();
        return {
          tag,
          url: tag === "img" ? element.src : element.href
        };
      })
    );
    return { refs: Array.isArray(refs) ? refs : [], ok: true };
  } catch {
    return { refs: [], ok: false };
  }
}

async function fetchStatus(url, fetchImpl = fetch) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), REF_TIMEOUT_MS);
  try {
    const response = await fetchImpl(url, {
      method: "GET",
      redirect: "follow",
      signal: controller.signal,
      headers: { "user-agent": "NightlightAudit/1.0" }
    });
    await response.body?.cancel?.();
    return response.status;
  } catch {
    return 0;
  } finally {
    clearTimeout(timer);
  }
}

function isLocalCopyAudit(site, origin) {
  if (!site?.partialCopy) return false;
  if (site.localCopy === true) return true;
  try {
    const host = new URL(origin).hostname;
    return host === "localhost" || host === "127.0.0.1" || host === "::1" || host === "[::1]";
  } catch {
    return false;
  }
}

async function brokenReferenceFindings(site, pageUrl, refs, origin, { fetchImpl = fetch } = {}) {
  const partialLocalCopy = isLocalCopyAudit(site, origin);
  const unique = new Map();
  for (const ref of refs) {
    if (!ref.url) continue;
    let parsed;
    try {
      parsed = new URL(ref.url);
    } catch {
      continue;
    }
    if (!isHttpUrl(parsed)) continue;
    const key = `${ref.tag}|${parsed.href}`;
    if (!unique.has(key)) unique.set(key, { tag: ref.tag, url: parsed.href });
  }
  const entries = [...unique.values()].slice(0, MAX_REFS_PER_PAGE);
  const findings = [];
  for (let index = 0; index < entries.length; index += REF_CHUNK_SIZE) {
    const batch = entries.slice(index, index + REF_CHUNK_SIZE);
    const checked = await Promise.all(
      batch.map(async (entry) => ({ ...entry, status: await fetchStatus(entry.url, fetchImpl) }))
    );
    for (const entry of checked) {
      if (entry.status > 0 && entry.status < 400) continue;
      const isImage = entry.tag === "img";
      const isInternal = new URL(entry.url).origin === origin;
      if (partialLocalCopy && isInternal && entry.status === 404) continue;
      const rule = isImage ? "broken-image" : isInternal ? "broken-internal-link" : "broken-external-link";
      findings.push({
        site: site.name,
        siteSlug: site.slug,
        pageUrl,
        source: "link-check",
        rule,
        impact: "serious",
        description: `${isImage ? "Image" : "Link"} returned ${entry.status || "no response"}`,
        help: `Broken ${isImage ? "image" : "link"}: ${entry.url}`,
        selector: `${entry.tag}[${isImage ? "src" : "href"}="${entry.url}"]`,
        html: "",
        failureSummary: `HTTP status ${entry.status || "unreachable"}`,
        targetUrl: entry.url,
        isImage,
        isInternal
      });
    }
  }
  return findings;
}

export async function auditPage(
  page,
  url,
  {
    site,
    origin = new URL(url).origin,
    axeBuilder = (target) => new AxeBuilder({ page: target }),
    fetchImpl = fetch
  } = {}
) {
  const axeResults = await axeBuilder(page).analyze();
  const collected = await collectPageRefs(page);
  const findings = [
    ...axeFindings(site, url, axeResults.violations ?? []),
    ...(await brokenReferenceFindings(site, url, collected.refs, origin, { fetchImpl }))
  ].map((finding) => ({ ...finding, id: createFindingId(site.slug, finding) }));
  const result = { url, score: scoreFindings(findings), findings };
  Object.defineProperty(result, "checks", {
    value: { axe: true, linkCheck: collected.ok },
    enumerable: false
  });
  return result;
}

async function crawlSite(page, site, { maxPages, auditPageFn }) {
  const origin = new URL(site.url).origin;
  const queue = [normalizePageUrl(site.url)];
  const seen = new Set();
  const pages = [];
  const failedPages = [];
  while (queue.length > 0 && pages.length < maxPages) {
    const url = queue.shift();
    if (seen.has(url)) continue;
    seen.add(url);
    let response;
    try {
      response = await page.goto(url, { waitUntil: "networkidle", timeout: NAVIGATION_TIMEOUT_MS });
    } catch (err) {
      if (pages.length === 0) throw err;
      failedPages.push({ url, error: err.message });
      continue;
    }
    if (response && response.status() >= 400) {
      const status = response.status();
      if (pages.length === 0) throw new Error(`page ${url} returned HTTP ${status}`);
      // A missing page reached via a link is already covered by a broken-link finding.
      if (status < 500) continue;
      failedPages.push({ url, error: `page returned HTTP ${status}` });
      continue;
    }
    let audit;
    try {
      audit = await auditPageFn(page, url, { site, origin });
    } catch (err) {
      if (pages.length === 0) throw err;
      failedPages.push({ url, error: err.message });
      continue;
    }
    pages.push(audit);
    const links = await page
      .$$eval("a[href]", (anchors) => anchors.map((anchor) => anchor.href))
      .catch(() => []);
    for (const link of links) {
      let normalized;
      try {
        normalized = normalizePageUrl(link);
      } catch {
        continue;
      }
      const parsed = new URL(normalized);
      if (isHttpUrl(parsed) && parsed.origin === origin && !seen.has(normalized)) {
        queue.push(normalized);
      }
    }
  }
  return { pages, failedPages };
}

export function createBrowserAuditor({
  maxPages = 20,
  launch = () => chromium.launch({ headless: true }),
  auditPageFn = auditPage
} = {}) {
  let browserPromise = null;
  const getBrowser = () => {
    browserPromise ??= launch();
    return browserPromise;
  };
  const withPage = async (work) => {
    const browser = await getBrowser();
    const context = await browser.newContext();
    try {
      const page = await context.newPage();
      try {
        return await work(page);
      } finally {
        await page.close();
      }
    } finally {
      await context.close();
    }
  };
  return {
    scanSite(site) {
      const pageLimit = Number.isInteger(site?.maxPages) ? site.maxPages : maxPages;
      return withPage((page) => crawlSite(page, site, { maxPages: pageLimit, auditPageFn }));
    },
    recheckPage(site, pageUrl) {
      return withPage(async (page) => {
        const response = await page.goto(pageUrl, {
          waitUntil: "networkidle",
          timeout: NAVIGATION_TIMEOUT_MS
        });
        if (response && response.status() >= 400) {
          throw new Error(`page ${pageUrl} returned HTTP ${response.status()}`);
        }
        return auditPageFn(page, pageUrl, { site, origin: new URL(pageUrl).origin });
      });
    },
    async close() {
      if (!browserPromise) return;
      const browser = await browserPromise;
      browserPromise = null;
      await browser.close();
    }
  };
}
