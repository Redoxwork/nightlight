import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { replayCrewRun } from "../src/crew-state.js";
import { openDurableStore } from "../src/omega.js";
import { acquireRunLock, AlreadyRunningError, lockPathFor } from "../src/run-lock.js";
import { runNightlight } from "../src/runner.js";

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

function createRemoteSite(rootDir, html = '<img class="hero" src="hero.png">\n') {
  const workDir = join(rootDir, "work");
  const remoteDir = join(rootDir, "remote.git");
  git(rootDir, ["init", "-b", "main", workDir]);
  writeFileSync(join(workDir, "index.html"), html, "utf8");
  git(workDir, ["add", "-A"]);
  git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  git(rootDir, ["clone", "--bare", workDir, remoteDir]);
  return remoteDir;
}

function writeSites(rootDir, site, fileName = "sites.json") {
  writeFileSync(join(rootDir, fileName), JSON.stringify({ sites: [site] }), "utf8");
}

function findingFor(site, overrides = {}) {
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
    selector: "img.hero",
    html: '<img class="hero" src="hero.png">',
    failureSummary: "Add alt",
    ...overrides
  };
}

async function readRunState(rootDir, runId) {
  const store = openDurableStore(rootDir);
  const records = (await store.list()).filter((record) => record.metadata?.nightlight?.runId === runId);
  return replayCrewRun({ records, runId, now: () => new Date() }).state;
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

test("item 1: hung Tirion is killed by process group and the fix is recorded blocked", async () => {
  const rootDir = projectTempDir("nightlight-hard-tirion-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const binDir = join(rootDir, "bin");
    mkdirSync(binDir);
    const pidFile = join(rootDir, "tirion.pid");
    const childPidFile = join(rootDir, "tirion-child.pid");
    const fakeTirion = join(binDir, "tirion");
    writeFileSync(
      fakeTirion,
      `#!/bin/sh\necho $$ > "${pidFile}"\nsleep 600 &\necho $! > "${childPidFile}"\nwait\n`,
      "utf8"
    );
    chmodSync(fakeTirion, 0o755);
    const site = { name: "Example Site", slug: "example-site", url: "https://example.com", repo: remoteDir };
    const auditor = {
      async scanSite() {
        return {
          pages: [{ url: "https://example.com/", score: 85, findings: [findingFor(site)] }]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    const startedAt = Date.now();
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: false,
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      tirionBin: fakeTirion,
      tirionTimeoutMs: 1000,
      auditor,
      now: () => new Date("2026-12-21T01:00:00.000Z")
    });
    const elapsed = Date.now() - startedAt;
    assert.equal(result.status, "complete");
    assert.ok(elapsed < 16_000, `run took ${elapsed}ms, expected under timeout + 15s`);
    const log = readFileSync(join(rootDir, "runs", result.runId, "run.log"), "utf8");
    assert.match(log, /blocked: Tirion timed out/);
    const pids = [pidFile, childPidFile]
      .filter((file) => existsSync(file))
      .map((file) => Number(readFileSync(file, "utf8").trim()))
      .filter((pid) => Number.isInteger(pid) && pid > 0);
    assert.ok(pids.length >= 1, "expected the fake Tirion to record its pid");
    const deadline = Date.now() + 2000;
    while (pids.some(isAlive) && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    assert.equal(pids.some(isAlive), false, `left a process behind: ${pids.filter(isAlive).join(", ")}`);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 3: run lock rejects a fresh holder and takes over a stale lock", async () => {
  const rootDir = projectTempDir("nightlight-hard-lock-");
  try {
    const now = () => new Date("2026-12-21T01:00:00.000Z");
    const lock = acquireRunLock({ rootDir, runId: "run-1", now, heartbeatMs: 0 });
    const stored = JSON.parse(readFileSync(lock.filePath, "utf8"));
    assert.equal(stored.pid, process.pid);
    assert.equal(stored.hostname, hostname());
    assert.ok(Number.isFinite(Date.parse(stored.heartbeatAt)));
    assert.throws(
      () => acquireRunLock({ rootDir, runId: "run-1", now, heartbeatMs: 0 }),
      (err) => err instanceof AlreadyRunningError && err.code === "RUN_LOCK_HELD" && err.exitCode === 75
    );
    lock.release();
    assert.equal(existsSync(lock.filePath), false);

    const oldTime = new Date(Date.parse(now().toISOString()) - 5 * 60_000).toISOString();
    writeFileSync(
      lockPathFor(rootDir, "run-1"),
      JSON.stringify({ pid: 999999, hostname: hostname(), heartbeatAt: oldTime }),
      "utf8"
    );
    const takeover = acquireRunLock({ rootDir, runId: "run-1", now, heartbeatMs: 0 });
    const log = readFileSync(join(rootDir, "runs", "run-1", "run.log"), "utf8");
    assert.match(log, /took over stale lock from pid 999999/);
    takeover.release();

    const heartbeat = acquireRunLock({ rootDir, runId: "run-hb", heartbeatMs: 20 });
    const firstHeartbeat = JSON.parse(readFileSync(heartbeat.filePath, "utf8")).heartbeatAt;
    await new Promise((resolve) => setTimeout(resolve, 60));
    const secondHeartbeat = JSON.parse(readFileSync(heartbeat.filePath, "utf8")).heartbeatAt;
    assert.ok(Date.parse(secondHeartbeat) > Date.parse(firstHeartbeat));
    heartbeat.release();
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 3: attempts per finding step are capped at 3 and the run moves on", async () => {
  const rootDir = projectTempDir("nightlight-hard-attempts-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const site = { name: "Example Site", slug: "example-site", url: "https://example.com", repo: remoteDir };
    const auditor = {
      async scanSite() {
        return {
          pages: [
            {
              url: "https://example.com/",
              score: 85,
              findings: [
                findingFor(site),
                findingFor(site, { rule: "button-name", selector: "button.menu", impact: "critical" })
              ]
            }
          ]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    let calls = 0;
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: false,
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      auditor,
      tirionRunner: async () => {
        calls += 1;
        throw new Error("tirion crashed");
      }
    });
    assert.equal(result.status, "complete");
    assert.equal(calls, 3);
    const state = await readRunState(rootDir, result.runId);
    const finding = state.sites["example-site"].findings.find((item) => item.rule === "image-alt");
    assert.equal(finding.status, "blocked");
    assert.equal(finding.reason, "too many attempts");
    const log = readFileSync(join(rootDir, "runs", result.runId, "run.log"), "utf8");
    assert.match(log, /blocked: too many attempts/);
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /too many attempts/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 4: a damaged Omega store is moved aside and resume keeps kept fixes and branch date", async () => {
  const rootDir = projectTempDir("nightlight-hard-damaged-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const site = { name: "Example Site", slug: "example-site", url: "https://example.com", repo: remoteDir };
    const auditor = {
      async scanSite() {
        return {
          pages: [{ url: "https://example.com/", score: 85, findings: [findingFor(site)] }]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    const first = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      now: () => new Date("2026-12-21T23:59:00.000Z"),
      auditor,
      tirionRunner: async ({ targetDir }) => {
        writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
        return { ok: true, exitCode: 0, stdout: "", stderr: "" };
      }
    });
    assert.equal(first.status, "complete");
    const watch = JSON.parse(readFileSync(join(rootDir, ".nightlight", "regression-watch.json"), "utf8"));
    const keptKey = watch.fixes[0].key;
    writeFileSync(
      join(rootDir, "runs", first.runId, "loop.json"),
      JSON.stringify({ cyclesCompleted: 1, keptFingerprints: [keptKey], startedAt: "2026-12-21T23:59:00.000Z" }),
      "utf8"
    );
    const storePath = join(rootDir, ".nightlight", "omega", "runs.json");
    writeFileSync(storePath, "{ damaged omega store", "utf8");
    let calls = 0;
    const second = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      runId: first.runId,
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      now: () => new Date("2026-12-22T00:05:00.000Z"),
      auditor,
      tirionRunner: async ({ targetDir }) => {
        calls += 1;
        writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
        return { ok: true, exitCode: 0, stdout: "", stderr: "" };
      }
    });
    assert.equal(second.status, "complete");
    assert.equal(calls, 0, "kept fix must not be redone after Omega store recovery");
    const damaged = readdirSync(join(rootDir, ".nightlight", "omega")).filter((name) =>
      name.startsWith("runs.json.damaged-")
    );
    assert.ok(damaged.length >= 1);
    const log = readFileSync(join(rootDir, "runs", first.runId, "run.log"), "utf8");
    assert.match(log, /Omega store damaged; moved aside and continuing from run state/);
    assert.equal(existsSync(storePath), true);
    const state = await readRunState(rootDir, second.runId);
    const siteState = state.sites["example-site"];
    assert.equal(siteState.branch, "nightlight/example-site-2026-12-21");
    const finding = siteState.findings.find((item) => item.rule === "image-alt");
    assert.equal(finding.status, "fixed");
    assert.match(finding.reason ?? "", /already fixed by an earlier fix/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 5: a later finding already resolved by an earlier fix does not call Tirion", async () => {
  const rootDir = projectTempDir("nightlight-hard-alreadyfixed-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const site = { name: "Example Site", slug: "example-site", url: "https://example.com", repo: remoteDir };
    const auditor = {
      async scanSite() {
        return {
          pages: [
            {
              url: "https://example.com/",
              score: 75,
              findings: [
                findingFor(site, { selector: "img.one", html: '<img class="one" src="one.png">' }),
                findingFor(site, { selector: "img.two", html: '<img class="two" src="two.png">' })
              ]
            }
          ]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    let calls = 0;
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      auditor,
      tirionRunner: async ({ targetDir }) => {
        calls += 1;
        writeFileSync(
          join(targetDir, "index.html"),
          '<img class="one" alt="One">\n<img class="two" alt="Two">\n',
          "utf8"
        );
        return { ok: true, exitCode: 0, stdout: "", stderr: "" };
      }
    });
    assert.equal(result.status, "complete");
    assert.equal(calls, 1);
    const state = await readRunState(rootDir, result.runId);
    const findings = state.sites["example-site"].findings;
    assert.equal(findings.length, 2);
    assert.ok(findings.every((finding) => finding.status === "fixed"));
    assert.ok(findings.some((finding) => finding.reason === "already fixed by an earlier fix"));
    const log = readFileSync(join(rootDir, "runs", result.runId, "run.log"), "utf8");
    assert.match(log, /already fixed by an earlier fix/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 6: MAX_TIRION_CALLS defers remaining findings and shows them in the report", async () => {
  const rootDir = projectTempDir("nightlight-hard-tirion-budget-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const site = { name: "Example Site", slug: "example-site", url: "https://example.com", repo: remoteDir };
    const auditor = {
      async scanSite() {
        return {
          pages: [
            {
              url: "https://example.com/a",
              score: 85,
              findings: [findingFor(site, { pageUrl: "https://example.com/a", selector: "img.a" })]
            },
            {
              url: "https://example.com/b",
              score: 85,
              findings: [findingFor(site, { pageUrl: "https://example.com/b", selector: "img.b" })]
            }
          ]
        };
      },
      async recheckPage(siteArg, url) {
        return { url, score: 100, findings: [] };
      },
      async close() {}
    };
    let calls = 0;
    const tirionRunner = async ({ targetDir }) => {
      calls += 1;
      writeFileSync(join(targetDir, "index.html"), `<img alt="Fixed ${calls}">\n`, "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 1,
      heartbeatMs: 0,
      auditor,
      tirionRunner
    });
    assert.equal(result.status, "complete");
    assert.equal(calls, 1);
    const state = await readRunState(rootDir, result.runId);
    const findings = state.sites["example-site"].findings;
    assert.equal(findings.find((finding) => finding.pageUrl.endsWith("/a")).status, "fixed");
    const deferred = findings.find((finding) => finding.pageUrl.endsWith("/b"));
    assert.equal(deferred.status, "deferred");
    assert.equal(deferred.reason, "Tirion budget reached");
    const log = readFileSync(join(rootDir, "runs", result.runId, "run.log"), "utf8");
    assert.match(log, /deferred: Tirion budget reached/);
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /Deferred \(Tirion budget reached\)/);
    assert.match(report, /https:\/\/example\.com\/b/);
    const html = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.html"), "utf8");
    assert.match(html, /Deferred \(Tirion budget reached\)/);

    const next = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 1,
      heartbeatMs: 0,
      auditor,
      tirionRunner
    });
    assert.equal(next.status, "complete");
    assert.notEqual(next.runId, result.runId);
    assert.equal(calls, 2, "a new run starts with a fresh Tirion budget");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 6: MAX_TIRION_CALLS=0 never calls Tirion", async () => {
  const rootDir = projectTempDir("nightlight-hard-tirion-zero-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const site = { name: "Example Site", slug: "example-site", url: "https://example.com", repo: remoteDir };
    const auditor = {
      async scanSite() {
        return {
          pages: [{ url: "https://example.com/", score: 85, findings: [findingFor(site)] }]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    let calls = 0;
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 0,
      heartbeatMs: 0,
      auditor,
      tirionRunner: async () => {
        calls += 1;
        return { ok: true, exitCode: 0 };
      }
    });
    assert.equal(result.status, "complete");
    assert.equal(calls, 0);
    const state = await readRunState(rootDir, result.runId);
    assert.equal(state.sites["example-site"].findings[0].status, "deferred");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
