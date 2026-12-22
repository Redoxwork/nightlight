import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { replayCrewRun } from "../src/crew-state.js";
import { openDurableStore } from "../src/omega.js";
import { runNightlight } from "../src/runner.js";
import {
  branchHeadCommit,
  fetchSonarQualityGate,
  listSonarRuns,
  loadSonarGateLedger,
  readSonarProjectKey,
  runSonarGate,
  selectSonarRun,
  sonarAnalysesUrl,
  sonarConditionsText,
  sonarDashboardUrl,
  sonarGateDashboardUrl,
  sonarQualityGateUrl,
  sonarSkipReason
} from "../src/sonar-gate.js";

process.env.OMEGA_STORE_ENCRYPTION = "off";

const fixedNow = () => new Date("2026-12-21T01:00:00.000Z");

const testTempRoot = join(import.meta.dirname, "..", ".nightlight", "test-tmp");

function tempDir(prefix) {
  mkdirSync(testTempRoot, { recursive: true });
  return mkdtempSync(join(testTempRoot, prefix));
}

function git(cwd, args) {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout;
}

function initBranchRepo(rootDir, branch) {
  const repoDir = join(rootDir, "repo");
  mkdirSync(repoDir, { recursive: true });
  git(repoDir, ["init", "-b", "main"]);
  writeFileSync(join(repoDir, "index.html"), "<p>one</p>\n", "utf8");
  git(repoDir, ["add", "-A"]);
  git(repoDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "init"]);
  git(repoDir, ["checkout", "-b", branch]);
  return repoDir;
}

function writeFakeGh(rootDir, body = "") {
  const ghPath = join(rootDir, "gh");
  writeFileSync(
    ghPath,
    `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "gh version test"
  exit 0
fi
echo "$*" >> "$GH_CALLS"
${body}
exit 1
`,
    { mode: 0o755 }
  );
  return ghPath;
}

function completedRunsBody(url = "https://github.com/example/site/actions/runs/42") {
  return `if [ "$1" = "run" ] && [ "$2" = "list" ]; then
  echo '[{"databaseId":42,"status":"completed","conclusion":"success","createdAt":"2026-12-21T01:00:05.000Z","url":"${url}"}]'
  exit 0
fi`;
}

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    async json() {
      return body;
    }
  };
}

function readCallsText(callsPath) {
  if (!existsSync(callsPath)) return "";
  return readFileSync(callsPath, "utf8");
}

function readCalls(callsPath) {
  return readCallsText(callsPath)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);
}

