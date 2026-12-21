import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { createFindingId, fingerprintFinding } from "./findings.js";
import { applyFix } from "./fixer.js";
import { gateFix } from "./gatekeeper.js";
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_MODEL_CALLS,
  DEFAULT_TIRION_TIMEOUT_MS,
  MAX_PAGES
} from "./config.js";
import { branchNameFor, pushBranch, targetDirFor } from "./git.js";
import { rememberRun } from "./memory.js";
import { applyModelUsage, createModelClient, isModelBudgetExceeded } from "./model.js";
import {
  buildReportData,
  buildSummaryPrompt,
  fallbackSummary,
  writeReports
} from "./reporter.js";
import { RunLog } from "./run-log.js";
import { createBrowserAuditor } from "./scout.js";
import { loadSites } from "./sites.js";
import { CheckpointStore, writeJsonAtomic } from "./store.js";
import { triageFindings } from "./triage.js";

const AGENT_TAGS = new Set(["scout", "triage", "fixer", "gatekeeper", "report"]);

function activePointerPath(rootDir) {
  return join(rootDir, ".nightlight", "active-run.json");
}

function readActiveRunId(rootDir) {
  const filePath = activePointerPath(rootDir);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return typeof parsed?.runId === "string" ? parsed.runId : null;
  } catch {
    return null;
  }
}

function writeActiveRun(rootDir, runId, at) {
  writeJsonAtomic(activePointerPath(rootDir), { runId, updatedAt: at });
}

function clearActiveRun(rootDir) {
  try {
    unlinkSync(activePointerPath(rootDir));
  } catch {
    // The pointer is already gone.
  }
}

function createRunId(rootDir, now) {
  const base = now.toISOString().replace(/[:.]/g, "-");
  let runId = base;
  let suffix = 2;
  while (existsSync(join(rootDir, "runs", runId))) {
    runId = `${base}-${suffix}`;
    suffix += 1;
  }
  return runId;
}

function createState({ runId, sites, options, now }) {
  const createdAt = now().toISOString();
  const runDate = createdAt.slice(0, 10);
  const siteMap = {};
  for (const site of sites) {
    siteMap[site.slug] = {
      ...site,
      branch: branchNameFor(site, runDate),
      phase: "pending",
      pages: {},
      findings: [],
      triageNote: null,
      pushError: null,
      pushed: false,
      error: null
    };
  }
  return {
    version: 1,
    runId,
    status: "running",
    dryRun: Boolean(options.dryRun),
    modelSpec: options.modelSpec ?? "echo",
    maxModelCalls: options.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS,
    createdAt,
    updatedAt: createdAt,
    startedAt: createdAt,
    finishedAt: null,
    stepCount: 0,
    modelCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    sitesConfig: sites,
    sites: siteMap,
    reportWritten: false,
    reportSummary: "",
    paused: null
  };
}

function openRun({ rootDir, runId, options, sitesPath, now }) {
  let targetRunId = runId;
  let resumed = false;
  if (!targetRunId) {
    const activeRunId = readActiveRunId(rootDir);
    if (activeRunId) {
      const activeStore = new CheckpointStore(join(rootDir, "runs", activeRunId, "checkpoint.json"));
      const activeState = activeStore.load();
      if (activeState && activeState.status !== "complete") {
        targetRunId = activeRunId;
        resumed = true;
      }
    }
  }
  if (!targetRunId) targetRunId = createRunId(rootDir, now());
  const runDir = join(rootDir, "runs", targetRunId);
  const store = new CheckpointStore(join(runDir, "checkpoint.json"));
  let state = store.load();
  if (state) {
    resumed = true;
  } else {
    const sites = loadSites(sitesPath);
    state = createState({ runId: targetRunId, sites, options, now });
    store.save(state);
    writeActiveRun(rootDir, targetRunId, now().toISOString());
  }
  const existingLastStep = RunLog.lastStep(join(runDir, "run.log"));
  const runLog = new RunLog({
    filePath: join(runDir, "run.log"),
    step: Math.max(state.stepCount ?? 0, existingLastStep),
    now
  });
  state.stepCount = runLog.step;
  if (state.status === "complete") {
    return { state, store, runLog, runDir, resumed, alreadyComplete: true };
  }
  state.status = "running";
  state.paused = null;
  state.maxModelCalls = options.maxModelCalls ?? state.maxModelCalls;
  state.updatedAt = now().toISOString();
  return { state, store, runLog, runDir, resumed, alreadyComplete: false };
}

