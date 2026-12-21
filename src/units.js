import { DEFAULT_TIRION_TIMEOUT_MS } from "./config.js";
import { createFindingId, fingerprintFinding } from "./findings.js";
import { applyFix } from "./fixer.js";
import { gateFix } from "./gatekeeper.js";
import { pushBranch, targetDirFor } from "./git.js";
import { rememberRun } from "./memory.js";
import { applyModelUsage } from "./model.js";
import { buildReportData, buildSummaryPrompt, fallbackSummary, writeReports } from "./reporter.js";
import { triageFindings } from "./triage.js";
import { truncate } from "./util.js";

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

function buildScannedPages(site, scan) {
  const pages = {};
  const findings = [];
  for (const page of scan.pages ?? []) {
    const pageFindings = page.findings ?? [];
    pages[page.url] = {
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
  return { pages, findings };
}

async function runScout(context, site) {
  let scan;
  try {
    scan = await context.auditor.scanSite(site);
  } catch (err) {
    site.error = err.message;
    site.phase = "scanned";
    return {
      pages: site.pages,
      findings: site.findings,
      error: err.message,
      summary: `scan failed for ${site.name}: ${err.message}`
    };
  }
  const { pages, findings } = buildScannedPages(site, scan);
  site.pages = pages;
  site.findings = findings;
  site.phase = "scanned";
  return {
    pages,
    findings,
    error: null,
    summary: `scanned ${Object.keys(pages).length} page(s) on ${site.name}: ${findings.length} finding(s)`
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

async function runTriage(context, site) {
  site.findings = triageFindings(site.findings);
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
    return {
      findingId: finding.id,
      status: result.status ?? "blocked",
      reason: result.reason,
      exitCode: result.exitCode ?? null,
      summary: `fix ${index} of ${total} blocked: ${finding.rule} on ${finding.pageUrl}: ${result.reason}`
    };
  }
  return {
    findingId: finding.id,
    status: "awaiting-gate",
    reason: null,
    summary: `fix ${index} of ${total} applied by Tirion: ${finding.rule} on ${finding.pageUrl}`
  };
}

function runFixerFinalize(context, site) {
  let pushSummary = null;
  let pushed = site.pushed;
  let pushError = site.pushError;
  if (
    !context.state.dryRun &&
    !site.pushed &&
    site.findings.some((finding) => finding.status === "fixed")
  ) {
    const result = pushBranch(targetDirFor(context.rootDir, site), site.branch);
    pushed = result.ok;
    pushError = result.ok ? null : result.reason;
    pushSummary = result.ok
      ? `pushed branch ${site.branch} for ${site.name}`
      : `push failed for ${site.name}: ${result.reason}`;
  }
  const hadQueued = site.findings.some((finding) => finding.fixIndex !== undefined);
  const counts = countStatuses(site.findings);
  const finished = hadQueued
    ? `finished ${site.name}: ${counts.fixed} kept, ${counts.rejected} rejected, ${counts.blocked} blocked, ${counts.skipped} skipped`
    : `no queued fixes for ${site.name}`;
  site.phase = "rechecked";
  return {
    finalize: true,
    pushed,
    pushError,
    summary: pushSummary ? `${pushSummary}; ${finished}` : finished
  };
}

function runFixer(context, meta, site) {
  if (meta.phase === "finalize") return runFixerFinalize(context, site);
  return runFixerApply(context, meta, site, requireFinding(site, meta));
}

async function runGatekeeper(context, meta, site) {
  const finding = requireFinding(site, meta);
  const index = finding.fixIndex ?? 0;
  const total = finding.fixTotal ?? 0;
  const pageState = site.pages[finding.pageUrl] ?? { score: 100, findings: [] };
  let outcome;
  try {
    outcome = await gateFix({
      finding,
      pageState,
      recheck: () => context.auditor.recheckPage(site, finding.pageUrl),
      dir: targetDirFor(context.rootDir, site),
      dryRun: context.state.dryRun
    });
  } catch (err) {
    outcome = { kept: false, reason: `gatekeeper error: ${err.message}` };
  }
  if (outcome.kept) {
    return {
      findingId: finding.id,
      kept: true,
      reason: null,
      score: outcome.score,
      findings: outcome.findings,
      summary: `kept fix ${index} of ${total}: ${finding.rule} on ${finding.pageUrl} (score ${pageState.score} -> ${outcome.score})`
    };
  }
  return {
    findingId: finding.id,
    kept: false,
    reason: outcome.reason,
    summary: `rejected fix ${index} of ${total}: ${finding.rule} on ${finding.pageUrl}: ${outcome.reason}`
  };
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
  const data = buildReportData(state, { now: context.now() });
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
    runLog: options.runLog
  };
  context.askModel = (request) => askModelWithBudget(context, request);
  return context;
}
