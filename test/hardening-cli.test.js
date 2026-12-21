import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { replayCrewRun } from "../src/crew-state.js";
import { ModelBudgetExceededError } from "../src/model.js";
import { openDurableStore } from "../src/omega.js";
import { buildReportData, renderHtml, renderMarkdown } from "../src/reporter.js";
import { RunLog } from "../src/run-log.js";
import { runNightlight } from "../src/runner.js";
import { cleanErrorText } from "../src/util.js";

process.env.OMEGA_STORE_ENCRYPTION = "off";

const testTempRoot = join(import.meta.dirname, "..", ".nightlight", "test-tmp");

function projectTempDir(prefix) {
  mkdirSync(testTempRoot, { recursive: true });
  return mkdtempSync(join(testTempRoot, prefix));
}

const runnerUrl = pathToFileURL(join(process.cwd(), "src", "runner.js")).href;
const cliUrl = pathToFileURL(join(process.cwd(), "src", "cli.js")).href;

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

function quickAuditor(site) {
  return {
    async scanSite() {
      return { pages: [{ url: site?.url ?? "https://example.com/", score: 100, findings: [] }] };
    },
    async recheckPage(_site, url) {
      return { url, score: 100, findings: [] };
    },
    async close() {}
  };
}

async function readRunState(rootDir, runId) {
  const store = openDurableStore(rootDir);
  const records = (await store.list()).filter((record) => record.metadata?.nightlight?.runId === runId);
  return replayCrewRun({ records, runId, now: () => new Date() }).state;
}