function agentForActivity(activity) {
  const tag = String(activity).split(" ")[0];
  return AGENT_TAGS.has(tag) ? tag : "system";
}

function countStatuses(findings) {
  const counts = { fixed: 0, rejected: 0, blocked: 0, skipped: 0 };
  for (const finding of findings) {
    if (Object.hasOwn(counts, finding.status)) counts[finding.status] += 1;
  }
  return counts;
}

export async function runNightlight(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const rootDir = options.rootDir ?? process.cwd();
  const sitesPath = options.sitesPath ?? join(rootDir, "sites.json");
  const maxPages = options.maxPages ?? MAX_PAGES;
  const o = {
    dryRun: options.dryRun ?? false,
    modelSpec: options.modelSpec ?? "echo",
    maxModelCalls: options.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS
  };
  const { state, store, runLog, runDir, resumed, alreadyComplete } = openRun({
    rootDir,
    runId: options.runId ?? null,
    options: o,
    sitesPath,
    now
  });
  if (alreadyComplete) {
    return { status: "complete", runId: state.runId, reportDir: runDir, alreadyComplete: true };
  }
  const auditor = options.auditor ?? createBrowserAuditor({ maxPages });
  const tirionRunner = options.tirionRunner;
  const modelClient =
    options.modelClient ??
    createModelClient({
      modelSpec: state.modelSpec,
      maxCalls: state.maxModelCalls,
      used: state.modelCalls ?? 0,
      env
    });
  let currentActivity = "starting";

  const record = (agent, description) => {
    const entry = runLog.append({ agent, description });
    state.stepCount = entry.step;
    state.updatedAt = now().toISOString();
    store.save(state);
    return entry;
  };

  const askModel = async ({ agentName, instructions, input }) => {
    const result = await modelClient.ask({ agentName, instructions, input });
    if (result) applyModelUsage(state, result);
    return result;
  };

  const scoutSite = async (site) => {
    currentActivity = `scout ${site.name}`;
    let scan;
    try {
      scan = await auditor.scanSite(site);
    } catch (err) {
      site.error = err.message;
      site.phase = "scanned";
      record("scout", `scan failed for ${site.name}: ${err.message}`);
      return;
    }
    const findings = [];
    for (const page of scan.pages ?? []) {
      const pageFindings = page.findings ?? [];
      site.pages[page.url] = {
        score: page.score,
        initialScore: page.score,
        findings: pageFindings.map(fingerprintFinding)
      };
      for (const finding of pageFindings) {
        findings.push({
          ...finding,
          id: finding.id ?? createFindingId(site.slug, finding),
          status: "new"
        });
      }
    }
    site.findings = findings;
    site.phase = "scanned";
    record(
      "scout",
      `scanned ${Object.keys(site.pages).length} page(s) on ${site.name}: ${findings.length} finding(s)`
    );
  };

  const triageSite = async (site) => {
    currentActivity = `triage ${site.name}`;
    site.findings = triageFindings(site.findings);
    const queued = site.findings.filter((finding) => finding.status === "queued").length;
    const needsHuman = site.findings.filter((finding) => finding.status === "needs-human").length;
    if (!site.triageNote) {
      const ruleCounts = {};
      for (const finding of site.findings) {
        ruleCounts[finding.rule] = (ruleCounts[finding.rule] ?? 0) + 1;
      }
      const response = await askModel({
        agentName: "Triage",
        instructions:
          "You triage accessibility audit findings. Never ask questions. Reply with one short plain-text sentence describing the main risk.",
        input:
          `Site ${site.name}: ${queued} safely queued fixes and ${needsHuman} items needing human review. ` +
          `Rule counts: ${JSON.stringify(ruleCounts)}.`
      });
      const note = response?.text?.replace(/\s+/g, " ").trim();
      site.triageNote =
        note || `Deterministic rules queued ${queued} finding(s) and left ${needsHuman} for human review.`;
    }
    site.phase = "triaged";
    record(
      "triage",
      `ranked ${site.findings.length} finding(s) on ${site.name}: ${queued} queued, ${needsHuman} needs-human`
    );
  };

  const gateFinding = async (site, finding) => {
    const index = finding.fixIndex ?? 0;
    const total = finding.fixTotal ?? 0;
    currentActivity = `gatekeeper ${site.name} fix ${index} of ${total}`;
    const pageState = site.pages[finding.pageUrl] ?? { score: 100, findings: [] };
    let outcome;
    try {
      outcome = await gateFix({
        finding,
        pageState,
        recheck: () => auditor.recheckPage(site, finding.pageUrl),
        dir: targetDirFor(rootDir, site),
        dryRun: state.dryRun
      });
    } catch (err) {
      outcome = { kept: false, reason: `gatekeeper error: ${err.message}` };
    }
    if (outcome.kept) {
      finding.status = "fixed";
      finding.reason = null;
      site.pages[finding.pageUrl] = {
        ...pageState,
        score: outcome.score,
        findings: outcome.findings
      };
      record(
        "gatekeeper",
        `kept fix ${index} of ${total}: ${finding.rule} on ${finding.pageUrl} (score ${pageState.score} -> ${outcome.score})`
      );
      return;
    }
    finding.status = "rejected";
    finding.reason = outcome.reason;
    record(
      "gatekeeper",
      `rejected fix ${index} of ${total}: ${finding.rule} on ${finding.pageUrl}: ${finding.reason}`
    );
  };

  const fixSite = async (site) => {
    currentActivity = `fixer ${site.name}`;
    site.phase = "fixing";
    const queuedTotal = site.findings.filter((finding) => finding.status === "queued").length;
    if (queuedTotal === 0) {
      site.phase = "rechecked";
      record("fixer", `no queued fixes for ${site.name}`);
      return;
    }
    for (;;) {
      const finding = site.findings.find(
        (item) => item.status === "queued" || item.status === "awaiting-gate"
      );
      if (!finding) break;
      const index = finding.fixIndex ?? 0;
      const total = finding.fixTotal ?? queuedTotal;
      if (finding.status === "awaiting-gate") {
        await gateFinding(site, finding);
        continue;
      }
      if (state.dryRun) {
        finding.status = "skipped";
        finding.reason = "dry-run: skipped Tirion and push";
        record("fixer", `fix ${index} of ${total}: skipped ${finding.rule} on ${finding.pageUrl} (dry-run)`);
        continue;
      }
      currentActivity = `fixer ${site.name} fix ${index} of ${total}`;
      const result = await applyFix({
        rootDir,
        site,
        finding,
        branch: site.branch,
        tirionBin: options.tirionBin ?? (env.TIRION_BIN?.trim() || "tirion"),
        tirionTimeoutMs:
          options.tirionTimeoutMs ??
          (Number.isFinite(Number(env.TIRION_TIMEOUT_MS)) && Number(env.TIRION_TIMEOUT_MS) > 0
            ? Number(env.TIRION_TIMEOUT_MS)
            : DEFAULT_TIRION_TIMEOUT_MS),
        ...(tirionRunner ? { tirionRunner } : {})
      });
      if (!result.ok) {
        finding.status = result.status ?? "blocked";
        finding.reason = result.reason;
        finding.exitCode = result.exitCode ?? null;
        record(
          "fixer",
          `fix ${index} of ${total} blocked: ${finding.rule} on ${finding.pageUrl}: ${finding.reason}`
        );
        continue;
      }
      finding.status = "awaiting-gate";
      record(
        "fixer",
        `fix ${index} of ${total} applied by Tirion: ${finding.rule} on ${finding.pageUrl}`
      );
      await gateFinding(site, finding);
    }
    if (!state.dryRun && !site.pushed && site.findings.some((finding) => finding.status === "fixed")) {
      currentActivity = `push ${site.name}`;
      const pushed = pushBranch(targetDirFor(rootDir, site), site.branch);
      if (pushed.ok) {
        site.pushed = true;
        site.pushError = null;
      } else {
        site.pushError = pushed.reason;
      }
      record(
        "fixer",
        pushed.ok
          ? `pushed branch ${site.branch} for ${site.name}`
          : `push failed for ${site.name}: ${pushed.reason}`
      );
    }
    site.phase = "rechecked";
    const counts = countStatuses(site.findings);
    record(
      "fixer",
      `finished ${site.name}: ${counts.fixed} kept, ${counts.rejected} rejected, ${counts.blocked} blocked, ${counts.skipped} skipped`
    );
  };

  const writeRunReport = async () => {
    currentActivity = "report";
    const sites = Object.values(state.sites);
    if (!state.reportSummary) {
      const preview = buildReportData(state, { now: now() });
      const response = await askModel({
        agentName: "Reporter",
        instructions:
          "You write concise executive summaries for an overnight website audit. Never ask questions. Reply with two short sentences of plain text.",
        input: buildSummaryPrompt(preview)
      });
      const text = response?.text?.replace(/\s+/g, " ").trim();
      state.reportSummary = text || fallbackSummary(preview);
    }
    state.finishedAt = now().toISOString();
    const entry = runLog.append({
      agent: "report",
      description: `writing morning report for ${sites.length} site(s)`
    });
    state.stepCount = entry.step;
    state.updatedAt = now().toISOString();
    store.save(state);
    const data = buildReportData(state, { now: now() });
    writeReports(runDir, data);
    const memoryResult = await rememberRun({ rootDir, data });
    state.memoryStored = memoryResult.ok;
    state.memoryError = memoryResult.error;
    state.reportWritten = true;
    state.status = "complete";
    state.updatedAt = now().toISOString();
    store.save(state);
    clearActiveRun(rootDir);
  };

  if (options.heartbeatMs !== 0) {
    runLog.startHeartbeat({
      intervalMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
      describe: () => `heartbeat: ${currentActivity}`
    });
  }

  try {
    if (resumed) {
      record("system", `resumed run ${state.runId} from saved step ${state.stepCount}`);
    }
    for (const site of Object.values(state.sites)) {
      if (site.phase === "pending") await scoutSite(site);
      if (site.phase === "scanned") await triageSite(site);
      if (site.phase === "triaged" || site.phase === "fixing") await fixSite(site);
    }
    if (!state.reportWritten) await writeRunReport();
    return {
      status: "complete",
      runId: state.runId,
      reportDir: runDir,
      reportPath: join(runDir, "MORNING_REPORT.html")
    };
  } catch (err) {
    if (!isModelBudgetExceeded(err)) throw err;
    const message = err.message;
    const entry = runLog.append({
      agent: agentForActivity(currentActivity),
      description: `paused: ${message} at ${currentActivity}`
    });
    state.stepCount = entry.step;
    state.status = "paused";
    state.paused = {
      reason: "model-budget",
      message,
      at: currentActivity,
      atTime: now().toISOString(),
      modelCalls: state.modelCalls,
      maxModelCalls: state.maxModelCalls
    };
    state.updatedAt = now().toISOString();
    store.save(state);
    return {
      status: "paused",
      runId: state.runId,
      reportDir: runDir,
      paused: state.paused
    };
  } finally {
    runLog.stopHeartbeat();
    await auditor.close?.();
  }
}
