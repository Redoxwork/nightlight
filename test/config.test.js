import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { loadSites, parseSites } from "../src/sites.js";

const testTempRoot = join(import.meta.dirname, "..", ".nightlight", "test-tmp");

function projectTempDir(prefix) {
  mkdirSync(testTempRoot, { recursive: true });
  return mkdtempSync(join(testTempRoot, prefix));
}

test("loadConfig uses safe defaults when env and args are empty", () => {
  const config = loadConfig({ env: {}, args: {} });
  assert.equal(config.modelSpec, "echo");
  assert.equal(config.maxModelCalls, 50);
  assert.equal(config.maxTirionCalls, 20);
  assert.equal(config.heartbeatMs, 300_000);
  assert.equal(config.tirionTimeoutMs, 600_000);
  assert.equal(config.loop, false);
  assert.equal(config.dryRun, false);
  assert.equal(config.hours, 8);
  assert.equal(config.runId, null);
});

test("loadConfig reads model, budget, loop flags and env defaults", () => {
  const config = loadConfig({
    env: {
      OMEGA_MODEL: "gemini:gemini-3.5-flash",
      MAX_MODEL_CALLS: "3",
      MAX_TIRION_CALLS: "4",
      HEARTBEAT_INTERVAL_MS: "1000",
      TIRION_BIN: "/usr/local/bin/tirion",
      TIRION_TIMEOUT_MS: "2000",
      LOOP_DELAY_MS: "0",
      NIGHTLIGHT_SITES: "custom-sites.json",
      NIGHTLIGHT_RUN_ID: "run-from-env"
    },
    args: { loop: true, hours: "2.5", dryRun: true, runId: "run-from-arg", sites: "other.json" }
  });
  assert.equal(config.modelSpec, "gemini:gemini-3.5-flash");
  assert.equal(config.maxModelCalls, 3);
  assert.equal(config.maxTirionCalls, 4);
  assert.equal(config.heartbeatMs, 1000);
  assert.equal(config.tirionBin, "/usr/local/bin/tirion");
  assert.equal(config.tirionTimeoutMs, 2000);
  assert.equal(config.loopDelayMs, 0);
  assert.equal(config.loop, true);
  assert.equal(config.dryRun, true);
  assert.equal(config.hours, 2.5);
  assert.equal(config.runId, "run-from-arg");
  assert.match(config.sitesPath, /other\.json$/);
  assert.equal(
    loadConfig({ env: { GEMINI_API_KEY: "test-key" }, args: {} }).modelSpec,
    "gemini:gemini-3.5-flash"
  );
});

test("loadConfig rejects invalid numeric settings and run ids", () => {
  assert.throws(() => loadConfig({ env: { MAX_MODEL_CALLS: "-1" }, args: {} }), /MAX_MODEL_CALLS/);
  assert.throws(() => loadConfig({ env: { MAX_TIRION_CALLS: "-1" }, args: {} }), /MAX_TIRION_CALLS/);
  assert.throws(() => loadConfig({ env: { TIRION_TIMEOUT_MS: "0" }, args: {} }), /TIRION_TIMEOUT_MS/);
  assert.throws(() => loadConfig({ env: {}, args: { hours: "0" } }), /--hours/);
  assert.throws(() => loadConfig({ env: { NIGHTLIGHT_RUN_ID: "../escape" }, args: {} }), /invalid run id/);
  assert.throws(() => loadConfig({ env: {}, args: { runId: "bad/id" } }), /invalid run id/);
  assert.throws(() => loadConfig({ env: {}, args: { runId: ".hidden" } }), /invalid run id/);
});

test("parseSites validates names, URLs, duplicates and repo", () => {
  const sites = parseSites({
    sites: [
      { name: "Example Site", url: "https://example.com", repo: "https://github.com/example/site.git" },
      { name: "Second", url: "http://example.org/path", repo: "git@example.org:site.git" }
    ]
  });
  assert.deepEqual(sites, [
    {
      name: "Example Site",
      slug: "example-site",
      url: "https://example.com",
      repo: "https://github.com/example/site.git",
      mode: "fix",
      subdir: null,
      partialCopy: false
    },
    {
      name: "Second",
      slug: "second",
      url: "http://example.org/path",
      repo: "git@example.org:site.git",
      mode: "fix",
      subdir: null,
      partialCopy: false
    }
  ]);
  assert.equal(parseSites([sites[0]])[0].slug, "example-site");
  assert.throws(() => parseSites({ sites: [] }), /non-empty/);
  assert.throws(() => parseSites({}), /non-empty/);
  assert.throws(() => parseSites([{ url: "https://example.com", repo: "x" }]), /name is required/);
  assert.throws(
    () =>
      parseSites([
        { name: "Dup", url: "https://example.com", repo: "x" },
        { name: "dup", url: "https://example.org", repo: "y" }
      ]),
    /duplicate site name/
  );
  assert.throws(
    () => parseSites([{ name: "Bad", url: "not a url", repo: "x" }]),
    /valid URL/
  );
  assert.throws(
    () => parseSites([{ name: "Bad", url: "ftp://example.com", repo: "x" }]),
    /http or https/
  );
  assert.throws(
    () => parseSites([{ name: "NoRepo", url: "https://example.com" }]),
    /repo is required/
  );
});

