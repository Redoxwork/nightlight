import { DEFAULT_MAX_TIRION_CALLS } from "./config.js";
import { branchNameFor } from "./git.js";
import { applyModelUsage } from "./model.js";
import { sonarConditionsText } from "./sonar-gate.js";

export function nightlightMeta(record) {
  const meta = record?.metadata?.nightlight;
  return meta && typeof meta === "object" ? meta : null;
}

export function buildRunConfig(state) {
  return {
    dryRun: Boolean(state.dryRun),
    modelSpec: state.modelSpec ?? "echo",
    maxModelCalls: state.maxModelCalls,
    maxTirionCalls: state.maxTirionCalls,
    createdAt: state.createdAt,
    startedAt: state.startedAt ?? state.createdAt,
    ...(state.recoveredKeptKeys?.length ? { recoveredKeptKeys: state.recoveredKeptKeys } : {}),
    sites: state.sitesConfig
  };
}

function siteDefaults(site, createdAt) {
  return {
    ...site,
    branch: branchNameFor(site, createdAt.slice(0, 10)),
    phase: "pending",
    pages: {},
    findings: [],
    triageNote: null,
    pushed: false,
    pushError: null,
    prUrl: null,
    prError: null,
    sonar: null,
    error: null
  };
}

export function createInitialState({ runId, sites, options, createdAt }) {
  const startedAt = options.startedAt ?? createdAt;
  const siteMap = {};
  for (const site of sites) siteMap[site.slug] = siteDefaults(site, startedAt);
  return {
    runId,
    status: "running",
    dryRun: Boolean(options.dryRun),
    modelSpec: options.modelSpec ?? "echo",
    maxModelCalls: options.maxModelCalls,
    maxTirionCalls: options.maxTirionCalls ?? DEFAULT_MAX_TIRION_CALLS,
    createdAt,
    updatedAt: createdAt,
    startedAt,
    finishedAt: null,
    stepCount: 0,
    modelCalls: 0,
    tirionCalls: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
    recoveredKeptKeys: Array.isArray(options.recoveredKeptKeys) ? [...options.recoveredKeptKeys] : [],
    sitesConfig: sites,
    sites: siteMap,
    reportWritten: false,
    reportSummary: "",
    paused: null
  };
}

function applyScoutResult(site, result) {
  site.error = result.error ?? null;
  site.pages = result.pages ?? {};
  site.findings = result.findings ?? [];
  if (result.branch) site.branch = result.branch;
  site.phase = "scanned";
}

function applyTriageResult(site, result) {
  site.findings = result.findings ?? site.findings;
  site.triageNote = result.triageNote ?? site.triageNote;
  site.phase = "triaged";
}

function applyAttemptResult(finding, result) {
  if (Number.isInteger(result.attempts)) finding.attempts = result.attempts;
  if (result.gaveUp === true) finding.gaveUp = true;
  if (typeof result.gaveUpReason === "string") finding.gaveUpReason = result.gaveUpReason;
  if (typeof result.triageReason === "string") finding.triageReason = result.triageReason;
}

function applyFixerResult(site, result) {
  if (result.finalize) {
    site.pushed = Boolean(result.pushed);
    site.pushError = result.pushError ?? null;
    site.prUrl = result.prUrl ?? site.prUrl ?? null;
    site.prError = result.prError ?? null;
    site.phase = "rechecked";
    return;
  }
  const finding = site.findings.find((item) => item.id === result.findingId);
  if (finding) {
    finding.status = result.status;
    finding.reason = result.reason ?? null;
    if (result.alreadyFixed === true) finding.alreadyFixed = true;
    if (result.solvedBy) finding.solvedBy = result.solvedBy;
    applyAttemptResult(finding, result);
    if (result.exitCode !== undefined) finding.exitCode = result.exitCode;
  }
  site.phase = "fixing";
}