async function runSignalCase(signal, expectedCode) {
  const rootDir = projectTempDir(`nightlight-signal-${signal.toLowerCase()}-`);
  try {
    writeSites(rootDir, { name: "Portfolio", url: "https://portfolio.example/", mode: "audit-only" });
    const markerPath = join(rootDir, "scan-started");
    const childScript = `
      import { writeFileSync } from "node:fs";
      import { installSignalHandlers } from ${JSON.stringify(cliUrl)};
      const { runNightlight } = await import(${JSON.stringify(runnerUrl)});
      installSignalHandlers();
      const rootDir = ${JSON.stringify(rootDir)};
      const markerPath = ${JSON.stringify(markerPath)};
      const auditor = {
        async scanSite() {
          writeFileSync(markerPath, "ready");
          setInterval(() => {}, 1000);
          await new Promise(() => {});
        },
        async recheckPage() { return { url: "https://portfolio.example/", score: 100, findings: [] }; },
        async close() {}
      };
      await runNightlight({
        rootDir,
        sitesPath: rootDir + "/sites.json",
        runId: "signal-run",
        dryRun: true,
        modelSpec: "echo",
        maxModelCalls: 0,
        maxTirionCalls: 0,
        heartbeatMs: 0,
        auditor
      });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
      cwd: process.cwd(),
      env: { ...process.env, OMEGA_STORE_ENCRYPTION: "off" },
      stdio: "ignore"
    });
    const exited = new Promise((resolve) => child.once("exit", (code, sig) => resolve({ code, sig })));
    const started = Date.now();
    while (!existsSync(markerPath)) {
      if (Date.now() - started > 15_000) throw new Error("child never started scanning");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    const sentAt = Date.now();
    child.kill(signal);
    const result = await exited;
    const exitElapsed = Date.now() - sentAt;
    assert.equal(result.code, expectedCode);
    assert.ok(exitElapsed < 10_000, `signal exit took ${exitElapsed}ms`);
    const logPath = join(rootDir, "runs", "signal-run", "run.log");
    const log = readFileSync(logPath, "utf8");
    assert.match(log, new RegExp(`stopping on ${signal} at step \\d+`));
    assert.equal(existsSync(join(rootDir, "runs", "signal-run", "lock.json")), false);
    const resumed = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      runId: "signal-run",
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 0,
      heartbeatMs: 0,
      auditor: quickAuditor(),
      now: () => new Date("2026-12-21T01:00:00.000Z")
    });
    assert.equal(resumed.status, "complete");
    assert.equal(resumed.runId, "signal-run");
    assert.match(readFileSync(logPath, "utf8"), /resumed from step \d+/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
}

test("item 2: SIGTERM logs the stop, releases the lock, exits 143 and resumes later", async () => {
  await runSignalCase("SIGTERM", 143);
});

test("item 2: SIGINT logs the stop, releases the lock, exits 130 and resumes later", async () => {
  await runSignalCase("SIGINT", 130);
});

test("item 7: ANSI codes, extra lines and long errors are cleaned in run.log and both reports", async () => {
  const noisy = `\u001b[31mbrowser exploded\u001b[0m\nsecond line ${"x".repeat(300)}`;
  assert.equal(cleanErrorText(noisy).includes("\u001b"), false);
  assert.equal(cleanErrorText(noisy), "browser exploded");
  assert.ok(cleanErrorText(`\u001b[31m${"a".repeat(400)}\u001b[0m`).length <= 200);

  const rootDir = projectTempDir("nightlight-hard-noise-");
  try {
    const dir = projectTempDir("nightlight-hard-log-");
    try {
      const log = new RunLog({ filePath: join(dir, "run.log") });
      const entry = log.append({ agent: "system", description: noisy });
      assert.equal(entry.description, "browser exploded");
      assert.equal(JSON.parse(readFileSync(join(dir, "run.log"), "utf8")).description, "browser exploded");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    writeSites(rootDir, { name: "Portfolio", url: "https://portfolio.example/", mode: "audit-only" });
    const auditor = {
      async scanSite() {
        throw new Error(noisy);
      },
      async close() {}
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 0,
      heartbeatMs: 0,
      auditor
    });
    assert.equal(result.status, "complete");
    const logPath = join(rootDir, "runs", result.runId, "run.log");
    const mdPath = join(rootDir, "runs", result.runId, "MORNING_REPORT.md");
    const htmlPath = join(rootDir, "runs", result.runId, "MORNING_REPORT.html");
    for (const file of [logPath, mdPath, htmlPath]) {
      const text = readFileSync(file, "utf8");
      assert.equal(text.includes("\u001b"), false, `${file} kept ANSI codes`);
      assert.equal(text.includes("second line"), false, `${file} kept a second line`);
      assert.match(text, /browser exploded/);
    }
    for (const line of readFileSync(logPath, "utf8").split("\n").filter(Boolean)) {
      const entry = JSON.parse(line);
      assert.ok(entry.description.length <= 200);
    }

    const data = buildReportData({
      runId: "noisy-report",
      status: "complete",
      dryRun: false,
      createdAt: "2026-12-21T01:00:00.000Z",
      startedAt: "2026-12-21T01:00:00.000Z",
      finishedAt: "2026-12-21T01:01:00.000Z",
      stepCount: 3,
      modelCalls: 0,
      estimatedCostUsd: 0,
      sites: {
        example: {
          name: "Example",
          slug: "example",
          url: "https://example.com",
          pages: { "https://example.com/": { score: 90, findings: [] } },
          findings: [
            {
              site: "Example",
              pageUrl: "https://example.com/",
              rule: "image-alt",
              status: "rejected",
              reason: noisy
            }
          ]
        }
      }
    });
    for (const rendered of [renderMarkdown(data), renderHtml(data)]) {
      assert.equal(rendered.includes("\u001b"), false);
      assert.equal(rendered.includes("second line"), false);
    }
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 9: a missing sites file fails clearly even when an active run exists", () => {
  const rootDir = projectTempDir("nightlight-hard-sites-");
  try {
    mkdirSync(join(rootDir, ".nightlight"), { recursive: true });
    writeFileSync(
      join(rootDir, ".nightlight", "active-run.json"),
      JSON.stringify({ runId: "old-run", sitesPath: join(rootDir, "old-sites.json") }),
      "utf8"
    );
    const result = spawnSync(
      process.execPath,
      [join(process.cwd(), "src", "cli.js"), "--sites", "missing.json", "--dry-run"],
      { cwd: rootDir, encoding: "utf8" }
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /could not read sites config/);
    assert.equal(result.stdout.includes("old-run"), false);
    assert.equal(existsSync(join(rootDir, "runs", "old-run", "MORNING_REPORT.md")), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 9: auto-resume is skipped when the active run used another sites file", async () => {
  const rootDir = projectTempDir("nightlight-hard-sites-diff-");
  try {
    writeSites(rootDir, { name: "Run A", url: "https://a.example/", mode: "audit-only" }, "sites-a.json");
    writeSites(rootDir, { name: "Run B", url: "https://b.example/", mode: "audit-only" }, "sites-b.json");
    const now = () => new Date("2026-12-21T01:00:00.000Z");
    const budgetClient = {
      available: true,
      unavailableReason: null,
      async ask() {
        throw new ModelBudgetExceededError({ maxCalls: 1, used: 1 });
      }
    };
    const paused = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites-a.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 1,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      auditor: quickAuditor({ url: "https://a.example/" }),
      modelClient: budgetClient,
      now
    });
    assert.equal(paused.status, "paused");
    const pointer = JSON.parse(readFileSync(join(rootDir, ".nightlight", "active-run.json"), "utf8"));
    assert.match(pointer.sitesPath, /sites-a\.json$/);

    const fresh = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites-b.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      auditor: quickAuditor({ url: "https://b.example/" }),
      now
    });
    assert.equal(fresh.status, "complete");
    assert.notEqual(fresh.runId, paused.runId);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 10: CLI exits 75 when the run lock is held and 1 on fatal errors", () => {
  const rootDir = projectTempDir("nightlight-hard-exitcodes-");
  try {
    writeSites(rootDir, { name: "Portfolio", url: "https://portfolio.example/", mode: "audit-only" });
    const outside = spawnSync(
      process.execPath,
      [join(process.cwd(), "src", "cli.js"), "--sites", join(process.cwd(), "..", "outside-sites.json"), "--dry-run"],
      { cwd: process.cwd(), encoding: "utf8" }
    );
    assert.equal(outside.status, 1);
    assert.match(outside.stderr, /--sites must point to a file inside/);
    mkdirSync(join(rootDir, "runs", "locked"), { recursive: true });
    writeFileSync(
      join(rootDir, "runs", "locked", "lock.json"),
      JSON.stringify({ pid: process.pid, hostname: hostname(), heartbeatAt: new Date().toISOString() }),
      "utf8"
    );
    const locked = spawnSync(
      process.execPath,
      [join(process.cwd(), "src", "cli.js"), "--run-id", "locked", "--dry-run"],
      { cwd: rootDir, encoding: "utf8" }
    );
    assert.equal(locked.status, 75);
    assert.match(locked.stderr, /already running/i);

    const fatal = spawnSync(
      process.execPath,
      [join(process.cwd(), "src", "cli.js"), "--dry-run"],
      {
        cwd: rootDir,
        encoding: "utf8",
        env: { ...process.env, MAX_MODEL_CALLS: "not-a-number" }
      }
    );
    assert.equal(fatal.status, 1);
    assert.match(fatal.stderr, /MAX_MODEL_CALLS/);

    const readme = readFileSync(join(process.cwd(), "README.md"), "utf8");
    const envExample = readFileSync(join(process.cwd(), ".env.example"), "utf8");
    assert.match(readme, /MAX_TIRION_CALLS/);
    assert.match(readme, /Exit codes/);
    assert.match(readme, /`75`/);
    assert.match(envExample, /MAX_TIRION_CALLS=20/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 12: a run crossing midnight keeps the branch name from the run start date", async () => {
  const rootDir = projectTempDir("nightlight-hard-midnight-");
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
    const budgetClient = {
      available: true,
      unavailableReason: null,
      async ask() {
        throw new ModelBudgetExceededError({ maxCalls: 1, used: 1 });
      }
    };
    const paused = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 1,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      auditor,
      modelClient: budgetClient,
      now: () => new Date("2026-12-21T23:59:00.000Z")
    });
    assert.equal(paused.status, "paused");

    const resumed = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      runId: paused.runId,
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      auditor,
      modelClient: { available: false, unavailableReason: "test", async ask() { return null; } },
      tirionRunner: async ({ targetDir }) => {
        writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
        return { ok: true, exitCode: 0, stdout: "", stderr: "" };
      },
      now: () => new Date("2026-12-22T00:05:00.000Z")
    });
    assert.equal(resumed.status, "complete");
    const state = await readRunState(rootDir, resumed.runId);
    assert.equal(state.sites["example-site"].branch, "nightlight/example-site-2026-12-21");
    const branches = spawnSync("git", ["--git-dir", remoteDir, "branch", "--list"], { encoding: "utf8" });
    assert.match(branches.stdout, /nightlight\/example-site-2026-12-21/);
    assert.equal(branches.stdout.includes("2026-12-22"), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("item 12: a loop cycle after midnight keeps the branch date saved in loop state", async () => {
  const rootDir = projectTempDir("nightlight-hard-loop-date-");
  try {
    writeSites(rootDir, { name: "Example Site", url: "https://example.com/", mode: "audit-only" });
    const loopDir = join(rootDir, "runs", "night-shift");
    mkdirSync(loopDir, { recursive: true });
    writeFileSync(
      join(loopDir, "loop.json"),
      JSON.stringify({ startedAt: "2026-12-21T23:50:00.000Z", cyclesCompleted: 1, keptFingerprints: [] }),
      "utf8"
    );
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      runId: "night-shift-cycle-2",
      runDir: loopDir,
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      maxTirionCalls: 20,
      heartbeatMs: 0,
      auditor: quickAuditor({ url: "https://example.com/" }),
      now: () => new Date("2026-12-22T00:05:00.000Z")
    });
    assert.equal(result.status, "complete");
    const state = await readRunState(rootDir, "night-shift-cycle-2");
    assert.equal(state.sites["example-site"].branch, "nightlight/example-site-2026-12-21");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
