import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import { replayCrewRun } from "../src/crew-state.js";
import { openDurableStore } from "../src/omega.js";
import { runNightlightLoop } from "../src/loop.js";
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

function writeSites(rootDir, site) {
  writeFileSync(join(rootDir, "sites.json"), JSON.stringify({ sites: [site] }), "utf8");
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

function pageFinding(overrides = {}) {
  return {
    site: "Example Site",
    siteSlug: "example-site",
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

test("a failed scan is reported as a failed audit, never a perfect page", async () => {
  const rootDir = projectTempDir("nightlight-scanfail-");
  try {
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: "https://example.com/site.git" });
    const auditor = {
      async scanSite() {
        throw new Error("browser exploded");
      },
      async close() {}
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor
    });
    assert.equal(result.status, "complete");
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /## Failed audits/);
    assert.match(report, /https:\/\/example\.com/);
    assert.match(report, /browser exploded/);
    assert.equal(report.includes("A (100)"), false);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("audit-only sites report findings as needs-human and never run the Fixer", async () => {
  const rootDir = projectTempDir("nightlight-auditonly-");
  try {
    writeSites(rootDir, { name: "Portfolio", url: "https://portfolio.example/", mode: "audit-only" });
    let tirionCalled = false;
    const auditor = {
      async scanSite() {
        return {
          pages: [
            {
              url: "https://portfolio.example/",
              score: 85,
              findings: [pageFinding({ site: "Portfolio", siteSlug: "portfolio", pageUrl: "https://portfolio.example/" })]
            }
          ]
        };
      },
      async close() {}
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: false,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor,
      tirionRunner: async () => {
        tirionCalled = true;
        return { ok: true, exitCode: 0 };
      }
    });
    assert.equal(result.status, "complete");
    assert.equal(tirionCalled, false);
    const state = await readRunState(rootDir, result.runId);
    const finding = state.sites.portfolio.findings[0];
    assert.equal(finding.status, "needs-human");
    assert.match(finding.triageReason, /audit-only/);
    assert.equal(finding.fixIndex, undefined);
    assert.equal(state.sites.portfolio.pushed, false);
    assert.equal(existsSync(join(rootDir, ".nightlight", "targets", "portfolio")), false);
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /audit-only/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("regression watch reports a previously kept fix that reappears in a later run", async () => {
  const rootDir = projectTempDir("nightlight-regression-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const auditor = {
      async scanSite(site) {
        return {
          pages: [
            {
              url: "https://example.com/",
              score: 85,
              findings: [pageFinding({ site: site.name, siteSlug: site.slug })]
            }
          ]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    const tirionRunner = async ({ targetDir }) => {
      writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const first = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor,
      tirionRunner
    });
    assert.equal(first.status, "complete");
    assert.equal(existsSync(join(rootDir, ".nightlight", "regression-watch.json")), true);

    const second = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      dryRun: true,
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      auditor
    });
    assert.equal(second.status, "complete");
    const report = readFileSync(join(rootDir, "runs", second.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /## Regressions/);
    assert.match(report, /previously fixed/);
    const state = await readRunState(rootDir, second.runId);
    assert.equal(state.sites["example-site"].findings[0].regression, true);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("fix mode pushes the branch and opens one pull request when GH_TOKEN and gh exist", async () => {
  const rootDir = projectTempDir("nightlight-pr-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const binDir = join(rootDir, "bin");
    mkdirSync(binDir);
    const capturePath = join(rootDir, "gh-args.txt");
    const ghPath = join(binDir, "gh");
    writeFileSync(
      ghPath,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "gh version test"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  printf '%s\\n' "$@" > "$GH_CAPTURE"
  echo "https://github.com/example/site/pull/7"
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    );
    const auditor = {
      async scanSite(site) {
        return {
          pages: [
            {
              url: "https://example.com/",
              score: 85,
              findings: [pageFinding({ site: site.name, siteSlug: site.slug })]
            }
          ]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    const tirionRunner = async ({ targetDir }) => {
      writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      env: {
        GH_TOKEN: "test-token",
        GH_BIN: ghPath,
        GH_CAPTURE: capturePath,
        PATH: `${binDir}:${process.env.PATH ?? ""}`
      },
      auditor,
      tirionRunner
    });
    assert.equal(result.status, "complete");
    const state = await readRunState(rootDir, result.runId);
    assert.equal(state.sites["example-site"].pushed, true);
    assert.equal(state.sites["example-site"].prUrl, "https://github.com/example/site/pull/7");
    const captured = readFileSync(capturePath, "utf8");
    assert.match(captured, /--title\nNightlight: 1 accessibility fixes for Example Site/);
    assert.match(captured, /image-alt on https:\/\/example\.com\//);
    const branches = spawnSync("git", ["--git-dir", remoteDir, "branch", "--list"], { encoding: "utf8" });
    assert.match(branches.stdout, /nightlight\/example-site-/);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("pull request failure logs the full gh error, retries once and reports not opened without failing", async () => {
  const rootDir = projectTempDir("nightlight-pr-fail-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const binDir = join(rootDir, "bin");
    mkdirSync(binDir);
    const countPath = join(rootDir, "gh-create-count.txt");
    const ghPath = join(binDir, "gh");
    writeFileSync(
      ghPath,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "gh version test"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "view" ]; then
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  count=$(cat "$GH_COUNT" 2>/dev/null || echo 0)
  count=$((count + 1))
  echo "$count" > "$GH_COUNT"
  printf '\\033[31mGraphQL: Something went wrong \\033[0m%s\\n' "$GH_LONG" >&2
  exit 1
fi
exit 1
`,
      { mode: 0o755 }
    );
    const auditor = {
      async scanSite(site) {
        return {
          pages: [{ url: "https://example.com/", score: 85, findings: [pageFinding({ site: site.name, siteSlug: site.slug })] }]
        };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    const result = await runNightlight({
      rootDir,
      sitesPath: join(rootDir, "sites.json"),
      modelSpec: "echo",
      maxModelCalls: 0,
      heartbeatMs: 0,
      prRetryDelayMs: 0,
      env: {
        GH_TOKEN: "test-token",
        GH_BIN: ghPath,
        GH_COUNT: countPath,
        GH_LONG: `${"x".repeat(240)}TAIL-MARKER`
      },
      auditor,
      tirionRunner: async ({ targetDir }) => {
        writeFileSync(join(targetDir, "index.html"), '<img class="hero" src="hero.png" alt="Hero">\n', "utf8");
        return { ok: true, exitCode: 0, stdout: "", stderr: "" };
      }
    });
    assert.equal(result.status, "complete");
    assert.equal(readFileSync(countPath, "utf8").trim(), "2");
    const state = await readRunState(rootDir, result.runId);
    assert.match(state.sites["example-site"].prError, /^pull request not opened: GraphQL: Something went wrong/);
    const report = readFileSync(join(rootDir, "runs", result.runId, "MORNING_REPORT.md"), "utf8");
    assert.match(report, /pull request not opened/);
    assert.match(report, /TAIL-MARKER/);
    assert.equal(report.includes("\u001b"), false);
    const logEntries = readFileSync(join(rootDir, "runs", result.runId, "run.log"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line));
    const ghError = logEntries.find((entry) => entry.description.includes("TAIL-MARKER"));
    assert.ok(ghError, "expected the full gh error in run.log");
    assert.ok(ghError.description.length > 200 && ghError.description.length <= 500);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});

test("pull request body lists every kept fix across both cycles of a night", async () => {
  const rootDir = projectTempDir("nightlight-pr-night-body-");
  try {
    const remoteDir = createRemoteSite(rootDir);
    writeSites(rootDir, { name: "Example Site", url: "https://example.com", repo: remoteDir });
    const binDir = join(rootDir, "bin");
    mkdirSync(binDir);
    const createdPath = join(rootDir, "pr-created");
    const createCapture = join(rootDir, "create-args.txt");
    const editCapture = join(rootDir, "edit-args.txt");
    const ghPath = join(binDir, "gh");
    writeFileSync(
      ghPath,
      `#!/bin/sh
if [ "$1" = "--version" ]; then
  echo "gh version test"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "list" ]; then
  if [ -f "$GH_CREATED" ]; then
    echo '[{"number":5,"url":"https://example.com/pr/5"}]'
    exit 0
  fi
  exit 1
fi
if [ "$1" = "pr" ] && [ "$2" = "create" ]; then
  touch "$GH_CREATED"
  printf '%s\\n' "$@" > "$GH_CREATE"
  echo "https://example.com/pr/5"
  exit 0
fi
if [ "$1" = "pr" ] && [ "$2" = "edit" ]; then
  printf '%s\\n' "$@" > "$GH_EDIT"
  exit 0
fi
exit 1
`,
      { mode: 0o755 }
    );
    const env = {
      GH_TOKEN: "test-token",
      GH_BIN: ghPath,
      GH_CREATED: createdPath,
      GH_CREATE: createCapture,
      GH_EDIT: editCapture
    };
    let scans = 0;
    const auditor = {
      async scanSite(site) {
        scans += 1;
        const finding =
          scans === 1
            ? pageFinding({ site: site.name, siteSlug: site.slug })
            : pageFinding({
                site: site.name,
                siteSlug: site.slug,
                rule: "label",
                selector: "input#name",
                html: '<input id="name">',
                description: "Form elements must have labels",
                help: "Ensure form elements have labels",
                failureSummary: "Add a label"
              });
        return { pages: [{ url: "https://example.com/", score: 85, findings: [finding] }] };
      },
      async recheckPage() {
        return { url: "https://example.com/", score: 100, findings: [] };
      },
      async close() {}
    };
    let fixes = 0;
    const tirionRunner = async ({ targetDir }) => {
      fixes += 1;
      writeFileSync(
        join(targetDir, "index.html"),
        `<img class="hero" src="hero.png" alt="Hero">\n<!-- fix ${fixes} -->\n`,
        "utf8"
      );
      return { ok: true, exitCode: 0, stdout: "", stderr: "" };
    };
    const seen = [];
    const stop = new Error("stop after cycle 2");
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: {
            rootDir,
            sitesPath: join(rootDir, "sites.json"),
            dryRun: false,
            modelSpec: "echo",
            maxModelCalls: 0,
            maxTirionCalls: 20,
            heartbeatMs: 0,
            cycleMs: 0,
            loopDelayMs: 0,
            hours: 1,
            runId: "pr-night"
          },
          runCycle: (options) => {
            seen.push(options.cycleNumber);
            return runNightlight({
              ...options,
              dryRun: false,
              modelSpec: "echo",
              maxModelCalls: 0,
              maxTirionCalls: 20,
              heartbeatMs: 0,
              env,
              auditor,
              tirionRunner
            });
          },
          sleep: async () => {
            if (seen.length >= 2) throw stop;
          }
        }),
      (err) => err === stop
    );
    const editArgs = readFileSync(editCapture, "utf8");
    assert.match(editArgs, /image-alt on https:\/\/example\.com\//);
    assert.match(editArgs, /label on https:\/\/example\.com\//);
    assert.match(editArgs, /missing alt text/);
    assert.match(editArgs, /missing form label/);
    const night = JSON.parse(readFileSync(join(rootDir, "runs", "pr-night", "night.json"), "utf8"));
    assert.equal(night.kept.length, 2);
    assert.deepEqual(night.kept.map((entry) => entry.cycleNumber), [1, 2]);
  } finally {
    rmSync(rootDir, { recursive: true, force: true });
  }
});
