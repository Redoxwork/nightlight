import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadConfig } from "../src/config.js";
import { loadSites, parseSites } from "../src/sites.js";

test("loadConfig uses safe defaults when env and args are empty", () => {
  const config = loadConfig({ env: {}, args: {} });
  assert.equal(config.modelSpec, "echo");
  assert.equal(config.maxModelCalls, 50);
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

test("loadConfig rejects invalid numeric settings", () => {
  assert.throws(() => loadConfig({ env: { MAX_MODEL_CALLS: "-1" }, args: {} }), /MAX_MODEL_CALLS/);
  assert.throws(() => loadConfig({ env: { TIRION_TIMEOUT_MS: "0" }, args: {} }), /TIRION_TIMEOUT_MS/);
  assert.throws(() => loadConfig({ env: {}, args: { hours: "0" } }), /--hours/);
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
      repo: "https://github.com/example/site.git"
    },
    {
      name: "Second",
      slug: "second",
      url: "http://example.org/path",
      repo: "git@example.org:site.git"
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

test("loadSites reads a JSON file and reports read errors", () => {
  const dir = mkdtempSync(join(tmpdir(), "nightlight-sites-"));
  try {
    const filePath = join(dir, "sites.json");
    writeFileSync(
      filePath,
      JSON.stringify({ sites: [{ name: "Example", url: "https://example.com", repo: "repo" }] }),
      "utf8"
    );
    assert.equal(loadSites(filePath)[0].slug, "example");
    assert.throws(() => loadSites(join(dir, "missing.json")), /could not read sites config/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
