import assert from "node:assert/strict";
import { spawn } from "node:child_process";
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
    assert.match(report, /Run `loop-restart-cycle-2`/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
