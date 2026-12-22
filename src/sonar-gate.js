import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ghCommand, git } from "./git.js";
import { writeJsonAtomic } from "./store.js";
import { cleanErrorMessage } from "./util.js";

export const SONAR_WORKFLOW = "sonar.yml";
export const DEFAULT_SONAR_POLL_MS = 20_000;
export const DEFAULT_SONAR_TIMEOUT_MINUTES = 20;
const CLOCK_SKEW_MS = 60_000;

function numberOption(value) {
  if (value === undefined || value === null || value === "") return null;
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

function resolvePollMs({ pollIntervalMs, pollMs, env = {} }) {
  return (
    numberOption(pollIntervalMs) ??
    numberOption(pollMs) ??
    numberOption(env.SONAR_GATE_POLL_MS) ??
    numberOption(env.SONAR_POLL_INTERVAL_MS) ??
    DEFAULT_SONAR_POLL_MS
  );
}

function resolveTimeoutMinutes({ timeoutMinutes, env = {} }) {
  return (
    numberOption(timeoutMinutes) ??
    numberOption(env.SONAR_GATE_TIMEOUT_MINUTES) ??
    DEFAULT_SONAR_TIMEOUT_MINUTES
  );
}

function defaultSleep(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

export function sonarGateLedgerPath(rootDir) {
  return join(rootDir, ".nightlight", "sonar-gates.json");
}

export function loadSonarGateLedger(rootDir) {
  const filePath = sonarGateLedgerPath(rootDir);
  if (!existsSync(filePath)) return { sites: {} };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    const sites =
      parsed && typeof parsed === "object" && parsed.sites && typeof parsed.sites === "object" && !Array.isArray(parsed.sites)
        ? parsed.sites
        : {};
    return { sites };
  } catch {
    return { sites: {} };
  }
}

export function saveSonarGateLedger(rootDir, ledger) {
  writeJsonAtomic(sonarGateLedgerPath(rootDir), { sites: ledger?.sites ?? {} }, { baseDir: rootDir });
}

function parsePropertyLine(line) {
  const trimmed = line.trim();
  if (!trimmed || trimmed.startsWith("#")) return null;
  const index = trimmed.indexOf("=");
  if (index <= 0) return null;
  const key = trimmed.slice(0, index).trim();
  const value = trimmed.slice(index + 1).trim();
  return key && value ? { key, value } : null;
}

export function readSonarProjectKey(rootDir, env = process.env) {
  const override = String(env?.SONAR_PROJECT_KEY ?? "").trim();
  if (override) return override;
  if (!rootDir) return null;
  const filePath = join(rootDir, "sonar-project.properties");
  if (!existsSync(filePath)) return null;
  try {
    for (const line of readFileSync(filePath, "utf8").split("\n")) {
      const parsed = parsePropertyLine(line);
      if (parsed && parsed.key === "sonar.projectKey") return parsed.value;
    }
  } catch {
    return null;
  }
  return null;
}

export function sonarDashboardUrl(projectKey, branch) {
  const encodedKey = encodeURIComponent(projectKey ?? "");
  const encodedBranch = encodeURIComponent(branch ?? "");
  return `https://sonarcloud.io/summary/new_code?id=${encodedKey}&branch=${encodedBranch}`;
}

export function sonarGateDashboardUrl(gateProjectKey) {
  return `https://sonarcloud.io/summary/overall?id=${encodeURIComponent(gateProjectKey ?? "")}`;
}

export function sonarQualityGateUrl(projectKey, branch) {
  const encodedKey = encodeURIComponent(projectKey ?? "");
  if (branch === undefined || branch === null) {
    return `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodedKey}`;
  }
  return `https://sonarcloud.io/api/qualitygates/project_status?projectKey=${encodedKey}&branch=${encodeURIComponent(branch)}`;
}

export function sonarAnalysesUrl(projectKey) {
  return `https://sonarcloud.io/api/project_analyses/search?project=${encodeURIComponent(projectKey ?? "")}&ps=1`;
}

export function sonarConditionsText(conditions = []) {
  if (!Array.isArray(conditions) || conditions.length === 0) return "quality gate failed";
  return conditions
    .map((condition) => {
      const metric = condition?.metricKey ?? "condition";
      const actual = condition?.actualValue ?? "?";
      const threshold = condition?.errorThreshold ?? "?";
      return `${metric} (actual ${actual}, threshold ${threshold})`;
    })
    .join(", ");
}

export function branchHeadCommit(dir, branch) {
  if (!dir || !branch) return null;
  const result = git(dir, ["rev-parse", "--verify", branch]);
  if (!result.ok) return null;
  const commit = result.stdout.trim();
  return commit || null;
}

export function sonarSkipReason({ dryRun = false, site = {}, env = {} } = {}) {
  if (dryRun) return "dry-run mode";
  if ((site.mode ?? "fix") === "audit-only") return "audit-only mode";
  if (!site.pushed) return "no branch pushed";
  if (!site.prUrl) return "no pull request";
  if (!String(env?.GH_TOKEN ?? "").trim()) return "GH_TOKEN is not set";
  return null;
}

function safeGh(gh, args, options) {
  try {
    return gh(args, options);
  } catch (err) {
    return { ok: false, reason: cleanErrorMessage(err?.message ?? String(err), 500), stdout: "", stderr: "" };
  }
}

export function startSonarScan({ dir, branch, env, timeoutMs = 60_000, gh = ghCommand }) {
  return safeGh(gh, ["workflow", "run", SONAR_WORKFLOW, "--ref", branch], { dir, env, timeoutMs });
}

export function listSonarRuns({ dir, branch, env, timeoutMs = 60_000, gh = ghCommand }) {
  const result = safeGh(
    gh,
    [
      "run",
      "list",
      "--workflow",
      SONAR_WORKFLOW,
      "--branch",
      branch,
      "--event",
      "workflow_dispatch",
      "--limit",
      "5",
      "--json",
      "databaseId,status,conclusion,createdAt,url"
    ],
    { dir, env, timeoutMs }
  );
  if (!result.ok) return { ok: false, reason: result.reason ?? "gh run list failed", runs: [] };
  try {
    const parsed = JSON.parse(String(result.stdout ?? "").trim() || "[]");
    if (!Array.isArray(parsed)) {
      return { ok: false, reason: "gh run list returned an unexpected response", runs: [] };
    }
    return { ok: true, reason: null, runs: parsed };
  } catch (err) {
    return {
      ok: false,
      reason: `could not parse gh run list output: ${cleanErrorMessage(err?.message ?? String(err), 200)}`,
      runs: []
    };
  }
}

export function selectSonarRun(runs = [], startedAt) {
  const start = Date.parse(startedAt);
  if (!Number.isFinite(start)) return null;
  const threshold = start - CLOCK_SKEW_MS;
  let newest = null;
  let newestTime = -Infinity;
  for (const run of runs) {
    if (!run || run.databaseId === undefined || run.databaseId === null) continue;
    const created = Date.parse(run.createdAt);
    if (!Number.isFinite(created) || created < threshold) continue;
    if (created > newestTime) {
      newest = run;
      newestTime = created;
    }
  }
  return newest;
}

function failingConditions(raw) {
  if (!Array.isArray(raw)) return [];
  const failing = [];
  for (const condition of raw) {
    if (!condition || typeof condition !== "object") continue;
    if (condition.status === "OK" || condition.status === "PASSED") continue;
    failing.push({
      metricKey: condition.metricKey ?? null,
      actualValue: condition.actualValue ?? null,
      errorThreshold: condition.errorThreshold ?? null
    });
  }
  return failing;
}

function sonarHeaders(token) {
  const headers = { Accept: "application/json" };
  const cleanedToken = String(token ?? "").trim();
  if (cleanedToken) headers.Authorization = `Bearer ${cleanedToken}`;
  return headers;
}

export async function fetchSonarProjectAnalysis({
  projectKey,
  token,
  fetchImpl = globalThis.fetch
} = {}) {
  if (!projectKey) return { ok: false, reason: "sonar.projectKey is not configured" };
  if (typeof fetchImpl !== "function") return { ok: false, reason: "fetch is not available" };
  try {
    const response = await fetchImpl(sonarAnalysesUrl(projectKey), { headers: sonarHeaders(token) });
    if (!response?.ok) {
      return { ok: false, reason: `SonarQube API returned HTTP ${response?.status ?? "error"}` };
    }
    const payload = await response.json();
    const analyses = payload?.analyses;
    if (!Array.isArray(analyses)) {
      return { ok: false, reason: "SonarQube API response is missing analyses" };
    }
    const newest = analyses[0] ?? null;
    return {
      ok: true,
      reason: null,
      projectVersion: newest?.projectVersion ?? null,
      analysis: newest
    };
  } catch (err) {
    return { ok: false, reason: `SonarQube API error: ${cleanErrorMessage(err?.message ?? String(err), 500)}` };
  }
}

export async function fetchSonarQualityGate({
  projectKey,
  gateProjectKey = null,
  branch,
  token,
  fetchImpl = globalThis.fetch
} = {}) {
  const targetKey = gateProjectKey ?? projectKey;
  if (!targetKey) return { ok: false, reason: "sonar.projectKey is not configured" };
  if (typeof fetchImpl !== "function") return { ok: false, reason: "fetch is not available" };
  try {
    const targetBranch = gateProjectKey ? null : branch;
    const response = await fetchImpl(sonarQualityGateUrl(targetKey, targetBranch), { headers: sonarHeaders(token) });
    if (!response?.ok) {
      return { ok: false, reason: `SonarQube API returned HTTP ${response?.status ?? "error"}` };
    }
    const payload = await response.json();
    const projectStatus = payload?.projectStatus;
    if (!projectStatus || typeof projectStatus !== "object") {
      return { ok: false, reason: "SonarQube API response is missing projectStatus" };
    }
    const status = projectStatus.status ?? null;
    if (status === "NONE") {
      return {
        ok: true,
        reason: "no quality gate computed",
        status: "unknown",
        projectStatus: status,
        conditions: []
      };
    }
    const passed = status === "OK" || status === "PASSED";
    return {
      ok: true,
      reason: null,
      status: passed ? "passed" : "failed",
      projectStatus: status,
      conditions: failingConditions(projectStatus.conditions)
    };
  } catch (err) {
    return { ok: false, reason: `SonarQube API error: ${cleanErrorMessage(err?.message ?? String(err), 500)}` };
  }
}

function prRefFor(site, branch) {
  if (site?.prNumber !== undefined && site?.prNumber !== null) return String(site.prNumber);
  return branch;
}

function postPullRequestComment({ dir, ref, body, env, gh }) {
  return safeGh(gh, ["pr", "comment", ref, "--body", body], { dir, env, timeoutMs: 60_000 });
}

function markPullRequestReady({ dir, ref, env, gh }) {
  return safeGh(gh, ["pr", "ready", ref], { dir, env, timeoutMs: 60_000 });
}

function failedCommentBody(dashboardUrl, conditions) {
  const lines =
    Array.isArray(conditions) && conditions.length > 0
      ? conditions.map(
          (condition) =>
            `- ${condition.metricKey ?? "condition"}: actual ${condition.actualValue ?? "?"}, threshold ${condition.errorThreshold ?? "?"}`
        )
      : ["- quality gate status failed"];
  return `SonarQube quality gate failed on this branch: ${dashboardUrl}\n\nFailing conditions:\n${lines.join("\n")}`;
}

function applyPassed({ site, dir, branch, env, dashboardUrl, runUrl, gh }) {
  const ref = prRefFor(site, branch);
  const ready = markPullRequestReady({ dir, ref, env, gh });
  const comment = postPullRequestComment({
    dir,
    ref,
    env,
    gh,
    body: `SonarQube quality gate passed on this branch: ${dashboardUrl}. Ready to review and merge.`
  });
  const actionError = !ready.ok ? ready.reason : !comment.ok ? comment.reason : null;
  return {
    status: "passed",
    runUrl: runUrl ?? null,
    dashboardUrl,
    conditions: [],
    reason: actionError ? `quality gate passed but pull request update failed: ${actionError}` : null
  };
}

function applyFailed({ site, dir, branch, env, dashboardUrl, runUrl, conditions, gh }) {
  const ref = prRefFor(site, branch);
  const body = failedCommentBody(dashboardUrl, conditions);
  const comment = postPullRequestComment({ dir, ref, env, gh, body });
  const reason = `SonarQube quality gate failed: ${sonarConditionsText(conditions)}`;
  return {
    status: "failed",
    runUrl: runUrl ?? null,
    dashboardUrl,
    conditions: Array.isArray(conditions) ? conditions : [],
    reason: comment.ok ? reason : `${reason}; could not comment on pull request: ${comment.reason}`
  };
}

function applyUnknown({ site, dir, branch, env, dashboardUrl, runUrl, reason, gh }) {
  const ref = prRefFor(site, branch);
  const link = dashboardUrl ? ` (${dashboardUrl})` : "";
  const body = `SonarQube quality gate could not be determined: ${reason}${link}. The pull request stays a draft.`;
  postPullRequestComment({ dir, ref, env, gh, body });
  return {
    status: "unknown",
    runUrl: runUrl ?? null,
    dashboardUrl: dashboardUrl ?? null,
    conditions: [],
    reason
  };
}

function resultFromEntry(entry, dashboardUrl) {
  return {
    status: entry.status,
    runUrl: entry.runUrl ?? null,
    dashboardUrl: entry.dashboardUrl ?? dashboardUrl ?? null,
    conditions: Array.isArray(entry.conditions) ? entry.conditions : [],
    reason: entry.reason ?? null
  };
}

function sameCommit(recorded, current) {
  if (!recorded || !current) return true;
  return recorded === current;
}

function persistEntry(rootDir, ledger, key, entry, now) {
  entry.updatedAt = now().toISOString();
  ledger.sites[key] = entry;
  if (rootDir) saveSonarGateLedger(rootDir, ledger);
}

async function waitForSonarRun({ dir, branch, env, startedAt, now, sleep, pollIntervalMs, totalTimeoutMs, gh }) {
  const deadline = now().getTime() + totalTimeoutMs;
  let lastRun = null;
  for (;;) {
    const listing = listSonarRuns({ dir, branch, env, gh });
    if (!listing.ok) return { ok: false, reason: listing.reason, run: lastRun };
    const run = selectSonarRun(listing.runs, startedAt);
    if (run) lastRun = run;
    if (run && String(run.status ?? "").toLowerCase() === "completed") return { ok: true, run };
    if (now().getTime() >= deadline) {
      return {
        ok: false,
        reason: run
          ? "timed out waiting for the SonarQube workflow run to complete"
          : "timed out waiting for the SonarQube workflow run to start",
        run
      };
    }
    await sleep(pollIntervalMs);
  }
}

async function waitForSonarAnalysis({
  gateProjectKey,
  commit,
  token,
  fetchImpl,
  now,
  sleep,
  pollIntervalMs,
  totalTimeoutMs,
  maxPolls = null
}) {
  const deadline = now().getTime() + totalTimeoutMs;
  let polls = 0;
  for (;;) {
    polls += 1;
    const analysis = await fetchSonarProjectAnalysis({ projectKey: gateProjectKey, token, fetchImpl });
    if (!analysis.ok) return { ok: false, reason: analysis.reason };
    if (analysis.projectVersion && commit && analysis.projectVersion === commit) {
      return { ok: true, reason: null };
    }
    if (maxPolls !== null) {
      if (polls >= maxPolls) {
        return {
          ok: false,
          noAnalysis: true,
          reason: `no SonarQube analysis for commit ${commit ?? "unknown"} appeared after ${polls} polls`
        };
      }
      await sleep(pollIntervalMs);
      continue;
    }
    if (now().getTime() >= deadline) {
      return {
        ok: false,
        reason: `timed out waiting for SonarQube analysis of commit ${commit ?? "unknown"} in ${gateProjectKey}`
      };
    }
    await sleep(pollIntervalMs);
  }
}

async function runSonarGateForSite(input) {
  const {
    site = {},
    rootDir = null,
    dir = null,
    branch = site.branch ?? null,
    env = process.env,
    now = () => new Date(),
    sleep = defaultSleep,
    gh = ghCommand,
    pollIntervalMs: pollIntervalOption,
    pollMs,
    timeoutMinutes: timeoutMinutesOption,
    timeoutMs: timeoutMsOption = null,
    commit: commitOption = null
  } = input;
  const fetchImpl = input.fetchImpl ?? input.fetch ?? input.sonarFetch ?? globalThis.fetch;
  const gateProjectKey = String(env?.SONAR_GATE_PROJECT_KEY ?? "").trim() || null;
  const projectKey = readSonarProjectKey(rootDir, env);
  const dashboardUrl = gateProjectKey
    ? sonarGateDashboardUrl(gateProjectKey)
    : projectKey
      ? sonarDashboardUrl(projectKey, branch)
      : null;
  const commit = commitOption ?? branchHeadCommit(dir, branch);
  const ledger = rootDir ? loadSonarGateLedger(rootDir) : { sites: {} };
  const key = site.slug ?? branch ?? "site";
  const existingEntry = ledger.sites[key];
  if (
    existingEntry &&
    existingEntry.branch === branch &&
    sameCommit(existingEntry.commit, commit) &&
    existingEntry.status === "passed"
  ) {
    return resultFromEntry(existingEntry, dashboardUrl);
  }
  const timeoutMinutes = resolveTimeoutMinutes({ timeoutMinutes: timeoutMinutesOption, env });
  const explicitTimeout = numberOption(timeoutMsOption);
  const totalTimeoutMs = explicitTimeout ?? Math.round(timeoutMinutes * 60_000);
  const pollIntervalMs = resolvePollMs({ pollIntervalMs: pollIntervalOption, pollMs, env });
  let entry =
    existingEntry &&
    existingEntry.branch === branch &&
    sameCommit(existingEntry.commit, commit) &&
    existingEntry.status === "started"
      ? { ...existingEntry }
      : null;
  const finishUnknown = (reason, runUrl = null) => {
    const result = applyUnknown({ site, dir, branch, env, dashboardUrl, runUrl, reason, gh });
    entry = {
      ...(entry ?? { branch, commit, startedAt: now().toISOString() }),
      status: "unknown",
      runUrl: result.runUrl,
      dashboardUrl: result.dashboardUrl,
      conditions: [],
      reason
    };
    persistEntry(rootDir, ledger, key, entry, now);
    return result;
  };
  const finishFailedRun = (reason, runUrl = null) => {
    const result = {
      status: "failed",
      runUrl: runUrl ?? null,
      dashboardUrl: dashboardUrl ?? null,
      conditions: [],
      reason
    };
    entry = {
      ...(entry ?? { branch, commit, startedAt: now().toISOString() }),
      status: "failed",
      runUrl: result.runUrl,
      dashboardUrl: result.dashboardUrl,
      conditions: [],
      reason
    };
    persistEntry(rootDir, ledger, key, entry, now);
    return result;
  };
  if (!gateProjectKey && !projectKey) return finishUnknown("sonar.projectKey is not configured");
  if (!entry) {
    entry = {
      branch,
      commit,
      startedAt: now().toISOString(),
      status: "started",
      runUrl: null,
      dashboardUrl,
      conditions: [],
      reason: null
    };
    persistEntry(rootDir, ledger, key, entry, now);
    const started = startSonarScan({ dir, branch, env, gh });
    if (!started.ok) {
      return finishUnknown(`could not start SonarQube scan: ${started.reason ?? "gh workflow run failed"}`);
    }
  }
  const polled = await waitForSonarRun({
    dir,
    branch,
    env,
    startedAt: entry.startedAt,
    now,
    sleep,
    pollIntervalMs,
    totalTimeoutMs,
    gh
  });
  if (!polled.ok) return finishUnknown(polled.reason, polled.run?.url ?? null);
  const runUrl = polled.run.url ?? null;
  const conclusion = String(polled.run?.conclusion ?? "").trim().toLowerCase();
  if (conclusion === "cancelled" || conclusion === "canceled" || conclusion === "skipped") {
    const label = conclusion === "skipped" ? "skipped" : "cancelled";
    return finishUnknown(`SonarQube scan run ${label}${runUrl ? `: ${runUrl}` : ""}`, runUrl);
  }
  const runFailed = Boolean(conclusion) && conclusion !== "success";
  if (gateProjectKey || runFailed) {
    if (!commit) {
      if (runFailed) return finishFailedRun(`SonarQube scan run failed${runUrl ? `: ${runUrl}` : ""}`, runUrl);
      return finishUnknown("could not determine branch head commit", runUrl);
    }
    const analysis = await waitForSonarAnalysis({
      gateProjectKey: gateProjectKey ?? projectKey,
      commit,
      token: env.SONAR_TOKEN,
      fetchImpl,
      now,
      sleep,
      pollIntervalMs,
      totalTimeoutMs,
      maxPolls: runFailed ? 2 : null
    });
    if (!analysis.ok) {
      if (runFailed && analysis.noAnalysis) {
        return finishFailedRun(`SonarQube scan run failed${runUrl ? `: ${runUrl}` : ""}`, runUrl);
      }
      return finishUnknown(analysis.reason, runUrl);
    }
  }
  const gate = await fetchSonarQualityGate({
    projectKey,
    gateProjectKey,
    branch,
    token: env.SONAR_TOKEN,
    fetchImpl
  });
  if (!gate.ok) return finishUnknown(gate.reason, runUrl);
  if (gate.status === "unknown") return finishUnknown(gate.reason ?? "no quality gate computed", runUrl);
  const result =
    gate.status === "passed"
      ? applyPassed({ site, dir, branch, env, dashboardUrl, runUrl, gh })
      : applyFailed({
          site,
          dir,
          branch,
          env,
          dashboardUrl,
          runUrl,
          conditions: gate.conditions,
          gh
        });
  entry = {
    ...entry,
    status: result.status,
    runUrl: result.runUrl,
    dashboardUrl: result.dashboardUrl,
    conditions: result.conditions,
    reason: result.reason
  };
  persistEntry(rootDir, ledger, key, entry, now);
  return result;
}

export async function runSonarGate(input = {}) {
  const { site = {}, dryRun = false, env = process.env, log = null } = input;
  const skipReason = sonarSkipReason({ dryRun, site, env });
  if (skipReason) {
    if (typeof log === "function") {
      log(`SonarQube gate skipped for ${site.name ?? site.slug ?? "site"}: ${skipReason}`);
    }
    return { status: "skipped", runUrl: null, dashboardUrl: null, conditions: [], reason: skipReason };
  }
  try {
    return await runSonarGateForSite({ ...input, site, env });
  } catch (err) {
    return {
      status: "unknown",
      runUrl: null,
      dashboardUrl: null,
      conditions: [],
      reason: `sonar gate error: ${cleanErrorMessage(err?.message ?? String(err), 500)}`
    };
  }
}
