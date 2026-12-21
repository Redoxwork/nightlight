import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { applyFix, buildFixBrief } from "../src/fixer.js";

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
