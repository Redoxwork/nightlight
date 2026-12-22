import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createCrewWorkflow, CREW_STEP_ORDER, crewNodeDescriptions } from "../src/crew.js";
import { replayCrewRun } from "../src/crew-state.js";
import { RunLog } from "../src/run-log.js";
import { createRunTraceSink, openDurableStore } from "../src/omega.js";
import { runNightlight } from "../src/runner.js";

process.env.OMEGA_STORE_ENCRYPTION = "off";

const testTempRoot = join(import.meta.dirname, "..", ".nightlight", "test-tmp");

function projectTempDir(prefix) {
  mkdirSync(testTempRoot, { recursive: true });
  return mkdtempSync(join(testTempRoot, prefix));
}

const runnerUrl = pathToFileURL(join(process.cwd(), "src", "runner.js")).href;

function readEntries(filePath) {
  return readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
}

test("crew workflow defines one named step per agent with deterministic and model steps", () => {
  const crew = createCrewWorkflow({ modelSpec: "echo" });
  const nodes = crew.workflow.nodes.filter((node) => CREW_STEP_ORDER.includes(node.id));
  assert.deepEqual(CREW_STEP_ORDER, ["scout", "triage", "fixer", "gatekeeper", "sonar", "report"]);
  assert.deepEqual(
    nodes.map((node) => node.id),
    ["scout", "triage", "fixer", "gatekeeper", "sonar", "report"]
  );
  assert.deepEqual(
    nodes.map((node) => node.kind),
    ["tool", "agent", "tool", "tool", "tool", "agent"]
  );
  assert.ok(nodes.every((node) => typeof node.description === "string" && node.description.length > 30));
  assert.deepEqual(crew.agents.map((agent) => agent.spec?.id ?? agent.id), ["triage", "report"]);
  assert.equal(crew.tools.length, 4);
  const descriptions = crewNodeDescriptions(crew);
  assert.match(descriptions.scout, /^Scout:/);
  assert.match(descriptions.sonar, /^Gatekeeper's second check: start a SonarQube Cloud scan of the fix branch/);
  assert.match(descriptions.report, /^Report:/);
  const handlerCrew = createCrewWorkflow({ handlers: { scout: async (input) => ({ seen: input }) } });
  assert.equal(handlerCrew.tools[0].name, "nightlight_scout");
});

test("trace sink writes start, finish, failure, retry and resume log lines", () => {
  const rootDir = projectTempDir("nightlight-trace-");
  try {
    const filePath = join(rootDir, "run.log");
    const fixed = new Date("2026-12-21T01:00:00.000Z");
    const runLog = new RunLog({ filePath, now: () => fixed });
    const units = new Map([
      ["run-1", { step: "fixer", description: "fix 1 of 2 example" }]
    ]);
    const summaries = new Map([["run-1", "fix 1 of 2 applied"]]);
    const sink = createRunTraceSink({ runLog, units, summaries });
    const event = (kind, data = {}) => ({ id: "e", traceId: "t", runId: "run-1", kind, timestamp: "", data });
    sink.record(event("run.queued"));
    sink.record(event("run.dispatching"));
    sink.record(event("run.checkpointed", { reason: "Scheduled another run attempt." }));
    sink.record(event("run.resumed"));
    sink.record(event("run.checkpointed", { reason: "Recovered stale running job for redispatch." }));
    sink.record(event("run.failed", { error: "boom" }));
    sink.record(event("run.finished"));
    sink.record({ ...event("run.dispatching"), runId: "unknown" });
    const entries = readEntries(filePath);
    assert.deepEqual(
      entries.map((entry) => entry.agent),
      ["fixer", "fixer", "fixer", "fixer", "fixer", "fixer"]
    );
    assert.match(entries[0].description, /^start fix 1 of 2 example$/);
    assert.match(entries[1].description, /^retry fix 1 of 2 example$/);
    assert.match(entries[2].description, /^resumed fix 1 of 2 example$/);
    assert.match(entries[3].description, /^resume fix 1 of 2 example after crash$/);
    assert.match(entries[4].description, /^failed fix 1 of 2 example: boom$/);
    assert.equal(entries[5].description, "finish fix 1 of 2 applied");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("a killed process resumes the in-flight fix from its own durable run record", async () => {
  const rootDir = projectTempDir("nightlight-crash-");
  try {
    const remoteDir = join(rootDir, "remote.git");
    const workDir = join(rootDir, "work");
    spawnSync("git", ["init", "-b", "main", workDir], { encoding: "utf8" });
    const htmlPath = join(workDir, "index.html");
    writeFileSync(htmlPath, '<img class="one" src="one.png">\n<img class="two" src="two.png">\n', "utf8");
    spawnSync("git", ["add", "-A"], { cwd: workDir });
    spawnSync("git", ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"], { cwd: workDir });
    assert.equal(spawnSync("git", ["clone", "--bare", workDir, remoteDir], { cwd: rootDir }).status, 0);
    writeFileSync(
      join(rootDir, "sites.json"),
      JSON.stringify({ sites: [{ name: "Example Site", url: "https://example.com", repo: remoteDir }] }),
      "utf8"
    );
    const markerPath = join(rootDir, "entered-second-fix");
    const targetHtml = join(rootDir, ".nightlight", "targets", "example-site", "index.html");
    const childScript = `
      import { readFileSync, writeFileSync } from "node:fs";
      const { runNightlight } = await import(${JSON.stringify(runnerUrl)});
      const rootDir = ${JSON.stringify(rootDir)};
      const markerPath = ${JSON.stringify(markerPath)};
      const targetHtml = ${JSON.stringify(targetHtml)};
      const finding = (selector) => ({
        site: "Example Site", siteSlug: "example-site", pageUrl: "https://example.com/", source: "axe", rule: "image-alt",
        impact: "serious", description: "d", help: "h", helpUrl: "u", selector, html: "<img>", failureSummary: "f"
      });
      const auditor = {
        async scanSite() { return { pages: [{ url: "https://example.com/", score: 75, findings: [finding("img.one"), finding("img.two")] }] }; },
        async recheckPage() {
          const html = readFileSync(targetHtml, "utf8");
          const names = ["one", "two"].filter((name) => !html.includes('class="' + name + '" alt='));
          const findings = names.map((name) => finding("img." + name));
          return { url: "https://example.com/", score: 100 - findings.length * 10, findings };
        },
        async close() {}
      };
      let fixed = 0;
      const tirionRunner = async ({ targetDir, prompt }) => {
        if (fixed === 0) {
          fixed += 1;
          const name = prompt.includes("img.one") ? "one" : "two";
          const other = name === "one" ? "two" : "one";
          writeFileSync(targetHtml, '<img class="' + name + '" alt="Fixed">\\n<img class="' + other + '" src="' + other + '.png">\\n', "utf8");
          return { ok: true, exitCode: 0, stdout: "", stderr: "" };
        }
        writeFileSync(markerPath, "ready");
        setInterval(() => {}, 1000);
        return new Promise(() => {});
      };
      await runNightlight({ rootDir, sitesPath: rootDir + "/sites.json", modelSpec: "echo", maxModelCalls: 0, heartbeatMs: 0, auditor, tirionRunner });
    `;
    const child = spawn(process.execPath, ["--input-type=module", "-e", childScript], {
      cwd: process.cwd(),
      env: { ...process.env, OMEGA_STORE_ENCRYPTION: "off" },
      stdio: "ignore"
    });
    const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })));
    const started = Date.now();
    while (!existsSync(markerPath)) {
      if (Date.now() - started > 15_000) throw new Error("child never reached the second fix");
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    child.kill("SIGKILL");
    const killed = await exited;
    assert.equal(killed.signal, "SIGKILL");

    const calls = [];
    const auditor = {
      async scanSite() {
        return {
          pages: [
            {
              url: "https://example.com/",
              score: 75,
              findings: ["img.one", "img.two"].map((selector) => ({
                site: "Example Site",
                siteSlug: "example-site",
                pageUrl: "https://example.com/",
                source: "axe",
                rule: "image-alt",
                impact: "serious",
                selector,
                html: "<img>"
              }))
            }
          ]
        };
      },
      async recheckPage() {
        const html = readFileSync(targetHtml, "utf8");
        const findings = ["one", "two"]
          .filter((name) => !html.includes(`class="${name}" alt=`))
          .map((name) => ({
            site: "Example Site",
            siteSlug: "example-site",
            pageUrl: "https://example.com/",
            source: "axe",
            rule: "image-alt",
            impact: "serious",
            selector: `img.${name}`,
            html: "<img>"
          }));
        return { url: "https://example.com/", score: 100 - findings.length * 10, findings };
      },
      async close() {}
    };
    const tirionRunner = async ({ targetDir, prompt }) => {
      calls.push(prompt);
      assert.match(prompt, /Element selector: img\.(one|two)/);
      writeFileSync(join(targetDir, "index.html"), '<img class="one" alt="One">\n<img class="two" alt="Two">\n', "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor,
      tirionRunner
    });
    assert.equal(result.status, "complete");
    assert.equal(calls.length, 1);
    const store = openDurableStore(rootDir);
    const records = (await store.list()).filter((record) => record.metadata?.nightlight?.runId === result.runId);
    const replay = replayCrewRun({ records, runId: result.runId, now: () => new Date() });
    assert.equal(replay.state.sites["example-site"].findings.filter((finding) => finding.status === "fixed").length, 2);
    const log = readFileSync(join(rootDir, "runs", result.runId, "run.log"), "utf8");
    assert.match(log, /resumed from step \d+/);
    assert.match(log, /resume fixer Example Site fix 2 of 2/);
    assert.match(log, /start fixer Example Site fix 2 of 2/);
    const fixerTwoStarts = log.match(/"description":"start fixer Example Site fix 2 of 2/g) ?? [];
    assert.equal(fixerTwoStarts.length, 2);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