function applyGatekeeperResult(site, result) {
  const finding = site.findings.find((item) => item.id === result.findingId);
  if (!finding) return;
  if (result.status === "blocked") {
    finding.status = "blocked";
    finding.reason = result.reason ?? "too many attempts";
    applyAttemptResult(finding, result);
    site.phase = "fixing";
    return;
  }
  if (result.status === "needs-human") {
    finding.status = "needs-human";
    finding.reason = result.reason ?? null;
    finding.triageReason = result.triageReason ?? result.reason ?? "gave up after 2 attempts";
    applyAttemptResult(finding, result);
    site.phase = "fixing";
    return;
  }
  finding.status = result.kept ? "fixed" : "rejected";
  finding.reason = result.kept ? null : result.reason ?? null;
  applyAttemptResult(finding, result);
  if (result.kept) {
    finding.codeFix = true;
    finding.solvedBy = result.solvedBy ?? finding.id;
    for (const settled of Array.isArray(result.settled) ? result.settled : []) {
      const other = site.findings.find((item) => item.id === settled.findingId);
      if (!other || other.id === finding.id) continue;
      other.status = "fixed";
      other.reason = settled.reason ?? "already fixed by an earlier fix";
      other.alreadyFixed = true;
      other.solvedBy = settled.solvedBy ?? finding.id;
      delete other.fixIndex;
      delete other.fixTotal;
    }
    const pageState = site.pages[finding.pageUrl] ?? { score: 100, findings: [] };
    site.pages[finding.pageUrl] = {
      ...pageState,
      score: result.score,
      findings: result.findings ?? []
    };
  }
  site.phase = "fixing";
}

function sonarNeedsHumanFinding(site, result) {
  const conditions = Array.isArray(result.conditions) ? result.conditions : [];
  const detail = conditions.length > 0 ? sonarConditionsText(conditions) : result.reason ?? "quality gate failed";
  const reason = String(detail).startsWith("SonarQube quality gate failed")
    ? String(detail)
    : `SonarQube quality gate failed: ${detail}`;
  return {
    id: `sonar-gate:${site.slug}`,
    site: site.name,
    siteSlug: site.slug,
    pageUrl: site.prUrl ?? site.url ?? "",
    source: "sonar",
    rule: "sonarqube-quality-gate",
    status: "needs-human",
    reason,
    triageReason: reason,
    branch: site.branch ?? null
  };
}

function applySonarResult(site, result) {
  site.sonar = result;
  if (result?.status === "failed") {
    const finding = sonarNeedsHumanFinding(site, result);
    site.findings = site.findings ?? [];
    const index = site.findings.findIndex((item) => item.id === finding.id);
    if (index === -1) site.findings.push(finding);
    else site.findings[index] = { ...site.findings[index], ...finding };
  }
  site.phase = "sonar-checked";
}

function applyReportResult(state, result) {
  state.reportSummary = result.reportSummary ?? state.reportSummary;
  state.finishedAt = result.finishedAt ?? state.finishedAt;
  state.memoryStored = Boolean(result.memoryStored);
  state.memoryError = result.memoryError ?? null;
  state.reportWritten = true;
  state.status = "complete";
}

function applyUnitResult(state, meta, result) {
  if (meta.step === "report") {
    applyReportResult(state, result);
    return;
  }
  const site = state.sites[meta.siteSlug];
  if (!site) return;
  if (meta.step === "scout") applyScoutResult(site, result);
  else if (meta.step === "triage") applyTriageResult(site, result);
  else if (meta.step === "fixer") {
    if (result?.tirionCall) state.tirionCalls = (state.tirionCalls ?? 0) + 1;
    applyFixerResult(site, result);
  } else if (meta.step === "gatekeeper") applyGatekeeperResult(site, result);
  else if (meta.step === "sonar") applySonarResult(site, result);
}

function stateFromConfig({ runId, config, now }) {
  const createdAt = config.createdAt ?? now().toISOString();
  return createInitialState({
    runId,
    sites: config.sites ?? [],
    options: config,
    createdAt
  });
}

