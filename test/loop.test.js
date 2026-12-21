import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";
import { loadLoopState, runNightlightLoop } from "../src/loop.js";
import { runNightlight } from "../src/runner.js";

process.env.OMEGA_STORE_ENCRYPTION = "off";

const testTempRoot = join(import.meta.dirname, "..", ".nightlight", "test-tmp");

function projectTempDir(prefix) {
  mkdirSync(testTempRoot, { recursive: true });
  return mkdtempSync(join(testTempRoot, prefix));
}

const loopUrl = pathToFileURL(join(process.cwd(), "src", "loop.js")).href;
const runnerUrl = pathToFileURL(join(process.cwd(), "src", "runner.js")).href;

function writeSites(rootDir) {
  writeFileSync(
    join(rootDir, "sites.json"),
    JSON.stringify({
      sites: [{ name: "Portfolio", url: "https://portfolio.example/", mode: "audit-only" }]
    }),
    "utf8"
  );
}

function quickAuditor() {
  return {
    async scanSite(site) {
      return { pages: [{ url: site.url, score: 100, findings: [] }] };
    },
    async recheckPage() {
      return { url: "https://portfolio.example/", score: 100, findings: [] };
    },
    async close() {}
  };
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function createRemoteSite(rootDir) {
  const workDir = join(rootDir, "work");
  const remoteDir = join(rootDir, "remote.git");
  git(rootDir, ["init", "-b", "main", workDir]);
  writeFileSync(join(workDir, "index.html"), '<img class="hero" src="hero.png">\n', "utf8");
  git(workDir, ["add", "-A"]);
  git(workDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  git(rootDir, ["clone", "--bare", workDir, remoteDir]);
  return remoteDir;
}

function writeFixSite(rootDir, remoteDir) {
  writeFileSync(
    join(rootDir, "sites.json"),
    JSON.stringify({
      sites: [{ name: "Example Site", url: "https://example.com/", repo: remoteDir, mode: "fix" }]
    }),
    "utf8"
  );
}

function pageFinding(site) {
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
    failureSummary: "Add alt"
  };
}

function fixingAuditor() {
  let scans = 0;
  return {
    async scanSite(site) {
      scans += 1;
      if (scans === 1) {
        return { pages: [{ url: site.url, score: 65, findings: [pageFinding(site)] }] };
      }
      return { pages: [{ url: site.url, score: 100, findings: [] }] };
    },
    async recheckPage(site, url) {
      return { url: url ?? "https://example.com/", score: 100, findings: [] };
    },
    async close() {}
  };
}

function tirionFixer() {
  return async ({ targetDir }) => {
    writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
    return { ok: true, exitCode: 0, stdout: "", stderr: "" };
  };
}

function baseConfig(rootDir, runId) {
  return {
    rootDir,
    sitesPath: join(rootDir, "sites.json"),
    dryRun: true,
    modelSpec: "echo",
    maxModelCalls: 0,
    heartbeatMs: 0,
    cycleMs: 0,
    loopDelayMs: 0,
    hours: 1,
    runId
  };
}

function readLog(filePath) {
  return readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

test("killing during cycle 3 resumes cycle 3 from its saved Omega step on restart", async () => {
  const rootDir = projectTempDir("nightlight-loop-kill-");
  try {
    writeSites(rootDir);
    const markerPath = join(rootDir, "cycle-3-started");
    const childScript = `
      import { writeFileSync } from "node:fs";
      const { runNightlightLoop } = await import(${JSON.stringify(loopUrl)});
      const { runNightlight } = await import(${JSON.stringify(runnerUrl)});
      const rootDir = ${JSON.stringify(rootDir)};
      const markerPath = ${JSON.stringify(markerPath)};
      const fixedNow = () => new Date("2026-12-21T01:00:00.000Z");
      const auditor = {
        async scanSite(site) {
          if (currentCycle === 3) {
            writeFileSync(markerPath, "ready");
            await new Promise(() => {});
          }
          return { pages: [{ url: site.url, score: 100, findings: [] }] };
        },
        async recheckPage() { return { url: "https://portfolio.example/", score: 100, findings: [] }; },
        async close() {}
      };
      let currentCycle = 0;
      const runCycle = (options) => {
        currentCycle = options.cycleNumber ?? 1;
        return runNightlight({
          ...options,
          dryRun: true,
          modelSpec: "echo",
          maxModelCalls: 0,
          heartbeatMs: 0,
          now: fixedNow,
          auditor
        });
      };
      await runNightlightLoop({
        config: ${JSON.stringify(baseConfig(rootDir, "loop-crash"))},
        runCycle,
        sleep: async () => {}
      });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
      cwd: process.cwd(),
      env: { ...process.env, OMEGA_STORE_ENCRYPTION: "off" },
      stdio: "ignore"
    });
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    const started = Date.now();
    while (!existsSync(markerPath)) {
      if (Date.now() - started > 20_000) throw new Error("child never reached cycle 3");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    child.kill("SIGKILL");
    const killed = await exited;
    assert.equal(killed.signal, "SIGKILL");

    const loopDir = join(rootDir, "runs", "loop-crash");
    const afterKill = loadLoopState(loopDir);
    assert.equal(afterKill.cyclesCompleted, 2);
    assert.equal(afterKill.cycleInProgress.number, 3);
    assert.equal(afterKill.cycleInProgress.id, "loop-crash-cycle-3");

    let sawCycle = null;
    const stop = new Error("stop after resumed cycle");
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: baseConfig(rootDir, "loop-crash"),
          runCycle: (options) => {
            sawCycle = options.cycleNumber;
            return runNightlight({
              ...options,
              dryRun: true,
              modelSpec: "echo",
              maxModelCalls: 0,
              heartbeatMs: 0,
              now: () => new Date("2026-12-21T01:00:00.000Z"),
              auditor: quickAuditor()
            });
          },
          sleep: async () => {
            throw stop;
          }
        }),
      (err) => err === stop
    );
    assert.equal(sawCycle, 3);
    const afterRestart = loadLoopState(loopDir);
    assert.equal(afterRestart.cyclesCompleted, 3);
    assert.equal(afterRestart.cycleInProgress, null);
    const entries = readLog(join(loopDir, "run.log"));
    assert.ok(entries.some((entry) => /^resumed cycle 3 from step \d+$/.test(entry.description)));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("restart after a completed cycle starts cycle N+1 in the same run directory", async () => {
  const rootDir = projectTempDir("nightlight-loop-restart-");
  try {
    writeSites(rootDir);
    const loopDir = join(rootDir, "runs", "loop-restart");
    const stop = new Error("stop loop");
    const runCycle = (options) =>
      runNightlight({
        ...options,
        dryRun: true,
        modelSpec: "echo",
        maxModelCalls: 0,
        heartbeatMs: 0,
        now: () => new Date("2026-12-21T01:00:00.000Z"),
        auditor: quickAuditor()
      });
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: baseConfig(rootDir, "loop-restart"),
          runCycle,
          sleep: async () => {
            throw stop;
          }
        }),
      (err) => err === stop
    );
    const firstLoop = loadLoopState(loopDir);
    assert.equal(firstLoop.cyclesCompleted, 1);
    assert.equal(firstLoop.cycleInProgress, null);

    const calls = [];
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: baseConfig(rootDir, "loop-restart"),
          runCycle: (options) => {
            calls.push({
              cycleNumber: options.cycleNumber,
              runId: options.runId,
              runDir: options.runDir,
              logFilePath: options.logFilePath
            });
            return runCycle(options);
          },
          sleep: async () => {
            throw stop;
          }
        }),
      (err) => err === stop
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].cycleNumber, 2);
    assert.equal(calls[0].runId, "loop-restart-cycle-2");
    assert.equal(calls[0].runDir, loopDir);
    assert.equal(calls[0].logFilePath, join(loopDir, "run.log"));
    const secondLoop = loadLoopState(loopDir);
    assert.equal(secondLoop.cyclesCompleted, 2);
    assert.equal(secondLoop.cycleInProgress, null);
    const entries = readLog(join(loopDir, "run.log"));
    assert.ok(entries.some((entry) => entry.description === "night shift resumed after restart"));
    const report = readFileSync(join(loopDir, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /Run `loop-restart`/);
    assert.match(report, /Cycles: 2/);
    assert.match(report, /## Timeline/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("two-cycle night report keeps cycle 1 fixes and grade change when cycle 2 finds nothing", async () => {
  const rootDir = projectTempDir("nightlight-loop-two-cycle-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeFixSite(rootDir, remoteDir);
    const seen = [];
    const auditor = fixingAuditor();
    const stop = new Error("stop after cycle 2");
    const fixedNow = () => new Date("2026-12-21T01:00:00.000Z");
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: { ...baseConfig(rootDir, "loop-two-cycle"), dryRun: false },
          runCycle: (options) => {
            seen.push(options.cycleNumber);
            return runNightlight({
              ...options,
              dryRun: false,
              modelSpec: "echo",
              maxModelCalls: 0,
              maxTirionCalls: 20,
              heartbeatMs: 0,
              env: {},
              now: fixedNow,
              auditor,
              tirionRunner: tirionFixer()
            });
          },
          sleep: async () => {
            if (seen.length >= 2) throw stop;
          }
        }),
      (err) => err === stop
    );
    assert.deepEqual(seen, [1, 2]);
    const loopDir = join(rootDir, "runs", "loop-two-cycle");
    const report = readFileSync(join(loopDir, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /Run `loop-two-cycle`/);
    assert.match(report, /Cycles: 2/);
    assert.match(report, /image-alt/);
    assert.match(report, /D \(65\) -> A \(100\)/);
    assert.match(report, /cycle 2: re-checked, nothing new/);
    assert.equal(report.includes("·"), false);
    const html = readFileSync(join(loopDir, "MORNING_REPORT.html"), "utf8");
    assert.equal(html.includes("·"), false);
    assert.match(html, /image-alt/);
    const night = JSON.parse(readFileSync(join(loopDir, "night.json"), "utf8"));
    assert.equal(night.cyclesCompleted, 2);
    assert.equal(night.sites["example-site"].firstGrade.grade, "D");
    assert.equal(night.sites["example-site"].latestGrade.grade, "A");
    assert.equal(night.kept.length, 1);
    assert.equal(night.kept[0].cycleNumber, 1);
    assert.ok(Number.isFinite(Date.parse(night.kept[0].time)));
    assert.equal(night.cycles.length, 2);
    assert.equal(night.cycles[1].quiet, true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("resuming a run with the same run id keeps earlier cycles in the report", async () => {
  const rootDir = projectTempDir("nightlight-loop-resume-report-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeFixSite(rootDir, remoteDir);
    const auditor = fixingAuditor();
    const fixedNow = () => new Date("2026-12-21T01:00:00.000Z");
    const stop = new Error("stop loop");
    const runCycle = (options) =>
      runNightlight({
        ...options,
        dryRun: false,
        modelSpec: "echo",
        maxModelCalls: 0,
        maxTirionCalls: 20,
        heartbeatMs: 0,
        env: {},
        now: fixedNow,
        auditor,
        tirionRunner: tirionFixer()
      });
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: { ...baseConfig(rootDir, "loop-resume-report"), dryRun: false },
          runCycle,
          sleep: async () => {
            throw stop;
          }
        }),
      (err) => err === stop
    );
    const loopDir = join(rootDir, "runs", "loop-resume-report");
    const firstReport = readFileSync(join(loopDir, "MORNING_REPORT.md"), "utf8");
    assert.match(firstReport, /image-alt/);

    let resumedCycle = null;
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: { ...baseConfig(rootDir, "loop-resume-report"), dryRun: false },
          runCycle: (options) => {
            resumedCycle = options.cycleNumber;
            return runCycle(options);
          },
          sleep: async () => {
            throw stop;
          }
        }),
      (err) => err === stop
    );
    assert.equal(resumedCycle, 2);
    const night = JSON.parse(readFileSync(join(loopDir, "night.json"), "utf8"));
    assert.equal(night.cyclesCompleted, 2);
    assert.equal(night.kept.length, 1);
    assert.equal(night.kept[0].cycleNumber, 1);
    const report = readFileSync(join(loopDir, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /Run `loop-resume-report`/);
    assert.match(report, /Cycles: 2/);
    assert.match(report, /image-alt/);
    assert.match(report, /D \(65\) -> A \(100\)/);
    assert.match(report, /cycle 2: re-checked, nothing new/);
    const entries = readLog(join(loopDir, "run.log"));
    assert.ok(entries.some((entry) => entry.description === "night shift resumed after restart"));
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("three cycles with an unfixable finding call Tirion twice and report it once under Needs human", async () => {
  const rootDir = projectTempDir("nightlight-loop-retry-limit-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeFixSite(rootDir, remoteDir);
    let calls = 0;
    const auditor = {
      async scanSite(site) {
        return {
          pages: [{ url: "https://example.com/", score: 65, findings: [pageFinding(site)] }]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 65, findings: [] };
      },
      async close() {}
    };
    const tirionRunner = async () => {
      calls += 1;
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const seen = [];
    const stop = new Error("stop after cycle 3");
    const fixedNow = () => new Date("2026-12-21T01:00:00.000Z");
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: { ...baseConfig(rootDir, "retry-limit"), dryRun: false },
          runCycle: (options) => {
            seen.push(options.cycleNumber);
            return runNightlight({
              ...options,
              dryRun: false,
              modelSpec: "echo",
              maxModelCalls: 0,
              maxTirionCalls: 20,
              heartbeatMs: 0,
              env: {},
              now: fixedNow,
              auditor,
              tirionRunner
            });
          },
          sleep: async () => {
            if (seen.length >= 3) throw stop;
          }
        }),
      (err) => err === stop
    );
    assert.deepEqual(seen, [1, 2, 3]);
    assert.equal(calls, 2);
    const loopDir = join(rootDir, "runs", "retry-limit");
    const night = JSON.parse(readFileSync(join(loopDir, "night.json"), "utf8"));
    assert.equal(night.needsHuman.length, 1);
    assert.equal(night.needsHuman[0].attempts, 2);
    assert.match(night.needsHuman[0].triageReason, /gave up after 2 attempts: Tirion exited 0 but made no changes/);
    assert.equal(night.blocked.length, 1);
    assert.equal(night.blocked[0].attempts, 2);
    assert.equal(night.cycles.length, 3);
    assert.equal(night.cycles[2].quiet, true);
    const report = readFileSync(join(loopDir, "MORNING_REPORT.md"), "utf8");
    assert.equal((report.match(/gave up after 2 attempts/g) ?? []).length, 1);
    assert.match(report, /2 attempts/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("a dead page across three cycles is one failed audit with three attempts", async () => {
  const rootDir = projectTempDir("nightlight-loop-dead-page-");
  try {
    writeSites(rootDir);
    const auditor = {
      async scanSite(site) {
        return { pages: [{ url: site.url, failed: true, error: "dead site" }] };
      },
      async recheckPage() {
        return { url: "https://portfolio.example/", score: 100, findings: [] };
      },
      async close() {}
    };
    const seen = [];
    const stop = new Error("stop after cycle 3");
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: baseConfig(rootDir, "dead-page"),
          runCycle: (options) => {
            seen.push(options.cycleNumber);
            return runNightlight({
              ...options,
              dryRun: true,
              modelSpec: "echo",
              maxModelCalls: 0,
              heartbeatMs: 0,
              now: () => new Date("2026-12-21T01:00:00.000Z"),
              auditor
            });
          },
          sleep: async () => {
            if (seen.length >= 3) throw stop;
          }
        }),
      (err) => err === stop
    );
    assert.deepEqual(seen, [1, 2, 3]);
    const loopDir = join(rootDir, "runs", "dead-page");
    const night = JSON.parse(readFileSync(join(loopDir, "night.json"), "utf8"));
    assert.equal(night.failedAudits.length, 1);
    assert.equal(night.failedAudits[0].url, "https://portfolio.example/");
    assert.equal(night.failedAudits[0].attempts, 3);
    assert.equal(night.cycles[1].quiet, true);
    const report = readFileSync(join(loopDir, "MORNING_REPORT.md"), "utf8");
    assert.equal((report.match(/https:\/\/portfolio\.example\//g) ?? []).length >= 1, true);
    assert.match(report, /3 attempts/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
