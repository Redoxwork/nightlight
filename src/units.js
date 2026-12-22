import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_MAX_TIRION_CALLS, DEFAULT_TIRION_TIMEOUT_MS } from "./config.js";
import { createFindingId, fingerprintFinding, fixCounts, mapFindingUrls } from "./findings.js";
import { applyFix, buildPullRequestDescription, buildPullRequestTitle } from "./fixer.js";
import { gateFix, gateSubdirFix } from "./gatekeeper.js";
import {
  exportSubdirFromRef,
  ghCliExists,
  resolveExistingBranch,
  openPullRequest,
  pushBranch,
  targetDirFor
} from "./git.js";
import { liveUrlForLocalPage, localUrlForPage, startStaticServer } from "./local-site.js";
import { rememberRun } from "./memory.js";
import { applyModelUsage } from "./model.js";
import { fixKeyFor, loadRegressionWatch, markRegressions, recordKeptFix, saveRegressionWatch } from "./regression-watch.js";
import {
  clearFindingAttempts,
  recordFindingAttempt,
  retryDecisionFor
} from "./retry-limits.js";
import {
  buildReportData,
  buildSummaryPrompt,
  fallbackSummary,
  loadNightSummary,
  mergeCycleIntoNightSummary,
  nightSummaryToReportData,
  saveNightSummary,
  writeReports
} from "./reporter.js";
import { runSonarGate, sonarConditionsText } from "./sonar-gate.js";
import { triageFindings } from "./triage.js";
import { cleanErrorMessage, stripTrailingSlashes, truncate } from "./util.js";