export function replayCrewRun({ records, runId, now }) {
  const runRecords = records.filter((record) => nightlightMeta(record)?.runId === runId);
  const config = runRecords.map(nightlightMeta).find((meta) => meta.runConfig)?.runConfig;
  if (!config) {
    return { state: null, records: runRecords, activeByUnit: new Map() };
  }
  const state = stateFromConfig({ runId, config, now });
  const activeByUnit = new Map();
  for (const record of runRecords) {
    const meta = nightlightMeta(record);
    if (!meta) continue;
    if (record.status === "succeeded") {
      const result = record.output?.nightlight?.result;
      if (result) applyUnitResult(state, meta, result);
      if (result?.modelUsage) applyModelUsage(state, result.modelUsage);
    } else if (["queued", "running", "paused"].includes(record.status)) {
      activeByUnit.set(meta.unitKey, record);
    }
  }
  return { state, records: runRecords, activeByUnit };
}

function scoutUnit(site) {
  return {
    step: "scout",
    siteSlug: site.slug,
    unitKey: `scout:${site.slug}`,
    activity: `scout ${site.name}`,
    description: `scout ${site.name}: crawl and audit pages`
  };
}

function triageUnit(site) {
  return {
    step: "triage",
    siteSlug: site.slug,
    unitKey: `triage:${site.slug}`,
    activity: `triage ${site.name}`,
    description: `triage ${site.name}: rank findings and write triage note`
  };
}

function fixerUnit(site, finding) {
  const index = finding.fixIndex ?? 0;
  const total = finding.fixTotal ?? 0;
  return {
    step: "fixer",
    phase: "apply",
    siteSlug: site.slug,
    findingId: finding.id,
    unitKey: `fixer:${site.slug}:${finding.id}`,
    activity: `fixer ${site.name} fix ${index} of ${total}`,
    description: `fixer ${site.name} fix ${index} of ${total}: ${finding.rule} on ${finding.pageUrl}`
  };
}

function finalizeUnit(site) {
  return {
    step: "fixer",
    phase: "finalize",
    siteSlug: site.slug,
    unitKey: `fixer:${site.slug}:finalize`,
    activity: `fixer ${site.name} finalize`,
    description: `fixer ${site.name}: finalize fixes and push branch`
  };
}

function sonarUnit(site) {
  return {
    step: "sonar",
    siteSlug: site.slug,
    unitKey: `sonar:${site.slug}`,
    activity: `sonar ${site.name}`,
    description: `sonar ${site.name}: check SonarQube quality gate`
  };
}

function gatekeeperUnit(site, finding) {
  const index = finding.fixIndex ?? 0;
  const total = finding.fixTotal ?? 0;
  return {
    step: "gatekeeper",
    siteSlug: site.slug,
    findingId: finding.id,
    unitKey: `gatekeeper:${site.slug}:${finding.id}`,
    activity: `gatekeeper ${site.name} fix ${index} of ${total}`,
    description: `gatekeeper ${site.name} fix ${index} of ${total}: ${finding.rule} on ${finding.pageUrl}`
  };
}

function nextSiteUnit(site) {
  if (site.phase === "pending") return scoutUnit(site);
  if (site.phase === "scanned") return triageUnit(site);
  if (site.phase === "rechecked") return sonarUnit(site);
  if (site.phase === "sonar-checked") return null;
  if (site.phase !== "triaged" && site.phase !== "fixing") return null;
  if (site.mode === "audit-only") return finalizeUnit(site);
  const awaiting = site.findings.find((finding) => finding.status === "awaiting-gate");
  if (awaiting) return gatekeeperUnit(site, awaiting);
  const queued = site.findings.find((finding) => finding.status === "queued");
  if (queued) return fixerUnit(site, queued);
  return finalizeUnit(site);
}

export function nextCrewUnit(state) {
  for (const site of Object.values(state.sites)) {
    const unit = nextSiteUnit(site);
    if (unit) return unit;
  }
  if (!state.reportWritten) {
    const siteCount = Object.keys(state.sites).length;
    return {
      step: "report",
      unitKey: `report:${state.runId}`,
      activity: "report",
      description: `report: write morning report for ${siteCount} site(s)`
    };
  }
  return null;
}
