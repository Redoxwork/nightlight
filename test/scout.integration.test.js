import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";
import { startStaticServer } from "../src/local-site.js";
import { createBrowserAuditor } from "../src/scout.js";

const fixtureDir = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "broken-site");

function chromiumInstalled() {
  try {
    return existsSync(chromium.executablePath());
  } catch {
    return false;
  }
}

test("real Scout with Chromium finds axe violations and a broken internal link", async (t) => {
  if (!chromiumInstalled()) {
    t.skip("Chromium is not installed; run npx playwright install chromium");
    return;
  }
  const server = await startStaticServer({ root: fixtureDir });
  const auditor = createBrowserAuditor({ maxPages: 5 });
  try {
    const site = {
      name: "Broken fixture",
      slug: "broken-fixture",
      url: `${server.url}/`,
      repo: "https://example.com/repo.git"
    };
    const result = await auditor.scanSite(site);
    const findings = result.pages.flatMap((page) => page.findings);
    const rules = new Set(findings.map((finding) => finding.rule));
    for (const rule of ["image-alt", "label", "html-has-lang", "document-title"]) {
      assert.ok(rules.has(rule), `expected real Scout to find ${rule}`);
    }
    assert.ok(
      findings.some((finding) => finding.rule === "broken-internal-link" && finding.isInternal === true),
      "expected a broken internal link finding"
    );
    assert.ok(result.pages.length >= 1);
  } finally {
    await auditor.close();
    await server.close();
  }
});
