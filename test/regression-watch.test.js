import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  fixKeyFor,
  loadRegressionWatch,
  markRegressions,
  recordKeptFix,
  regressionWatchPath,
  saveRegressionWatch
} from "../src/regression-watch.js";

test("regression watch persists kept fixes and marks matching findings", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-watch-"));
  try {
    const site = { name: "Demo", slug: "demo" };
    const finding = {
      pageUrl: "https://example.com/",
      source: "axe",
      rule: "image-alt",
      selector: "img.hero"
    };
    const watch = loadRegressionWatch(rootDir);
    assert.deepEqual(watch, { fixes: [] });
    recordKeptFix(watch, site, finding, "2026-12-21T01:00:00.000Z");
    recordKeptFix(watch, site, finding, "2026-12-21T02:00:00.000Z");
    assert.equal(watch.fixes.length, 1);
    assert.equal(watch.fixes[0].lastFixedAt, "2026-12-21T02:00:00.000Z");
    assert.equal(fixKeyFor("demo", finding), "demo|https://example.com/|image-alt|img.hero");
    saveRegressionWatch(rootDir, watch);
    const reloaded = loadRegressionWatch(rootDir);
    assert.equal(reloaded.fixes.length, 1);

    const current = [{ ...finding }];
    assert.equal(markRegressions(site, current, reloaded), 1);
    assert.equal(current[0].regression, true);
    assert.match(current[0].regressionDetail, /previously fixed/);
    assert.equal(markRegressions({ name: "Other", slug: "other" }, current, reloaded), 0);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("regression watch tolerates malformed files", () => {
  const rootDir = mkdtempSync(join(tmpdir(), "nightlight-watch-bad-"));
  try {
    mkdirSync(join(rootDir, ".nightlight"), { recursive: true });
    writeFileSync(regressionWatchPath(rootDir), "{not json", "utf8");
    assert.deepEqual(loadRegressionWatch(rootDir), { fixes: [] });
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