test("SonarQube config helpers parse the project key and build URLs", () => {
  const rootDir = tempDir("nightlight-sonar-config-");
  try {
    writeFileSync(
      join(rootDir, "sonar-project.properties"),
      "# comment\n\nsonar.organization=org\nsonar.projectKey=Redoxwork_nightlight\n",
      "utf8"
    );
    assert.equal(readSonarProjectKey(rootDir, {}), "Redoxwork_nightlight");
    assert.equal(readSonarProjectKey(rootDir, { SONAR_PROJECT_KEY: "Override_Key" }), "Override_Key");
    assert.equal(readSonarProjectKey(join(rootDir, "missing"), {}), null);
    assert.equal(readSonarProjectKey(null, {}), null);
    const noKeyDir = join(rootDir, "no-key");
    mkdirSync(noKeyDir, { recursive: true });
    writeFileSync(join(noKeyDir, "sonar-project.properties"), "noequals\n=value\nsonar.projectKey=\n", "utf8");
    assert.equal(readSonarProjectKey(noKeyDir, {}), null);
    const unreadableDir = join(rootDir, "props-is-dir");
    mkdirSync(join(unreadableDir, "sonar-project.properties"), { recursive: true });
    assert.equal(readSonarProjectKey(unreadableDir, {}), null);
    assert.equal(
      sonarDashboardUrl("Redoxwork_nightlight", "nightlight/demo"),
      "https://sonarcloud.io/summary/new_code?id=Redoxwork_nightlight&branch=nightlight%2Fdemo"
    );
    assert.equal(
      sonarQualityGateUrl("Redoxwork_nightlight", "nightlight/demo"),
      "https://sonarcloud.io/api/qualitygates/project_status?projectKey=Redoxwork_nightlight&branch=nightlight%2Fdemo"
    );
    assert.equal(
      sonarQualityGateUrl("Redoxwork nightlight", "nightlight/a b"),
      "https://sonarcloud.io/api/qualitygates/project_status?projectKey=Redoxwork%20nightlight&branch=nightlight%2Fa%20b"
    );
    assert.equal(
      sonarQualityGateUrl("Redoxwork nightlight", null),
      "https://sonarcloud.io/api/qualitygates/project_status?projectKey=Redoxwork%20nightlight"
    );
    assert.equal(
      sonarGateDashboardUrl("Redoxwork nightlight"),
      "https://sonarcloud.io/summary/overall?id=Redoxwork%20nightlight"
    );
    assert.equal(
      sonarAnalysesUrl("Redoxwork & nightlight"),
      "https://sonarcloud.io/api/project_analyses/search?project=Redoxwork%20%26%20nightlight&ps=1"
    );
    assert.equal(sonarConditionsText([]), "quality gate failed");
    assert.equal(
      sonarConditionsText([{ metricKey: "bugs", actualValue: "2", errorThreshold: "0" }]),
      "bugs (actual 2, threshold 0)"
    );
    assert.equal(sonarConditionsText([{}]), "condition (actual ?, threshold ?)");
    assert.equal(sonarConditionsText(null), "quality gate failed");
    assert.equal(selectSonarRun(), null);
    assert.equal(sonarDashboardUrl(null, null), "https://sonarcloud.io/summary/new_code?id=&branch=");
    assert.equal(branchHeadCommit(join(rootDir, "missing-repo"), "branch"), null);
    assert.equal(
      sonarSkipReason({ site: { pushed: true, prUrl: "https://example.com/pr/1" }, env: { GH_TOKEN: "token" } }),
      null
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("gate project mode waits for a matching analysis SHA and reads the gate without a branch", async () => {
  const rootDir = tempDir("nightlight-sonar-gate-project-");
  try {
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const commit = branchHeadCommit(repoDir, branch);
    assert.ok(commit);
    const callsPath = join(rootDir, "gh-calls.txt");
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
${completedRunsBody()}
if [ "$1" = "pr" ] && [ "$2" = "ready" ]; then
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  exit 0
fi`
    );
    const fetchCalls = [];
    const fakeFetch = async (url, options) => {
      fetchCalls.push({ url, options });
      if (url.startsWith("https://sonarcloud.io/api/project_analyses/search?")) {
        return jsonResponse(200, { analyses: [{ key: "analysis-1", projectVersion: commit }] });
      }
      if (url.startsWith("https://sonarcloud.io/api/qualitygates/project_status?")) {
        return jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } });
      }
      return jsonResponse(404, {});
    };
    const result = await runSonarGate({
      site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch },
      rootDir,
      dir: repoDir,
      branch,
      env: {
        GH_TOKEN: "gh-token",
        GH_BIN: ghPath,
        GH_CALLS: callsPath,
        SONAR_TOKEN: "sonar-token",
        SONAR_GATE_PROJECT_KEY: "Redoxwork_nightlight_gate"
      },
      now: fixedNow,
      pollIntervalMs: 0,
      timeoutMinutes: 1,
      fetchImpl: fakeFetch
    });
    assert.equal(result.status, "passed");
    assert.equal(result.dashboardUrl, "https://sonarcloud.io/summary/overall?id=Redoxwork_nightlight_gate");
    assert.equal(fetchCalls.length, 2);
    assert.equal(
      fetchCalls[0].url,
      "https://sonarcloud.io/api/project_analyses/search?project=Redoxwork_nightlight_gate&ps=1"
    );
    assert.equal(
      fetchCalls[1].url,
      "https://sonarcloud.io/api/qualitygates/project_status?projectKey=Redoxwork_nightlight_gate"
    );
    assert.equal(fetchCalls[0].options.headers.Authorization, "Bearer sonar-token");
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "passed");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("gate project mode keeps polling on a mismatched analysis SHA and times out to unknown", async () => {
  const rootDir = tempDir("nightlight-sonar-gate-sha-");
  try {
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const callsPath = join(rootDir, "gh-calls.txt");
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
${completedRunsBody()}
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  exit 0
fi`
    );
    let clock = Date.parse("2026-12-21T01:00:00.000Z");
    let analysisCalls = 0;
    let gateCalls = 0;
    const result = await runSonarGate({
      site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch },
      rootDir,
      dir: repoDir,
      branch,
      env: {
        GH_TOKEN: "gh-token",
        GH_BIN: ghPath,
        GH_CALLS: callsPath,
        SONAR_GATE_PROJECT_KEY: "Redoxwork_nightlight_gate"
      },
      now: () => new Date(clock),
      sleep: async () => {
        clock += 30_000;
      },
      pollIntervalMs: 10_000,
      timeoutMinutes: 1,
      fetchImpl: async (url) => {
        if (url.includes("/api/project_analyses/search")) {
          analysisCalls += 1;
          return jsonResponse(200, { analyses: [{ projectVersion: "0000000000000000000000000000000000000000" }] });
        }
        gateCalls += 1;
        return jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } });
      }
    });
    assert.equal(result.status, "unknown");
    assert.match(result.reason, /timed out waiting for SonarQube analysis/);
    assert.ok(analysisCalls >= 2);
    assert.equal(gateCalls, 0);
    assert.equal(result.dashboardUrl, "https://sonarcloud.io/summary/overall?id=Redoxwork_nightlight_gate");
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "unknown");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("a NONE projectStatus is unknown with no quality gate computed", async () => {
  const rootDir = tempDir("nightlight-sonar-none-");
  try {
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const callsPath = join(rootDir, "gh-calls.txt");
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
${completedRunsBody()}
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  exit 0
fi`
    );
    const result = await runSonarGate({
      site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch },
      rootDir,
      dir: repoDir,
      branch,
      env: { GH_TOKEN: "gh-token", GH_BIN: ghPath, GH_CALLS: callsPath, SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      now: fixedNow,
      pollIntervalMs: 0,
      timeoutMinutes: 1,
      fetchImpl: async () => jsonResponse(200, { projectStatus: { status: "NONE" } })
    });
    assert.equal(result.status, "unknown");
    assert.equal(result.reason, "no quality gate computed");
    assert.equal(
      result.dashboardUrl,
      "https://sonarcloud.io/summary/new_code?id=Redoxwork_nightlight&branch=nightlight%2Fdemo-2026-12-21"
    );
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "unknown");

    const direct = await fetchSonarQualityGate({
      projectKey: "key",
      branch: "nightlight/demo",
      fetchImpl: async () => jsonResponse(200, { projectStatus: { status: "NONE" } })
    });
    assert.equal(direct.ok, true);
    assert.equal(direct.status, "unknown");
    assert.equal(direct.reason, "no quality gate computed");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("selectSonarRun picks the newest run after the recorded start within 60s skew", () => {
  const startedAt = "2026-12-21T01:00:00.000Z";
  const runs = [
    { databaseId: 1, createdAt: "2026-12-21T00:58:00.000Z", status: "completed" },
    { databaseId: 2, createdAt: "2026-12-21T00:59:30.000Z", status: "completed" },
    { databaseId: 3, createdAt: "2026-12-21T01:00:30.000Z", status: "in_progress" },
    { databaseId: 4, createdAt: "not-a-date", status: "completed" },
    { createdAt: "2026-12-21T01:00:40.000Z", status: "completed" }
  ];
  assert.equal(selectSonarRun(runs, startedAt).databaseId, 3);
  assert.equal(selectSonarRun(runs, "bad"), null);
  assert.equal(selectSonarRun([], startedAt), null);
});

test("listSonarRuns handles gh failures and unreadable output", () => {
  const ghFail = () => ({ ok: false, reason: "boom", stdout: "" });
  assert.equal(listSonarRuns({ branch: "b", env: {}, gh: ghFail }).ok, false);
  assert.match(listSonarRuns({ branch: "b", env: {}, gh: ghFail }).reason, /boom/);
  const ghBadJson = () => ({ ok: true, stdout: "not json" });
  assert.match(listSonarRuns({ branch: "b", env: {}, gh: ghBadJson }).reason, /could not parse/);
  const ghObject = () => ({ ok: true, stdout: "{}" });
  assert.match(listSonarRuns({ branch: "b", env: {}, gh: ghObject }).reason, /unexpected/);
  const ghOk = () => ({ ok: true, stdout: "[]" });
  assert.deepEqual(listSonarRuns({ branch: "b", env: {}, gh: ghOk }), { ok: true, reason: null, runs: [] });
  const ghThrows = () => {
    throw new Error("kaboom");
  };
  assert.match(listSonarRuns({ branch: "b", env: {}, gh: ghThrows }).reason, /kaboom/);
});

test("sonar skip reasons cover dry-run, audit-only, no push, no PR and missing token", () => {
  const readySite = { mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7" };
  const env = { GH_TOKEN: "token" };
  assert.equal(sonarSkipReason({ dryRun: true, site: readySite, env }), "dry-run mode");
  assert.equal(sonarSkipReason({ site: { ...readySite, mode: "audit-only" }, env }), "audit-only mode");
  assert.equal(sonarSkipReason({ site: { ...readySite, pushed: false }, env }), "no branch pushed");
  assert.equal(sonarSkipReason({ site: { ...readySite, prUrl: null }, env }), "no pull request");
  assert.equal(sonarSkipReason({ site: readySite, env: {} }), "GH_TOKEN is not set");
  assert.equal(sonarSkipReason({ site: readySite, env }), null);
});

test("sonar gate logs a skip once when GH_TOKEN is missing", async () => {
  const logs = [];
  let ghCalled = false;
  const result = await runSonarGate({
    site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://example.com/pr/1" },
    env: {},
    gh: () => {
      ghCalled = true;
      return { ok: true };
    },
    log: (line) => logs.push(line)
  });
  assert.deepEqual(result, {
    status: "skipped",
    runUrl: null,
    dashboardUrl: null,
    conditions: [],
    reason: "GH_TOKEN is not set"
  });
  assert.equal(ghCalled, false);
  assert.equal(logs.length, 1);
  assert.match(logs[0], /skipped.*GH_TOKEN is not set/);
  const silent = await runSonarGate({
    site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://example.com/pr/1" },
    env: {}
  });
  assert.equal(silent.status, "skipped");
});

test("passed gate marks the PR ready, comments, and a recorded pass for the same commit does not dispatch again", async () => {
  const rootDir = tempDir("nightlight-sonar-pass-");
  try {
    writeFileSync(join(rootDir, "sonar-project.properties"), "sonar.projectKey=Redoxwork_nightlight\n", "utf8");
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const callsPath = join(rootDir, "gh-calls.txt");
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
${completedRunsBody()}
if [ "$1" = "pr" ] && [ "$2" = "ready" ]; then
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  exit 0
fi`
    );
    const fetchCalls = [];
    const fakeFetch = async (url, options) => {
      fetchCalls.push({ url, options });
      return jsonResponse(200, {
        projectStatus: {
          status: "OK",
          conditions: [{ metricKey: "bugs", actualValue: "0", errorThreshold: "0", status: "OK" }]
        }
      });
    };
    const site = {
      slug: "demo",
      name: "Demo",
      mode: "fix",
      pushed: true,
      prUrl: "https://github.com/example/site/pull/7",
      branch
    };
    const env = { GH_TOKEN: "gh-token", GH_BIN: ghPath, GH_CALLS: callsPath, SONAR_TOKEN: "sonar-token" };
    const options = {
      site,
      rootDir,
      dir: repoDir,
      branch,
      env,
      now: fixedNow,
      pollIntervalMs: 0,
      timeoutMinutes: 1,
      fetchImpl: fakeFetch
    };
    const result = await runSonarGate(options);
    assert.equal(result.status, "passed");
    assert.equal(result.runUrl, "https://github.com/example/site/actions/runs/42");
    assert.equal(
      result.dashboardUrl,
      "https://sonarcloud.io/summary/new_code?id=Redoxwork_nightlight&branch=nightlight%2Fdemo-2026-12-21"
    );
    assert.deepEqual(result.conditions, []);
    assert.equal(result.reason, null);
    assert.equal(fetchCalls.length, 1);
    assert.equal(
      fetchCalls[0].url,
      "https://sonarcloud.io/api/qualitygates/project_status?projectKey=Redoxwork_nightlight&branch=nightlight%2Fdemo-2026-12-21"
    );
    assert.equal(fetchCalls[0].options.headers.Authorization, "Bearer sonar-token");
    const calls = readCalls(callsPath);
    assert.ok(calls.includes(`workflow run sonar.yml --ref ${branch}`));
    assert.ok(calls.includes(`pr ready ${branch}`));
    assert.ok(
      calls.includes(
        `pr comment ${branch} --body SonarQube quality gate passed on this branch: ${result.dashboardUrl}. Ready to review and merge.`
      )
    );
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "passed");

    const again = await runSonarGate(options);
    assert.equal(again.status, "passed");
    assert.equal(readCalls(callsPath).filter((line) => line.startsWith("workflow run")).length, 1);
    assert.equal(readCalls(callsPath).filter((line) => line.startsWith("pr ready")).length, 1);
    assert.equal(fetchCalls.length, 1);

    writeFileSync(join(repoDir, "index.html"), "<p>two</p>\n", "utf8");
    git(repoDir, ["add", "-A"]);
    git(repoDir, ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-m", "second"]);
    await runSonarGate(options);
    assert.equal(readCalls(callsPath).filter((line) => line.startsWith("workflow run")).length, 2);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("failed gate keeps the draft, comments failing conditions and stores the result", async () => {
  const rootDir = tempDir("nightlight-sonar-fail-");
  try {
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const callsPath = join(rootDir, "gh-calls.txt");
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
${completedRunsBody()}
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "ready" ]; then
  exit 0
fi`
    );
    const fakeFetch = async () =>
      jsonResponse(200, {
        projectStatus: {
          status: "ERROR",
          conditions: [
            { metricKey: "bugs", actualValue: "2", errorThreshold: "0", status: "ERROR" },
            { metricKey: "coverage", actualValue: "80", errorThreshold: "80", status: "OK" }
          ]
        }
      });
    const result = await runSonarGate({
      site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch },
      rootDir,
      dir: repoDir,
      branch,
      env: { GH_TOKEN: "gh-token", GH_BIN: ghPath, GH_CALLS: callsPath, SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      now: fixedNow,
      pollIntervalMs: 0,
      timeoutMinutes: 1,
      fetchImpl: fakeFetch
    });
    assert.equal(result.status, "failed");
    assert.deepEqual(result.conditions, [{ metricKey: "bugs", actualValue: "2", errorThreshold: "0" }]);
    assert.equal(result.reason, "SonarQube quality gate failed: bugs (actual 2, threshold 0)");
    assert.equal(result.dashboardUrl, "https://sonarcloud.io/summary/new_code?id=Redoxwork_nightlight&branch=nightlight%2Fdemo-2026-12-21");
    const calls = readCalls(callsPath);
    const callsText = readCallsText(callsPath);
    assert.equal(calls.some((line) => line.startsWith("pr ready")), false);
    assert.ok(calls.some((line) => line.startsWith("pr comment")));
    assert.match(callsText, /SonarQube quality gate failed on this branch: https:\/\/sonarcloud\.io\/summary\/new_code\?id=Redoxwork_nightlight&branch=nightlight%2Fdemo-2026-12-21/);
    assert.match(callsText, /bugs: actual 2, threshold 0/);
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "failed");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("timeout and missing gh become unknown and never throw", async () => {
  const rootDir = tempDir("nightlight-sonar-unknown-");
  try {
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const callsPath = join(rootDir, "gh-calls.txt");
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "list" ]; then
  echo '[{"databaseId":42,"status":"in_progress","conclusion":null,"createdAt":"2026-12-21T01:00:05.000Z","url":"https://github.com/example/site/actions/runs/42"}]'
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  exit 0
fi`
    );
    let fetchCalled = false;
    const result = await runSonarGate({
      site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch },
      rootDir,
      dir: repoDir,
      branch,
      env: { GH_TOKEN: "gh-token", GH_BIN: ghPath, GH_CALLS: callsPath, SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      now: fixedNow,
      pollIntervalMs: 0,
      timeoutMinutes: 0,
      fetchImpl: async () => {
        fetchCalled = true;
        return jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } });
      }
    });
    assert.equal(result.status, "unknown");
    assert.match(result.reason, /timed out/);
    assert.equal(fetchCalled, false);
    const calls = readCalls(callsPath);
    assert.equal(calls.some((line) => line.startsWith("pr ready")), false);
    assert.ok(calls.some((line) => line.startsWith("pr comment") && line.includes("stays a draft")));
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "unknown");

    const missingGh = await runSonarGate({
      site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch },
      rootDir,
      dir: repoDir,
      branch,
      env: { GH_TOKEN: "gh-token", GH_BIN: join(rootDir, "missing-gh"), SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      now: fixedNow,
      pollIntervalMs: 0,
      timeoutMinutes: 0
    });
    assert.equal(missingGh.status, "unknown");
    assert.match(missingGh.reason, /could not start SonarQube scan/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("runSonarGate uses env poll and timeout settings and the default sleep", async () => {
  const rootDir = tempDir("nightlight-sonar-default-sleep-");
  try {
    let listCalls = 0;
    const gh = (args) => {
      if (args[0] === "workflow") return { ok: true };
      if (args[0] === "run" && args[1] === "list") {
        listCalls += 1;
        return {
          ok: true,
          stdout: JSON.stringify([
            {
              databaseId: 7,
              status: listCalls >= 2 ? "completed" : "in_progress",
              createdAt: "2026-12-21T01:00:05.000Z",
              url: "https://github.com/example/site/actions/runs/7"
            }
          ])
        };
      }
      if (args[0] === "pr") return { ok: true };
      return { ok: false };
    };
    const result = await runSonarGate({
      site: { slug: "sleepy", name: "Sleepy", mode: "fix", pushed: true, prUrl: "https://example.com/pr/1", branch: "nightlight/sleepy" },
      rootDir,
      branch: "nightlight/sleepy",
      env: { GH_TOKEN: "token", SONAR_PROJECT_KEY: "key", SONAR_GATE_POLL_MS: "1", SONAR_GATE_TIMEOUT_MINUTES: "1" },
      now: fixedNow,
      fetch: async () => jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } }),
      gh
    });
    assert.equal(result.status, "passed");
    assert.equal(listCalls, 2);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("runSonarGate resumes a recorded in-progress scan without dispatching again", async () => {
  const rootDir = tempDir("nightlight-sonar-resume-started-");
  try {
    mkdirSync(join(rootDir, ".nightlight"), { recursive: true });
    writeFileSync(
      join(rootDir, ".nightlight", "sonar-gates.json"),
      JSON.stringify({
        sites: {
          resumed: {
            branch: "nightlight/resumed",
            commit: null,
            startedAt: "2026-12-21T01:00:00.000Z",
            status: "started",
            runUrl: null,
            dashboardUrl: null,
            conditions: [],
            reason: null
          }
        }
      }),
      "utf8"
    );
    let dispatched = 0;
    const gh = (args) => {
      if (args[0] === "workflow") {
        dispatched += 1;
        return { ok: true };
      }
      if (args[0] === "run" && args[1] === "list") {
        return {
          ok: true,
          stdout: JSON.stringify([
            {
              databaseId: 9,
              status: "completed",
              createdAt: "2026-12-21T01:00:10.000Z",
              url: "https://github.com/example/site/actions/runs/9"
            }
          ])
        };
      }
      if (args[0] === "pr") return { ok: true };
      return { ok: false };
    };
    const result = await runSonarGate({
      site: { slug: "resumed", name: "Resumed", mode: "fix", pushed: true, prUrl: "https://example.com/pr/1", branch: "nightlight/resumed" },
      rootDir,
      branch: "nightlight/resumed",
      env: { GH_TOKEN: "token", SONAR_PROJECT_KEY: "key" },
      now: fixedNow,
      pollIntervalMs: 0,
      timeoutMinutes: 1,
      fetchImpl: async () => jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } }),
      gh
    });
    assert.equal(result.status, "passed");
    assert.equal(dispatched, 0);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("runSonarGate polls until the run completes and times out when no run starts", async () => {
  const rootDir = tempDir("nightlight-sonar-poll-");
  try {
    let listCalls = 0;
    let commentBody = "";
    const gh = (args) => {
      if (args[0] === "workflow") return { ok: true, reason: null, stdout: "", stderr: "" };
      if (args[0] === "run" && args[1] === "list") {
        listCalls += 1;
        const status = listCalls >= 2 ? "completed" : "in_progress";
        return {
          ok: true,
          reason: null,
          stdout: JSON.stringify([
            {
              databaseId: 42,
              status,
              conclusion: status === "completed" ? "success" : null,
              createdAt: "2026-12-21T01:00:05.000Z",
              url: "https://github.com/example/site/actions/runs/42"
            }
          ])
        };
      }
      if (args[0] === "pr" && args[1] === "comment") {
        commentBody = args.join(" ");
        return { ok: true };
      }
      if (args[0] === "pr" && args[1] === "ready") return { ok: true };
      return { ok: false, reason: "unexpected gh command" };
    };
    const result = await runSonarGate({
      site: { slug: "poll", name: "Poll", mode: "fix", pushed: true, prUrl: "https://example.com/pr/1", branch: "nightlight/poll" },
      rootDir,
      branch: "nightlight/poll",
      env: { GH_TOKEN: "token", SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      now: fixedNow,
      sleep: async () => {},
      pollIntervalMs: 0,
      timeoutMinutes: 1,
      sonarFetch: async () => jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } }),
      gh
    });
    assert.equal(result.status, "passed");
    assert.equal(listCalls, 2);
    assert.match(commentBody, /quality gate passed/);

    const noRunGh = (args) => {
      if (args[0] === "workflow") return { ok: true };
      if (args[0] === "run") return { ok: true, stdout: "[]" };
      if (args[0] === "pr" && args[1] === "comment") return { ok: true };
      return { ok: false, reason: "unexpected gh command" };
    };
    const timedOut = await runSonarGate({
      site: { slug: "poll2", name: "Poll", mode: "fix", pushed: true, prUrl: "https://example.com/pr/2", branch: "nightlight/poll2" },
      rootDir,
      branch: "nightlight/poll2",
      env: { GH_TOKEN: "token", SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      now: fixedNow,
      pollIntervalMs: 0,
      timeoutMinutes: 0,
      gh: noRunGh
    });
    assert.equal(timedOut.status, "unknown");
    assert.match(timedOut.reason, /timed out waiting for the SonarQube workflow run to start/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("a failed sonar workflow run with no matching analysis fails after two polls", async () => {
  const rootDir = tempDir("nightlight-sonar-run-failed-");
  try {
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const callsPath = join(rootDir, "gh-calls.txt");
    const runUrl = "https://github.com/example/site/actions/runs/77";
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "list" ]; then
  echo '[{"databaseId":77,"status":"completed","conclusion":"failure","createdAt":"2026-12-21T01:00:05.000Z","url":"${runUrl}"}]'
  exit 0
fi
if [ "$1" = "pr" ]; then
  exit 0
fi`
    );
    let clock = Date.parse("2026-12-21T01:00:00.000Z");
    let analysisCalls = 0;
    let gateCalls = 0;
    const result = await runSonarGate({
      site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch },
      rootDir,
      dir: repoDir,
      branch,
      env: {
        GH_TOKEN: "gh-token",
        GH_BIN: ghPath,
        GH_CALLS: callsPath,
        SONAR_GATE_PROJECT_KEY: "Redoxwork_nightlight_gate"
      },
      now: () => new Date(clock),
      sleep: async () => {
        clock += 30_000;
      },
      pollIntervalMs: 10_000,
      timeoutMinutes: 1,
      fetchImpl: async (url) => {
        if (url.includes("/api/project_analyses/search")) {
          analysisCalls += 1;
          return jsonResponse(200, { analyses: [{ projectVersion: "0000000000000000000000000000000000000000" }] });
        }
        gateCalls += 1;
        return jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } });
      }
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, `SonarQube scan run failed: ${runUrl}`);
    assert.equal(result.runUrl, runUrl);
    assert.equal(analysisCalls, 2);
    assert.equal(gateCalls, 0);
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "failed");
    assert.equal(
      readCalls(callsPath).some((line) => line.startsWith("pr ready")),
      false
    );
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("a failed sonar workflow run whose analysis appears uses the gate status", async () => {
  const rootDir = tempDir("nightlight-sonar-run-failed-analysis-");
  try {
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const commit = branchHeadCommit(repoDir, branch);
    assert.ok(commit);
    const callsPath = join(rootDir, "gh-calls.txt");
    const runUrl = "https://github.com/example/site/actions/runs/78";
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
if [ "$1" = "run" ] && [ "$2" = "list" ]; then
  echo '[{"databaseId":78,"status":"completed","conclusion":"failure","createdAt":"2026-12-21T01:00:05.000Z","url":"${runUrl}"}]'
  exit 0
fi
if [ "$1" = "pr" ]; then
  exit 0
fi`
    );
    let clock = Date.parse("2026-12-21T01:00:00.000Z");
    let analysisCalls = 0;
    let gateCalls = 0;
    const result = await runSonarGate({
      site: { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch },
      rootDir,
      dir: repoDir,
      branch,
      env: {
        GH_TOKEN: "gh-token",
        GH_BIN: ghPath,
        GH_CALLS: callsPath,
        SONAR_GATE_PROJECT_KEY: "Redoxwork_nightlight_gate"
      },
      now: () => new Date(clock),
      sleep: async () => {
        clock += 30_000;
      },
      pollIntervalMs: 10_000,
      timeoutMinutes: 1,
      fetchImpl: async (url) => {
        if (url.includes("/api/project_analyses/search")) {
          analysisCalls += 1;
          return jsonResponse(200, {
            analyses: [{ projectVersion: analysisCalls >= 2 ? commit : "0000000000000000000000000000000000000000" }]
          });
        }
        gateCalls += 1;
        return jsonResponse(200, {
          projectStatus: {
            status: "ERROR",
            conditions: [{ metricKey: "bugs", actualValue: "2", errorThreshold: "0", status: "ERROR" }]
          }
        });
      }
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "SonarQube quality gate failed: bugs (actual 2, threshold 0)");
    assert.equal(result.runUrl, runUrl);
    assert.equal(analysisCalls, 2);
    assert.equal(gateCalls, 1);
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "failed");
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("cancelled and skipped sonar workflow runs give unknown with the run URL", async () => {
  for (const conclusion of ["cancelled", "skipped"]) {
    const rootDir = tempDir(`nightlight-sonar-${conclusion}-`);
    try {
      const runUrl = `https://github.com/example/site/actions/runs/${conclusion}`;
      let fetchCalls = 0;
      const gh = (args) => {
        if (args[0] === "workflow") return { ok: true };
        if (args[0] === "run" && args[1] === "list") {
          return {
            ok: true,
            stdout: JSON.stringify([
              {
                databaseId: 5,
                status: "completed",
                conclusion,
                createdAt: "2026-12-21T01:00:05.000Z",
                url: runUrl
              }
            ])
          };
        }
        if (args[0] === "pr") return { ok: true };
        return { ok: false, reason: "unexpected gh command" };
      };
      const result = await runSonarGate({
        site: {
          slug: "cancel",
          name: "Cancel",
          mode: "fix",
          pushed: true,
          prUrl: "https://example.com/pr/1",
          branch: "nightlight/cancel"
        },
        rootDir,
        branch: "nightlight/cancel",
        env: { GH_TOKEN: "token", SONAR_PROJECT_KEY: "key" },
        now: fixedNow,
        pollIntervalMs: 0,
        timeoutMinutes: 1,
        fetchImpl: async () => {
          fetchCalls += 1;
          return jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } });
        },
        gh
      });
      assert.equal(result.status, "unknown");
      assert.equal(result.runUrl, runUrl);
      assert.equal(fetchCalls, 0);
      assert.match(result.reason, new RegExp(conclusion));
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  }
});

test("runSonarGate converts unexpected errors to unknown and tolerates a malformed ledger", async () => {
  const rootDir = tempDir("nightlight-sonar-error-");
  try {
    mkdirSync(join(rootDir, ".nightlight"), { recursive: true });
    writeFileSync(join(rootDir, ".nightlight", "sonar-gates.json"), "{bad json", "utf8");
    assert.deepEqual(loadSonarGateLedger(rootDir), { sites: {} });
    writeFileSync(join(rootDir, ".nightlight", "sonar-gates.json"), JSON.stringify({ sites: [] }), "utf8");
    assert.deepEqual(loadSonarGateLedger(rootDir), { sites: {} });
    writeFileSync(join(rootDir, ".nightlight", "sonar-gates.json"), "null", "utf8");
    assert.deepEqual(loadSonarGateLedger(rootDir), { sites: {} });
    writeFileSync(join(rootDir, ".nightlight", "sonar-gates.json"), JSON.stringify({ sites: null }), "utf8");
    assert.deepEqual(loadSonarGateLedger(rootDir), { sites: {} });
    writeFileSync(
      join(rootDir, ".nightlight", "sonar-gates.json"),
      JSON.stringify({ sites: { demo: { status: "passed" } } }),
      "utf8"
    );
    assert.equal(loadSonarGateLedger(rootDir).sites.demo.status, "passed");
    const result = await runSonarGate({
      site: { slug: "broken", name: "Broken", mode: "fix", pushed: true, prUrl: "https://example.com/pr/1", branch: "nightlight/broken" },
      rootDir,
      branch: "nightlight/broken",
      env: { GH_TOKEN: "token", SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      now: () => {
        throw new Error("clock broke");
      }
    });
    assert.equal(result.status, "unknown");
    assert.match(result.reason, /sonar gate error: clock broke/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("missing project key and SonarQube API errors become unknown", async () => {
  const rootDir = tempDir("nightlight-sonar-api-");
  try {
    const branch = "nightlight/demo-2026-12-21";
    const repoDir = initBranchRepo(rootDir, branch);
    const callsPath = join(rootDir, "gh-calls.txt");
    const ghPath = writeFakeGh(
      rootDir,
      `if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
${completedRunsBody()}
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  exit 0
fi`
    );
    const site = { slug: "demo", name: "Demo", mode: "fix", pushed: true, prUrl: "https://github.com/example/site/pull/7", branch };
    const env = { GH_TOKEN: "gh-token", GH_BIN: ghPath, GH_CALLS: callsPath };
    const options = { site, rootDir, dir: repoDir, branch, env, now: fixedNow, pollIntervalMs: 0, timeoutMinutes: 1 };

    const noKey = await runSonarGate(options);
    assert.equal(noKey.status, "unknown");
    assert.match(noKey.reason, /sonar\.projectKey is not configured/);

    const httpError = await runSonarGate({
      ...options,
      env: { ...env, SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      fetchImpl: async () => jsonResponse(500, {})
    });
    assert.equal(httpError.status, "unknown");
    assert.match(httpError.reason, /HTTP 500/);

    const throws = await runSonarGate({
      ...options,
      env: { ...env, SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      fetchImpl: async () => {
        throw new Error("network down");
      }
    });
    assert.equal(throws.status, "unknown");
    assert.match(throws.reason, /SonarQube API error: network down/);

    const badPayload = await runSonarGate({
      ...options,
      env: { ...env, SONAR_PROJECT_KEY: "Redoxwork_nightlight" },
      fetchImpl: async () => jsonResponse(200, {})
    });
    assert.equal(badPayload.status, "unknown");
    assert.match(badPayload.reason, /missing projectStatus/);

    const noFetch = await fetchSonarQualityGate({ projectKey: "k", branch, fetchImpl: null });
    assert.equal(noFetch.ok, false);
    assert.match(noFetch.reason, /fetch is not available/);

    const missingStatus = await fetchSonarQualityGate({
      projectKey: "k",
      branch,
      fetchImpl: async () => ({ ok: false })
    });
    assert.equal(missingStatus.ok, false);
    assert.match(missingStatus.reason, /HTTP error/);

    const partialConditions = await fetchSonarQualityGate({
      projectKey: "k",
      branch,
      fetchImpl: async () =>
        jsonResponse(200, {
          projectStatus: {
            conditions: [null, {}, { metricKey: "bugs", actualValue: "1", errorThreshold: "0", status: "ERROR" }]
          }
        })
    });
    assert.equal(partialConditions.ok, true);
    assert.equal(partialConditions.status, "failed");
    assert.equal(partialConditions.projectStatus, null);
    assert.equal(partialConditions.conditions.length, 2);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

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

function fixAuditor() {
  return {
    async scanSite(site) {
      return {
        pages: [
          {
            url: "https://example.com/",
            score: 85,
            findings: [
              {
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
              }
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
}

function fixRunner() {
  return async ({ targetDir }) => {
    writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
    return { ok: true, exitCode: 0, stdout: "", stderr: "" };
  };
}

function integrationGh(rootDir) {
  const callsPath = join(rootDir, "gh-calls.txt");
  const ghPath = writeFakeGh(
    rootDir,
    `if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  echo "https://github.com/example/site/pull/7"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then
  exit 0
fi
if [ "$1" = "workflow" ] && [ "$2" = "run" ]; then
  exit 0
fi
${completedRunsBody()}
if [ "$1" = "pr" ] && [ "$2" = "ready" ]; then
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "comment" ]; then
  exit 0
fi`
  );
  return { ghPath, callsPath };
}

function writeFixSite(rootDir, remoteDir) {
  writeFileSync(
    join(rootDir, "sites.json"),
    JSON.stringify({ sites: [{ name: "Example Site", url: "https://example.com", repo: remoteDir }] }),
    "utf8"
  );
}

async function readRunState(rootDir, runId) {
  const store = openDurableStore(rootDir);
  const records = (await store.list()).filter((record) => record.metadata?.nightlight?.runId === runId);
  return replayCrewRun({ records, runId, now: () => new Date() }).state;
}

test("runner sonar step logs under gatekeeper, drafts the PR and marks it ready after a passed gate", async () => {
  const rootDir = tempDir("nightlight-sonar-runner-pass-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeFixSite(rootDir, remoteDir);
    const { ghPath, callsPath } = integrationGh(rootDir);
    const fetchCalls = [];
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      now: fixedNow,
      sonarPollMs: 0,
      env: {
        GH_TOKEN: "test-token",
        GH_BIN: ghPath,
        GH_CALLS: callsPath,
        SONAR_TOKEN: "sonar-token",
        SONAR_PROJECT_KEY: "Redoxwork_nightlight"
      },
      fetchImpl: async (url, options) => {
        fetchCalls.push({ url, options });
        return jsonResponse(200, { projectStatus: { status: "OK", conditions: [] } });
      },
      auditor: fixAuditor(),
      tirionRunner: fixRunner()
    });
    assert.equal(result.status, "complete");
    const calls = readCalls(callsPath);
    const callsText = readCallsText(callsPath);
    assert.ok(calls.some((line) => line.startsWith("pr create")));
    assert.match(callsText, /--draft/);
    assert.ok(calls.some((line) => /^workflow run sonar\.yml --ref nightlight\/example-site-2026-12-21$/.test(line)));
    assert.ok(calls.some((line) => line.startsWith("pr ready")));
    assert.match(callsText, /pr comment nightlight\/example-site-2026-12-21 --body SonarQube quality gate passed on this branch:/);
    assert.equal(fetchCalls.length, 1);

    const state = await readRunState(rootDir, result.runId);
    assert.equal(state.sites["example-site"].sonar.status, "passed");

    const markdown = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(markdown, /## SonarQube gate/);
    assert.match(markdown, /Example Site: passed/);
    assert.match(markdown, /sonarcloud\.io\/summary\/new_code\?id=Redoxwork_nightlight&branch=nightlight%2Fexample-site-2026-12-21/);
    assert.match(markdown, /Actions run: https:\/\/github\.com\/example\/site\/actions\/runs\/42/);
    assert.match(markdown, /SonarQube gates: 1 passed, 0 failed/);
    const html = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.html"), "utf8");
    assert.match(html, /SonarQube gate/);
    assert.match(html, /passed/);
    assert.match(html, /sonarcloud\.io\/summary\/new_code/);

    const logEntries = readFileSync(join(rootDir, "runs", result.runId, "run.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const sonarStarts = logEntries.filter((entry) => entry.description.startsWith("start sonar Example Site"));
    assert.ok(sonarStarts.length >= 1);
    assert.ok(sonarStarts.every((entry) => entry.agent === "gatekeeper"));
    assert.equal(logEntries.some((entry) => entry.agent === "sonar"), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("runner failed gate keeps the PR draft and lists conditions under Needs human", async () => {
  const rootDir = tempDir("nightlight-sonar-runner-fail-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeFixSite(rootDir, remoteDir);
    const { ghPath, callsPath } = integrationGh(rootDir);
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      now: fixedNow,
      sonarPollMs: 0,
      env: {
        GH_TOKEN: "test-token",
        GH_BIN: ghPath,
        GH_CALLS: callsPath,
        SONAR_PROJECT_KEY: "Redoxwork_nightlight"
      },
      fetchImpl: async () =>
        jsonResponse(200, {
          projectStatus: {
            status: "ERROR",
            conditions: [{ metricKey: "bugs", actualValue: "2", errorThreshold: "0", status: "ERROR" }]
          }
        }),
      auditor: fixAuditor(),
      tirionRunner: fixRunner()
    });
    assert.equal(result.status, "complete");
    const calls = readCalls(callsPath);
    const callsText = readCallsText(callsPath);
    assert.equal(calls.some((line) => line.startsWith("pr ready")), false);
    assert.ok(calls.some((line) => line.startsWith("pr comment")));
    assert.match(callsText, /bugs: actual 2, threshold 0/);

    const state = await readRunState(rootDir, result.runId);
    assert.equal(state.sites["example-site"].sonar.status, "failed");
    const markdown = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(markdown, /Example Site: failed/);
    assert.match(markdown, /## Needs human/);
    assert.match(markdown, /SonarQube quality gate failed: bugs \(actual 2, threshold 0\)/);
    assert.match(markdown, /SonarQube gates: 0 passed, 1 failed/);
    const html = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.html"), "utf8");
    assert.match(html, /SonarQube quality gate failed: bugs \(actual 2, threshold 0\)/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