function numberOrFallback(raw, fallback) {
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function tirionTimeoutFor(context) {
  return (
    context.options.tirionTimeoutMs ??
    numberOrFallback(context.env.TIRION_TIMEOUT_MS, DEFAULT_TIRION_TIMEOUT_MS)
  );
}

function mergedEnv(env = {}) {
  return { ...process.env, ...env };
}

function countStatuses(findings) {
  const counts = { fixed: 0, rejected: 0, blocked: 0, skipped: 0 };
  for (const finding of findings) {
    if (Object.hasOwn(counts, finding.status)) counts[finding.status] += 1;
  }
  return counts;
}

function requireSite(context, meta) {
  const site = context.state.sites[meta.siteSlug];
  if (!site) throw new Error(`unknown site ${meta.siteSlug} in Omega step ${meta.step}`);
  return site;
}

function requireFinding(site, meta) {
  const finding = site.findings.find((item) => item.id === meta.findingId);
  if (!finding) throw new Error(`unknown finding ${meta.findingId} in Omega step ${meta.step}`);
  return finding;
}

function failedPageState(error) {
  return { score: null, initialScore: null, failed: true, error, findings: [] };
}

function buildScannedPages(site, scan) {
  const pages = {};
  const findings = [];
  for (const page of scan.pages ?? []) {
    const pageFindings = page.findings ?? [];
    const failed = Boolean(page.failed || page.error);
    pages[page.url] = failed
      ? failedPageState(page.error ?? "scan failed")
      : {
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
  for (const failed of scan.failedPages ?? []) {
    pages[failed.url] = failedPageState(failed.error ?? "scan failed");
  }
  return { pages, findings };
}

function mapBranchScan(site, scan, serverUrl) {
  const mapUrl = (url) => (typeof url === "string" ? liveUrlForLocalPage(serverUrl, site.url, url) : url);
  return {
    ...scan,
    pages: (scan.pages ?? []).map((page) => ({
      ...page,
      url: mapUrl(page.url),
      findings: (page.findings ?? []).map((finding) => mapFindingUrls(site, finding, mapUrl))
    })),
    failedPages: (scan.failedPages ?? []).map((page) => ({ ...page, url: mapUrl(page.url) }))
  };
}

export function siteBasePath(siteUrl) {
  return stripTrailingSlashes(new URL(siteUrl).pathname) || "/";
}

async function recheckLocalTarget(context, site, pageUrl) {
  const dir = targetDirFor(context.rootDir, site);
  const root = site.subdir ? join(dir, site.subdir) : dir;
  if (!existsSync(root)) throw new Error(`local site copy not found at ${root}`);
  const basePath = siteBasePath(site.url);
  const server = await startStaticServer({ root, basePath });
  try {
    const localUrl = localUrlForPage(server.url, site.url, pageUrl);
    const localSite = { ...site, url: localUrl, localCopy: true };
    const result = await context.auditor.recheckPage(localSite, localUrl);
    const mapUrl = (url) => (typeof url === "string" ? liveUrlForLocalPage(server.url, site.url, url) : url);
    const mapped = {
      ...result,
      url: mapUrl(result.url),
      findings: (result.findings ?? []).map((finding) => mapFindingUrls(site, finding, mapUrl))
    };
    if (result.checks) {
      Object.defineProperty(mapped, "checks", { value: result.checks, enumerable: false });
    }
    return mapped;
  } finally {
    await server.close();
  }
}

function branchAuditDir(context, site) {
  if ((site.mode ?? "fix") !== "fix" || !site.subdir) return null;
  const dir = targetDirFor(context.rootDir, site);
  if (!existsSync(join(dir, ".git"))) return null;
  const branch = resolveExistingBranch(dir, site.branch, `nightlight/${site.slug}-`);
  if (!branch) return null;
  site.branch = branch;
  return dir;
}

async function scanSiteFor(context, site, dir) {
  if (!dir) {
    context.runLog.append({ agent: "scout", description: "audited live site" });
    return context.auditor.scanSite(site);
  }
  const exportDir = mkdtempSync(join(tmpdir(), "nightlight-branch-audit-"));
  let server = null;
  try {
    const exported = exportSubdirFromRef({
      dir,
      subdir: site.subdir,
      destDir: exportDir,
      ref: site.branch
    });
    if (!exported.ok) throw new Error(`branch audit export failed: ${exported.reason}`);
    const basePath = siteBasePath(site.url);
    server = await startStaticServer({ root: exportDir, basePath });
    const localSite = { ...site, url: localUrlForPage(server.url, site.url, site.url), localCopy: true };
    context.runLog.append({
      agent: "scout",
      description: `audited fix branch ${site.branch} locally`
    });
    const scan = await context.auditor.scanSite(localSite);
    return mapBranchScan(site, scan, server.url);
  } finally {
    if (server) await server.close();
    rmSync(exportDir, { recursive: true, force: true });
  }
}

async function runScout(context, site) {
  let scan;
  try {
    scan = await scanSiteFor(context, site, branchAuditDir(context, site));
  } catch (err) {
    const pages = { [site.url]: failedPageState(err.message) };
    site.error = err.message;
    site.pages = pages;
    site.findings = [];
    site.phase = "scanned";
    return {
      pages,
      findings: [],
      error: err.message,
      branch: site.branch,
      summary: `scan failed for ${site.name}: ${err.message}`
    };
  }
  const { pages, findings } = buildScannedPages(site, scan);
  const watch = loadRegressionWatch(context.rootDir);
  const regressionCount = markRegressions(site, findings, watch);
  site.pages = pages;
  site.findings = findings;
  site.phase = "scanned";
  const regressionNote = regressionCount > 0 ? `; ${regressionCount} regression(s) detected` : "";
  return {
    pages,
    findings,
    error: null,
    branch: site.branch,
    summary: `scanned ${Object.keys(pages).length} page(s) on ${site.name}: ${findings.length} finding(s)${regressionNote}`
  };
}

async function triageNoteFor(context, site, queued, needsHuman) {
  const ruleCounts = {};
  for (const finding of site.findings) {
    ruleCounts[finding.rule] = (ruleCounts[finding.rule] ?? 0) + 1;
  }
  const response = await context.askModel({
    agentName: "Triage",
    instructions:
      "You triage accessibility audit findings. Never ask questions. Reply with one short plain-text sentence describing the main risk.",
    input:
      `Site ${site.name}: ${queued} safely queued fixes and ${needsHuman} items needing human review. ` +
      `Rule counts: ${JSON.stringify(ruleCounts)}.`
  });
  const note = response.text?.replace(/\s+/g, " ").trim();
  return {
    note: note || `Deterministic rules queued ${queued} finding(s) and left ${needsHuman} for human review.`,
    modelUsage: response.modelUsage
  };
}

function reindexQueuedFindings(findings) {
  const queued = findings.filter((finding) => finding.status === "queued");
  queued.forEach((finding, index) => {
    finding.fixIndex = index + 1;
    finding.fixTotal = queued.length;
  });
}

function applyRetryLimits(context, site) {
  for (const finding of site.findings) {
    if (finding.status !== "queued") continue;
    const decision = retryDecisionFor({
      runDir: context.runDir,
      runId: context.state.runId,
      site,
      finding,
      now: context.now
    });
    if (decision.allowed) continue;
    finding.status = "needs-human";
    finding.reason = decision.reason;
    finding.triageReason = decision.reason;
    finding.gaveUp = true;
    finding.attempts = decision.attempts;
    delete finding.fixIndex;
    delete finding.fixTotal;
  }
}

async function runTriage(context, site) {
  site.findings = triageFindings(site.findings);
  const recoveredKept = new Set(context.state.recoveredKeptKeys ?? []);
  if (recoveredKept.size > 0) {
    for (const finding of site.findings) {
      if (finding.status !== "queued") continue;
      if (!recoveredKept.has(fixKeyFor(site.slug, finding))) continue;
      finding.status = "fixed";
      finding.reason = "already fixed by an earlier fix";
      finding.triageReason = "already fixed by an earlier fix";
      delete finding.fixIndex;
      delete finding.fixTotal;
    }
  }
  if ((site.mode ?? "fix") === "audit-only") {
    for (const finding of site.findings) {
      if (finding.status !== "queued") continue;
      finding.status = "needs-human";
      finding.triageReason = `audit-only site: ${finding.triageReason ?? "reported, never fixed"}`;
      delete finding.fixIndex;
      delete finding.fixTotal;
    }
  }
  applyRetryLimits(context, site);
  reindexQueuedFindings(site.findings);
  const queued = site.findings.filter((finding) => finding.status === "queued").length;
  const needsHuman = site.findings.filter((finding) => finding.status === "needs-human").length;
  let modelUsage = null;
  if (!site.triageNote) {
    const result = await triageNoteFor(context, site, queued, needsHuman);
    site.triageNote = result.note;
    modelUsage = result.modelUsage;
  }
  site.phase = "triaged";
  return {
    findings: site.findings,
    triageNote: site.triageNote,
    modelUsage,
    summary: `ranked ${site.findings.length} finding(s) on ${site.name}: ${queued} queued, ${needsHuman} needs-human`
  };
}

async function runFixerApply(context, meta, site, finding) {
  const index = finding.fixIndex ?? 0;
  const total = finding.fixTotal ?? 0;
  if (context.state.dryRun) {
    const reason = "dry-run: skipped Tirion and push";
    return {
      findingId: finding.id,
      status: "skipped",
      reason,
      summary: `fix ${index} of ${total}: skipped ${finding.rule} on ${finding.pageUrl} (dry-run)`
    };
  }
  const earlierFix = site.findings.find(
    (item) => item.id !== finding.id && item.pageUrl === finding.pageUrl && item.status === "fixed"
  );
  if (earlierFix) {
    let stillPresent;
    try {
      const recheck = await recheckLocalTarget(context, site, finding.pageUrl);
      const checkUnavailable = finding.source === "link-check" && recheck?.checks?.linkCheck === false;
      const fingerprints = (recheck?.findings ?? []).map(fingerprintFinding);
      stillPresent = checkUnavailable || fingerprints.includes(fingerprintFinding(finding));
    } catch {
      // The local check could not run, so this finding is not known to be fixed.
      stillPresent = true;
    }
    if (!stillPresent) {
      return {
        findingId: finding.id,
        status: "fixed",
        reason: "already fixed by an earlier fix",
        alreadyFixed: true,
        solvedBy: earlierFix.solvedBy ?? earlierFix.id,
        summary: `fix ${index} of ${total}: already fixed by an earlier fix: ${finding.rule} on ${finding.pageUrl}`
      };
    }
  }
  const retryDecision = retryDecisionFor({
    runDir: context.runDir,
    runId: context.state.runId,
    site,
    finding,
    now: context.now
  });
  if (!retryDecision.allowed) {
    return {
      findingId: finding.id,
      status: "needs-human",
      reason: retryDecision.reason,
      triageReason: retryDecision.reason,
      attempts: retryDecision.attempts,
      gaveUp: true,
      gaveUpReason: retryDecision.reason,
      summary: `fix ${index} of ${total} ${retryDecision.reason}: ${finding.rule} on ${finding.pageUrl}`
    };
  }
  const maxTirionCalls = context.state.maxTirionCalls ?? DEFAULT_MAX_TIRION_CALLS;
  const tirionCalls = context.state.tirionCalls ?? 0;
  if (maxTirionCalls <= 0 || tirionCalls >= maxTirionCalls) {
    return {
      findingId: finding.id,
      status: "deferred",
      reason: "Tirion budget reached",
      summary: `fix ${index} of ${total} deferred: Tirion budget reached: ${finding.rule} on ${finding.pageUrl}`
    };
  }
  const result = await applyFix({
    rootDir: context.rootDir,
    site,
    finding,
    branch: site.branch,
    tirionBin: context.options.tirionBin ?? (context.env.TIRION_BIN?.trim() || "tirion"),
    tirionTimeoutMs: tirionTimeoutFor(context),
    ...(context.options.tirionRunner ? { tirionRunner: context.options.tirionRunner } : {})
  });
  if (!result.ok) {
    const outcome = result.status ?? "blocked";
    const attempt =
      outcome === "blocked"
        ? recordFindingAttempt({
            runDir: context.runDir,
            runId: context.state.runId,
            site,
            finding,
            outcome: "blocked",
            reason: result.reason,
            now: context.now
          })
        : null;
    if (attempt?.gaveUp) {
      return {
        findingId: finding.id,
        status: "needs-human",
        reason: attempt.gaveUpReason,
        triageReason: attempt.gaveUpReason,
        attempts: attempt.attempts,
        gaveUp: true,
        gaveUpReason: attempt.gaveUpReason,
        exitCode: result.exitCode ?? null,
        tirionCall: result.tirionCalled === true,
        summary: `fix ${index} of ${total} ${attempt.gaveUpReason}: ${finding.rule} on ${finding.pageUrl}`
      };
    }
    return {
      findingId: finding.id,
      status: outcome,
      reason: result.reason,
      ...(attempt ? { attempts: attempt.attempts } : {}),
      exitCode: result.exitCode ?? null,
      tirionCall: result.tirionCalled === true,
      summary: `fix ${index} of ${total} blocked: ${result.reason}: ${finding.rule} on ${finding.pageUrl}`
    };
  }
  return {
    findingId: finding.id,
    status: "awaiting-gate",
    reason: null,
    tirionCall: result.tirionCalled === true,
    summary: `fix ${index} of ${total} applied by Tirion: ${finding.rule} on ${finding.pageUrl}`
  };
}

function keptFindingsForBranch(context, site, currentKept) {
  const seen = new Set();
  const merged = [];
  const add = (finding) => {
    if (!finding) return;
    const key = `${finding.pageUrl ?? ""}|${fingerprintFinding(finding)}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(finding);
  };
  const night = context.runDir ? loadNightSummary(context.runDir) : null;
  for (const entry of [...(night?.kept ?? []), ...(night?.alreadyFixed ?? [])]) {
    if (entry.siteSlug !== site.slug) continue;
    if (entry.branch && site.branch && entry.branch !== site.branch) continue;
    add(entry);
  }
  for (const finding of currentKept) add(finding);
  return merged;
}

function needsHumanFindingsForBranch(context, site) {
  const seen = new Set();
  const merged = [];
  const add = (finding) => {
    if (!finding) return;
    const key = `${finding.pageUrl ?? ""}|${finding.rule ?? ""}|${fingerprintFinding(finding)}`;
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(finding);
  };
  const night = context.runDir ? loadNightSummary(context.runDir) : null;
  for (const entry of night?.needsHuman ?? []) {
    if (entry.siteSlug !== site.slug) continue;
    if (entry.branch && site.branch && entry.branch !== site.branch) continue;
    add(entry);
  }
  for (const finding of site.findings ?? []) {
    if (finding.status === "needs-human") add(finding);
  }
  return merged;
}

function openSitePullRequest(context, site, keptFindings, pushed) {
  const fixMode = (site.mode ?? "fix") === "fix";
  if (context.state.dryRun || !fixMode || !pushed || keptFindings.length === 0) {
    return { prUrl: site.prUrl ?? null, prError: site.prError ?? null, summary: null };
  }
  const token = String(context.env?.GH_TOKEN ?? "").trim();
  if (!token) return { prUrl: site.prUrl ?? null, prError: site.prError ?? null, summary: null };
  const env = mergedEnv(context.env);
  if (!ghCliExists(env)) {
    return {
      prUrl: site.prUrl ?? null,
      prError: site.prError ?? null,
      summary: `GH_TOKEN is set but gh CLI is missing; skipped pull request for ${site.name}`
    };
  }
  const allKept = keptFindingsForBranch(context, site, keptFindings);
  const allNeedsHuman = needsHumanFindingsForBranch(context, site);
  const title = buildPullRequestTitle(site, allKept);
  const body = buildPullRequestDescription(site, allKept, allNeedsHuman);
  let result;
  try {
    result = openPullRequest({
      dir: targetDirFor(context.rootDir, site),
      branch: site.branch,
      title,
      body,
      env,
      ...(context.options?.prRetryDelayMs !== undefined ? { retryDelayMs: context.options.prRetryDelayMs } : {})
    });
  } catch (err) {
    result = { ok: false, reason: cleanErrorMessage(err?.message ?? String(err), 500), url: null };
  }
  if (!result.ok) {
    const reason = result.reason || "unknown error";
    const prError = `pull request not opened: ${reason}`;
    try {
      context.runLog.append({ agent: "fixer", description: reason, maxChars: 500 });
      context.runLog.append({ agent: "fixer", description: prError });
    } catch {
      // Logging the pull request error must never fail the run.
    }
    return {
      prUrl: site.prUrl ?? null,
      prError,
      summary: prError
    };
  }
  return {
    prUrl: result.url ?? site.prUrl ?? null,
    prError: null,
    summary: `opened pull request for ${site.name}${result.url ? `: ${result.url}` : ""}`
  };
}

function runFixerFinalize(context, site) {
  let pushSummary = null;
  let pushed = site.pushed;
  let pushError = site.pushError;
  const fixedFindings = site.findings.filter((finding) => finding.status === "fixed");
  const fixMode = (site.mode ?? "fix") === "fix";
  if (!context.state.dryRun && fixMode && !site.pushed && fixedFindings.length > 0) {
    const result = pushBranch(targetDirFor(context.rootDir, site), site.branch);
    pushed = result.ok;
    pushError = result.ok ? null : result.reason;
    pushSummary = result.ok
      ? `pushed branch ${site.branch} for ${site.name}`
      : `push failed for ${site.name}: ${result.reason}`;
  }
  const pr = openSitePullRequest(context, site, fixedFindings, pushed);
  const hadQueued = site.findings.some((finding) => finding.fixIndex !== undefined);
  const counts = countStatuses(site.findings);
  const totals = fixCounts(fixedFindings);
  const finished = hadQueued
    ? `finished ${site.name}: ${totals.label}, ${counts.rejected} rejected, ${counts.blocked} blocked, ${counts.skipped} skipped`
    : `no queued fixes for ${site.name}`;
  site.phase = "rechecked";
  const parts = [pushSummary, pr.summary, finished].filter(Boolean);
  return {
    finalize: true,
    pushed,
    pushError,
    prUrl: pr.prUrl,
    prError: pr.prError,
    summary: parts.join("; ")
  };
}

function runFixer(context, meta, site) {
  if (meta.phase === "finalize") return runFixerFinalize(context, site);
  return runFixerApply(context, meta, site, requireFinding(site, meta));
}

function settleOtherQueuedFindings(site, finding, afterFindings, { linkCheckAvailable = true } = {}) {
  const after = new Set(afterFindings ?? []);
  return (site.findings ?? [])
    .filter(
      (other) =>
        other.id !== finding.id &&
        other.pageUrl === finding.pageUrl &&
        other.status === "queued" &&
        (linkCheckAvailable || other.source !== "link-check") &&
        !after.has(fingerprintFinding(other))
    )
    .map((other) => ({
      findingId: other.id,
      reason: "already fixed by an earlier fix",
      solvedBy: finding.id
    }));
}

async function runGatekeeper(context, meta, site) {
  const finding = requireFinding(site, meta);
  const index = finding.fixIndex ?? 0;
  const total = finding.fixTotal ?? 0;
  const pageState = site.pages[finding.pageUrl] ?? { score: 100, findings: [] };
  let outcome;
  try {
    const dir = targetDirFor(context.rootDir, site);
    if (site.subdir) {
      outcome = await gateSubdirFix({
        site,
        finding,
        dir,
        dryRun: context.state.dryRun,
        recheckPage: (url, localSite) => context.auditor.recheckPage(localSite ?? site, url)
      });
    } else {
      outcome = await gateFix({
        finding,
        pageState,
        recheck: () => context.auditor.recheckPage(site, finding.pageUrl),
        dir,
        dryRun: context.state.dryRun
      });
    }
  } catch (err) {
    outcome = { kept: false, reason: `gatekeeper error: ${err.message}` };
  }
  if (outcome.kept) {
    clearFindingAttempts({ runDir: context.runDir, site, finding });
    const watch = loadRegressionWatch(context.rootDir);
    recordKeptFix(watch, site, finding, context.now().toISOString());
    saveRegressionWatch(context.rootDir, watch);
    const settled = settleOtherQueuedFindings(site, finding, outcome.findings, {
      linkCheckAvailable: outcome.linkCheckAvailable !== false
    });
    if (settled.length > 0) {
      try {
        const noun = settled.length === 1 ? "finding" : "findings";
        context.runLog.append({
          agent: "gatekeeper",
          description: `1 fix solved ${settled.length} ${noun} on ${finding.pageUrl}`,
          maxChars: 400
        });
      } catch {
        // Logging the settlement must never fail the run.
      }
    }
    const settledNote =
      settled.length > 0
        ? `; ${settled.length} ${settled.length === 1 ? "finding" : "findings"} already fixed by an earlier fix`
        : "";
    return {
      findingId: finding.id,
      kept: true,
      codeFix: true,
      solvedBy: finding.id,
      reason: null,
      score: outcome.score,
      findings: outcome.findings,
      settled,
      summary: `kept fix ${index} of ${total}: ${finding.rule} on ${finding.pageUrl} (score ${pageState.score} -> ${outcome.score})${settledNote}`
    };
  }
  const attempt = recordFindingAttempt({
    runDir: context.runDir,
    runId: context.state.runId,
    site,
    finding,
    outcome: "rejected",
    reason: outcome.reason,
    now: context.now
  });
  if (attempt.gaveUp) {
    return {
      findingId: finding.id,
      status: "needs-human",
      kept: false,
      reason: attempt.gaveUpReason,
      triageReason: attempt.gaveUpReason,
      attempts: attempt.attempts,
      gaveUp: true,
      gaveUpReason: attempt.gaveUpReason,
      summary: `rejected fix ${index} of ${total} ${attempt.gaveUpReason}: ${finding.rule} on ${finding.pageUrl}`
    };
  }
  return {
    findingId: finding.id,
    kept: false,
    reason: outcome.reason,
    attempts: attempt.attempts,
    summary: `rejected fix ${index} of ${total}: ${finding.rule} on ${finding.pageUrl}: ${outcome.reason}`
  };
}

function sonarPollOption(context) {
  const options = context.options ?? {};
  return options.sonarPollMs ?? options.sonarPollIntervalMs ?? options.pollIntervalMs;
}

function sonarTimeoutOption(context) {
  const options = context.options ?? {};
  return options.sonarGateTimeoutMinutes ?? options.sonarTimeoutMinutes ?? options.timeoutMinutes;
}

function sonarSummaryFor(site, result) {
  if (result.status === "passed") {
    return `SonarQube gate passed for ${site.name}${result.dashboardUrl ? `: ${result.dashboardUrl}` : ""}`;
  }
  if (result.status === "failed") {
    return `SonarQube gate failed for ${site.name}: ${sonarConditionsText(result.conditions)}`;
  }
  if (result.status === "skipped") return `SonarQube gate skipped for ${site.name}: ${result.reason}`;
  return `SonarQube gate unknown for ${site.name}: ${result.reason ?? "unknown reason"}`;
}

async function runSonar(context, site) {
  const options = context.options ?? {};
  const fetchImpl = options.fetchImpl ?? options.fetch ?? options.sonarFetch;
  const sleep = options.sleep;
  const log = (description) => {
    try {
      context.runLog.append({ agent: "gatekeeper", description, maxChars: 400 });
    } catch {
      // Logging must never fail the sonar step.
    }
  };
  let result;
  try {
    result = await runSonarGate({
      site,
      rootDir: context.rootDir,
      dir: targetDirFor(context.rootDir, site),
      branch: site.branch,
      dryRun: Boolean(context.state.dryRun),
      env: mergedEnv(context.env),
      now: context.now,
      ...(typeof sleep === "function" ? { sleep } : {}),
      ...(fetchImpl ? { fetchImpl } : {}),
      pollIntervalMs: sonarPollOption(context),
      timeoutMinutes: sonarTimeoutOption(context),
      log
    });
  } catch (err) {
    result = {
      status: "unknown",
      runUrl: null,
      dashboardUrl: null,
      conditions: [],
      reason: `sonar gate error: ${cleanErrorMessage(err?.message ?? String(err), 500)}`
    };
  }
  if (result.status !== "skipped") log(sonarSummaryFor(site, result));
  return { ...result, summary: sonarSummaryFor(site, result) };
}

async function reportSummaryFor(context, state) {
  if (state.reportSummary) return { reportSummary: state.reportSummary, modelUsage: null };
  const preview = buildReportData(state, { now: context.now() });
  const response = await context.askModel({
    agentName: "Reporter",
    instructions:
      "You write concise executive summaries for an overnight website audit. Never ask questions. Reply with two short sentences of plain text.",
    input: buildSummaryPrompt(preview)
  });
  const text = response.text?.replace(/\s+/g, " ").trim();
  return {
    reportSummary: text || fallbackSummary(preview),
    modelUsage: response.modelUsage
  };
}

async function runReport(context, state) {
  const summary = await reportSummaryFor(context, state);
  state.reportSummary = summary.reportSummary;
  state.finishedAt = context.now().toISOString();
  state.status = "complete";
  state.stepCount = context.runLog.step;
  const watch = loadRegressionWatch(context.rootDir);
  for (const site of Object.values(state.sites ?? {})) {
    for (const finding of site.findings ?? []) {
      if (finding.status === "fixed") recordKeptFix(watch, site, finding, context.now().toISOString());
    }
  }
  saveRegressionWatch(context.rootDir, watch);
  const existingNight = loadNightSummary(context.runDir);
  const night = mergeCycleIntoNightSummary(existingNight, state, {
    runId: context.nightRunId ?? context.options?.nightRunId ?? state.runId,
    cycleNumber: context.cycleNumber ?? context.options?.cycleNumber ?? 1,
    cycleId: state.runId,
    cycleStartedAt: context.cycleStartedAt ?? context.options?.cycleStartedAt,
    now: context.now()
  });
  let data = nightSummaryToReportData(night);
  if (night.cycles.length > 1 || !night.summary) {
    night.summary = fallbackSummary(data);
    data = { ...data, summary: night.summary };
  }
  saveNightSummary(context.runDir, night);
  writeReports(context.runDir, data);
  const memoryResult = await rememberRun({ rootDir: context.rootDir, data });
  const siteCount = Object.keys(state.sites).length;
  return {
    reportSummary: state.reportSummary,
    finishedAt: state.finishedAt,
    memoryStored: memoryResult.ok,
    memoryError: memoryResult.error,
    modelUsage: summary.modelUsage,
    summary: `wrote morning report for ${siteCount} site(s): ${truncate(state.reportSummary, 140)}`
  };
}

export async function executeCrewUnit(context, meta) {
  if (meta.step === "report") return runReport(context, context.state);
  const site = requireSite(context, meta);
  if (meta.step === "scout") return runScout(context, site);
  if (meta.step === "triage") return runTriage(context, site);
  if (meta.step === "fixer") return runFixer(context, meta, site);
  if (meta.step === "gatekeeper") return runGatekeeper(context, meta, site);
  if (meta.step === "sonar") return runSonar(context, site);
  throw new Error(`unknown Omega crew step ${meta.step}`);
}

async function askModelWithBudget(context, request) {
  const response = await context.modelClient.ask(request);
  if (!response) return { text: null, modelUsage: null, error: null };
  const modelUsage = {
    calls: response.calls ?? 0,
    usage: response.usage ?? {}
  };
  applyModelUsage(context.state, modelUsage);
  return {
    text: response.text ?? null,
    modelUsage,
    error: response.error ?? null
  };
}

export function createCrewUnitContext(options) {
  const context = {
    rootDir: options.rootDir,
    runDir: options.runDir,
    env: options.env,
    options: options.options,
    now: options.now,
    state: options.state,
    auditor: options.auditor,
    modelClient: options.modelClient,
    runLog: options.runLog,
    nightRunId: options.nightRunId ?? null,
    cycleNumber: options.cycleNumber ?? null,
    cycleStartedAt: options.cycleStartedAt ?? null
  };
  context.askModel = (request) => askModelWithBudget(context, request);
  return context;
}