test("parseSites supports subdir and audit-only mode", () => {
  const sites = parseSites({
    sites: [
      {
        name: "Crumb & Co demo",
        url: "https://redoxwork.github.io/nightlight/demo-site/",
        repo: "https://github.com/Redoxwork/nightlight.git",
        subdir: "./demo-site/",
        mode: "fix"
      },
      { name: "Redox portfolio", url: "https://redoxwork.github.io/", mode: "audit-only" }
    ]
  });
  assert.equal(sites[0].subdir, "demo-site");
  assert.equal(sites[0].mode, "fix");
  const normalizedSubdirs = parseSites([
    { name: "Slashy", url: "https://example.com", repo: "x", subdir: ".//demo-site//" },
    { name: "Backslash", url: "https://example.com", repo: "x", subdir: "demo\\site\\" }
  ]);
  assert.equal(normalizedSubdirs[0].subdir, "demo-site");
  assert.equal(normalizedSubdirs[1].subdir, "demo/site");
  assert.equal(sites[1].mode, "audit-only");
  assert.equal(sites[1].repo, null);
  assert.equal(sites[1].subdir, null);
  assert.throws(
    () => parseSites([{ name: "Bad", url: "https://example.com", mode: "unknown" }]),
    /mode must be/
  );
  assert.throws(
    () => parseSites([{ name: "Bad", url: "https://example.com", repo: "x", subdir: "../x" }]),
    /relative path/
  );
  assert.throws(
    () => parseSites([{ name: "Bad", url: "https://example.com", repo: "x", subdir: "" }]),
    /subdir must not be empty/
  );
});

test("parseSites parses maxPages and partialCopy and rejects invalid values", () => {
  const sites = parseSites([
    { name: "Limited", url: "https://example.com", repo: "x", maxPages: 1, partialCopy: true },
    { name: "Full", url: "https://example.com", repo: "x", maxPages: 20, partialCopy: false }
  ]);
  assert.equal(sites[0].maxPages, 1);
  assert.equal(sites[0].partialCopy, true);
  assert.equal(sites[1].maxPages, 20);
  assert.equal(sites[1].partialCopy, false);
  for (const maxPages of [0, 21, 1.5, "2", null, true]) {
    assert.throws(
      () => parseSites([{ name: "Bad", url: "https://example.com", repo: "x", maxPages }]),
      /maxPages must be an integer from 1 to 20/
    );
  }
  for (const partialCopy of ["true", 1, null]) {
    assert.throws(
      () => parseSites([{ name: "Bad", url: "https://example.com", repo: "x", partialCopy }]),
      /partialCopy must be a boolean/
    );
  }
});

test("sites.threejs.json limits the crawl and marks the local copy as partial", () => {
  const sites = loadSites(new URL("../sites.threejs.json", import.meta.url));
  assert.equal(sites.length, 1);
  assert.equal(sites[0].url, "https://threejs.org/examples/");
  assert.equal(sites[0].maxPages, 1);
  assert.equal(sites[0].partialCopy, true);
  assert.equal(sites[0].subdir, "real-sites/threejs-examples");
});

test("loadConfig reads NIGHTLIGHT_CYCLE_MINUTES and defaults to 20 minutes", () => {
  const defaults = loadConfig({ env: {}, args: {} });
  assert.equal(defaults.cycleMinutes, 20);
  assert.equal(defaults.cycleMs, 20 * 60_000);
  assert.equal(defaults.loopDelayMs, 20 * 60_000);
  const configured = loadConfig({ env: { NIGHTLIGHT_CYCLE_MINUTES: "2.5" }, args: {} });
  assert.equal(configured.cycleMinutes, 2.5);
  assert.equal(configured.cycleMs, 150_000);
  assert.equal(configured.loopDelayMs, 150_000);
  assert.throws(
    () => loadConfig({ env: { NIGHTLIGHT_CYCLE_MINUTES: "-1" }, args: {} }),
    /NIGHTLIGHT_CYCLE_MINUTES/
  );
});

test("sites.json lists the demo fix site and the audit-only portfolio", () => {
  const sites = loadSites(new URL("../sites.json", import.meta.url));
  assert.equal(sites.length, 2);
  assert.equal(sites[0].name, "Crumb & Co demo");
  assert.equal(sites[0].subdir, "demo-site");
  assert.equal(sites[0].mode, "fix");
  assert.equal(sites[0].repo, "https://github.com/Redoxwork/nightlight.git");
  assert.equal(sites[1].name, "Redox portfolio");
  assert.equal(sites[1].mode, "audit-only");
  assert.equal(sites[1].repo, null);
});

test("loadSites reads a JSON file and reports read errors", () => {
  const dir = projectTempDir("nightlight-sites-");
  try {
    const filePath = join(dir, "sites.json");
    writeFileSync(
      filePath,
      JSON.stringify({ sites: [{ name: "Example", url: "https://example.com", repo: "repo" }] }),
      "utf8"
    );
    assert.equal(loadSites(filePath)[0].slug, "example");
    assert.throws(() => loadSites(join(dir, "missing.json")), /could not read sites config/);
    assert.throws(() => loadSites(dir), /not a regular file/);
    assert.throws(
      () => loadSites(join(process.cwd(), "..", "outside-sites.json")),
      /--sites must point to a file inside/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
