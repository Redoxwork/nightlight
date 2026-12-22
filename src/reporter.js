import { join } from "node:path";
import { fingerprintFinding, fixCounts, isAlreadyFixedFinding, isCodeFixFinding } from "./findings.js";
import { gradeSite } from "./grading.js";
import { existsWithin, readTextFileWithin } from "./safe-path.js";
import { writeJsonAtomic, writeTextAtomic } from "./store.js";
import { cleanErrorText, escapeHtml } from "./util.js";

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function sitePageAudits(site) {
  return Object.entries(site.pages ?? {}).map(([url, page]) => ({
    site: site.name,
    siteSlug: site.slug,
    url,
    score: page.failed ? null : page.score ?? null,
    failed: Boolean(page.failed || page.error),
    error: page.error ? cleanErrorText(page.error) : null
  }));
}

function cleanedFinding(finding) {
  return {
    ...finding,
    ...(finding.reason ? { reason: cleanErrorText(finding.reason) } : {}),
    ...(finding.regressionDetail ? { regressionDetail: cleanErrorText(finding.regressionDetail) } : {})
  };
}

export function buildReportData(state, { now = new Date() } = {}) {
  const finishedAt = state.finishedAt ?? now.toISOString();
  const startedAt = state.startedAt ?? state.createdAt ?? finishedAt;
  const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
  const sites = Object.values(state.sites ?? {}).map((site) => {
    const findings = (site.findings ?? []).map(cleanedFinding);
    const pageAudits = sitePageAudits(site);
    return {
      name: site.name,
      slug: site.slug,
      url: site.url,
      mode: site.mode ?? "fix",
      subdir: site.subdir ?? null,
      error: site.error ? cleanErrorText(site.error) : null,
      branch: site.branch ?? null,
      pushed: Boolean(site.pushed),
      pages: Object.keys(site.pages ?? {}).length,
      grades: gradeSite(site.pages ?? {}),
      failedAudits: pageAudits.filter((page) => page.failed),
      findings,
      pushError: site.pushError ? cleanErrorText(site.pushError) : null,
      prUrl: site.prUrl ?? null,
      prError: site.prError ? cleanErrorText(site.prError, 500) : null,
      sonar: site.sonar ?? null,
      codeFixes: findings.filter((finding) => finding.status === "fixed" && isCodeFixFinding(finding)).length,
      solvedFindings: findings.filter((finding) => finding.status === "fixed").length
    };
  });
  const allFindings = sites.flatMap((site) => site.findings);
  const byStatus = (status) => allFindings.filter((finding) => finding.status === status);
  const fixed = byStatus("fixed");
  const kept = fixed.filter(isCodeFixFinding);
  const alreadyFixed = fixed.filter((finding) => !isCodeFixFinding(finding));
  return {
    runId: state.runId,
    status: state.status ?? "complete",
    dryRun: Boolean(state.dryRun),
    startedAt,
    finishedAt,
    durationMs,
    cyclesCompleted: 1,
    modelSpec: state.modelSpec ?? "echo",
    summary: state.reportSummary ?? "",
    stats: {
      durationMs,
      steps: state.stepCount ?? 0,
      modelCalls: state.modelCalls ?? 0,
      tirionCalls: state.tirionCalls ?? 0,
      estimatedCostUsd: state.estimatedCostUsd ?? 0
    },
    sites,
    failedAudits: sites.flatMap((site) => site.failedAudits),
    regressions: allFindings.filter((finding) => finding.regression === true),
    kept,
    alreadyFixed,
    codeFixes: kept.length,
    solvedFindings: fixed.length,
    rejected: byStatus("rejected"),
    blocked: byStatus("blocked"),
    skipped: byStatus("skipped"),
    deferred: byStatus("deferred"),
    needsHuman: byStatus("needs-human")
  };
}

const NIGHT_SUMMARY_FILE = "night.json";

function arrayOrEmpty(value) {
  return Array.isArray(value) ? value : [];
}

function normalizeNightSummary(raw) {
  const attempts =
    raw.attempts && typeof raw.attempts === "object" && !Array.isArray(raw.attempts) ? raw.attempts : {};
  return {
    ...raw,
    cycles: arrayOrEmpty(raw.cycles),
    kept: arrayOrEmpty(raw.kept),
    rejected: arrayOrEmpty(raw.rejected),
    blocked: arrayOrEmpty(raw.blocked),
    deferred: arrayOrEmpty(raw.deferred),
    alreadyFixed: arrayOrEmpty(raw.alreadyFixed),
    skipped: arrayOrEmpty(raw.skipped),
    regressions: arrayOrEmpty(raw.regressions),
    failedAudits: arrayOrEmpty(raw.failedAudits),
    needsHuman: arrayOrEmpty(raw.needsHuman),
    attempts: { ...attempts },
    sites: raw.sites && typeof raw.sites === "object" && !Array.isArray(raw.sites) ? raw.sites : {},
    stats: {
      durationMs: 0,
      steps: 0,
      modelCalls: 0,
      tirionCalls: 0,
      estimatedCostUsd: 0,
      ...(raw.stats && typeof raw.stats === "object" ? raw.stats : {})
    }
  };
}

export function nightSummaryPath(runDir) {
  return join(runDir, NIGHT_SUMMARY_FILE);
}

export function loadNightSummary(runDir) {
  if (!runDir) return null;
  const filePath = nightSummaryPath(runDir);
  try {
    if (!existsWithin(runDir, filePath, "night summary path")) return null;
    const parsed = JSON.parse(readTextFileWithin(runDir, filePath, "night summary path"));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return null;
    return normalizeNightSummary(parsed);
  } catch {
    return null;
  }
}

export function saveNightSummary(runDir, night) {
  const filePath = nightSummaryPath(runDir);
  writeJsonAtomic(filePath, night, { baseDir: runDir });
  return filePath;
}

export function loadOrCreateNightSummary(runDir, runId = null) {
  const existing = runDir ? loadNightSummary(runDir) : null;
  if (existing) {
    if (runId && !existing.runId) existing.runId = runId;
    return existing;
  }
  return emptyNightSummary(runId);
}

function nightFingerprint(site, finding) {
  const slug = site.slug ?? site.siteSlug ?? site.name ?? "";
  return `${slug}|${finding.pageUrl ?? ""}|${fingerprintFinding(finding)}`;
}

function emptyNightSummary(runId) {
  return {
    version: 1,
    runId,
    status: "running",
    dryRun: false,
    modelSpec: "echo",
    startedAt: null,
    finishedAt: null,
    cyclesCompleted: 0,
    summary: "",
    stats: {
      durationMs: 0,
      steps: 0,
      modelCalls: 0,
      tirionCalls: 0,
      estimatedCostUsd: 0
    },
    cycles: [],
    sites: {},
    kept: [],
    rejected: [],
    blocked: [],
    deferred: [],
    alreadyFixed: [],
    skipped: [],
    regressions: [],
    failedAudits: [],
    needsHuman: [],
    attempts: {}
  };
}

function earlierIso(current, candidate) {
  if (!candidate || !Number.isFinite(Date.parse(candidate))) return current;
  if (!current || !Number.isFinite(Date.parse(current))) return candidate;
  return Date.parse(candidate) < Date.parse(current) ? candidate : current;
}

function laterIso(current, candidate) {
  if (!candidate || !Number.isFinite(Date.parse(candidate))) return current;
  if (!current || !Number.isFinite(Date.parse(current))) return candidate;
  return Date.parse(candidate) > Date.parse(current) ? candidate : current;
}

function changeSummaryText(counts) {
  const parts = [];
  if (counts.kept > 0) parts.push(`${counts.kept} kept`);
  if (counts.rejected > 0) parts.push(`${counts.rejected} rejected`);
  if (counts.blocked > 0) parts.push(`${counts.blocked} blocked`);
  if (counts.deferred > 0) parts.push(`${counts.deferred} deferred`);
  if (counts.skipped > 0) parts.push(`${counts.skipped} skipped`);
  if (counts.regressions > 0) parts.push(`${counts.regressions} regression(s)`);
  if (counts.failedAudits > 0) parts.push(`${counts.failedAudits} failed audit(s)`);
  if (counts.needsHuman > 0) parts.push(`${counts.needsHuman} needs human`);
  if (counts.gatesPassed > 0) parts.push(`${counts.gatesPassed} SonarQube gate(s) passed`);
  if (counts.gatesFailed > 0) parts.push(`${counts.gatesFailed} SonarQube gate(s) failed`);
  return parts.join(", ");
}

export function mergeCycleIntoNightSummary(existing, state, options = {}) {
  const now = options.now ?? new Date();
  const cycleNumber = Number.isInteger(options.cycleNumber) && options.cycleNumber > 0 ? options.cycleNumber : 1;
  const cycleData = buildReportData(state, { now });
  const cycleId = options.cycleId ?? state.runId ?? cycleData.runId;
  const runId = options.runId ?? existing?.runId ?? cycleId;
  const cycleStartedAt = options.cycleStartedAt ?? cycleData.startedAt ?? cycleData.finishedAt;
  const cycleFinishedAt = cycleData.finishedAt;
  const night = existing ? normalizeNightSummary(existing) : emptyNightSummary(runId);
  night.runId = runId;
  night.status = cycleData.status ?? night.status;
  night.dryRun = cycleData.dryRun;
  night.modelSpec = cycleData.modelSpec ?? night.modelSpec;
  night.startedAt = earlierIso(night.startedAt, cycleStartedAt);
  night.finishedAt = laterIso(night.finishedAt, cycleFinishedAt);

  if (night.cycles.some((cycle) => cycle.cycleNumber === cycleNumber)) {
    night.cycles = night.cycles.filter((cycle) => cycle.cycleNumber !== cycleNumber);
    for (const key of [
      "kept",
      "rejected",
      "blocked",
      "deferred",
      "alreadyFixed",
      "skipped",
      "regressions",
      "failedAudits",
      "needsHuman"
    ]) {
      night[key] = night[key].filter((entry) => entry.cycleNumber !== cycleNumber);
    }
  }

  const counts = {
    kept: 0,
    rejected: 0,
    blocked: 0,
    deferred: 0,
    alreadyFixed: 0,
    skipped: 0,
    regressions: 0,
    failedAudits: 0,
    needsHuman: 0,
    gatesPassed: 0,
    gatesFailed: 0
  };
  const time = cycleFinishedAt;
  night.attempts =
    night.attempts && typeof night.attempts === "object" && !Array.isArray(night.attempts) ? night.attempts : {};
  const entryFor = (bucket, site, finding) => {
    const entry = {
      ...finding,
      site: finding.site ?? site.name,
      siteSlug: site.slug ?? finding.siteSlug ?? null,
      branch: site.branch ?? finding.branch ?? null,
      cycleNumber,
      time,
      fingerprint: nightFingerprint(site, finding)
    };
    if (bucket === "kept") entry.summary = finding.triageReason ?? finding.help ?? finding.reason ?? "";
    if (Number.isInteger(finding.attempts) && finding.attempts > 0) entry.attempts = finding.attempts;
    return entry;
  };
  const addFinding = (bucket, site, finding) => {
    const entry = entryFor(bucket, site, finding);
    night[bucket].push(entry);
    counts[bucket] += 1;
  };
  const addUniqueFinding = (bucket, site, finding) => {
    const entry = entryFor(bucket, site, finding);
    const index = night[bucket].findIndex((item) => item.fingerprint === entry.fingerprint);
    if (index === -1) {
      entry.firstCycleNumber = cycleNumber;
      entry.lastCycleNumber = cycleNumber;
      night[bucket].push(entry);
      counts[bucket] += 1;
      return entry;
    }
    const existing = night[bucket][index];
    const attempts = Math.max(existing.attempts ?? 1, entry.attempts ?? 1);
    const merged = {
      ...existing,
      ...entry,
      cycleNumber: existing.cycleNumber,
      time: existing.time,
      firstCycleNumber: existing.firstCycleNumber ?? existing.cycleNumber,
      lastCycleNumber: cycleNumber,
      lastTime: time,
      attempts
    };
    night[bucket][index] = merged;
    return merged;
  };
  const addGaveUpNeedsHuman = (site, finding) => {
    const rawReason = finding.gaveUpReason ?? finding.reason ?? finding.triageReason ?? "unknown reason";
    const reason = /^gave up after \d+ attempts?:/i.test(rawReason)
      ? rawReason
      : `gave up after ${finding.attempts ?? 2} attempts: ${rawReason}`;
    addUniqueFinding("needsHuman", site, {
      ...finding,
      status: "needs-human",
      reason,
      triageReason: reason
    });
  };

  for (const cycleSite of cycleData.sites) {
    const slug = cycleSite.slug ?? cycleSite.name;
    const before = cycleSite.grades?.before;
    const after = cycleSite.grades?.after;
    const nightSite = night.sites[slug] ?? {
      name: cycleSite.name,
      slug,
      url: cycleSite.url,
      mode: cycleSite.mode,
      subdir: cycleSite.subdir ?? null,
      pages: 0,
      firstGrade: null,
      latestGrade: null,
      error: null,
      pushError: null,
      prUrl: null,
      prError: null,
      sonar: null,
      pushed: false
    };
    nightSite.name = cycleSite.name ?? nightSite.name;
    nightSite.url = cycleSite.url ?? nightSite.url;
    nightSite.mode = cycleSite.mode ?? nightSite.mode;
    nightSite.subdir = cycleSite.subdir ?? nightSite.subdir ?? null;
    nightSite.pages = cycleSite.pages ?? nightSite.pages;
    if (!nightSite.firstGrade && Number.isFinite(before)) {
      nightSite.firstGrade = { score: before, grade: cycleSite.grades.beforeGrade };
    }
    if (Number.isFinite(after)) {
      nightSite.latestGrade = { score: after, grade: cycleSite.grades.afterGrade };
    } else if (!nightSite.latestGrade && Number.isFinite(before)) {
      nightSite.latestGrade = { score: before, grade: cycleSite.grades.beforeGrade };
    }
    nightSite.error = cycleSite.error ?? null;
    if (cycleSite.pushed) {
      nightSite.pushed = true;
      nightSite.pushError = null;
    } else if (cycleSite.pushError) {
      nightSite.pushError = cycleSite.pushError;
    }
    if (cycleSite.prUrl) {
      nightSite.prUrl = cycleSite.prUrl;
      if (!cycleSite.prError) nightSite.prError = null;
    }
    if (cycleSite.prError) nightSite.prError = cycleSite.prError;
    if (cycleSite.sonar) nightSite.sonar = cycleSite.sonar;
    else if (!Object.hasOwn(nightSite, "sonar")) nightSite.sonar = null;
    const gateStatus = cycleSite.sonar?.status;
    if (gateStatus === "passed") counts.gatesPassed += 1;
    if (gateStatus === "failed") counts.gatesFailed += 1;
    night.sites[slug] = nightSite;

    for (const finding of cycleSite.findings ?? []) {
      if (finding.status === "fixed") {
        addFinding(isAlreadyFixedFinding(finding) ? "alreadyFixed" : "kept", cycleSite, finding);
      } else if (finding.status === "rejected") {
        addUniqueFinding("rejected", cycleSite, finding);
        if (finding.gaveUp) addGaveUpNeedsHuman(cycleSite, finding);
      } else if (finding.status === "blocked") {
        addUniqueFinding("blocked", cycleSite, finding);
        if (finding.gaveUp) addGaveUpNeedsHuman(cycleSite, finding);
      } else if (finding.status === "deferred") {
        addFinding("deferred", cycleSite, finding);
      } else if (finding.status === "skipped") {
        addFinding("skipped", cycleSite, finding);
      } else if (finding.status === "needs-human") {
        if (finding.gaveUp) addGaveUpNeedsHuman(cycleSite, finding);
        else addUniqueFinding("needsHuman", cycleSite, finding);
      }
    }
    for (const regression of cycleSite.findings ?? []) {
      if (regression.regression !== true) continue;
      const entry = {
        ...regression,
        site: regression.site ?? cycleSite.name,
        siteSlug: cycleSite.slug ?? regression.siteSlug ?? null,
        cycleNumber,
        time,
        fingerprint: nightFingerprint(cycleSite, regression)
      };
      night.regressions.push(entry);
      counts.regressions += 1;
    }
  }

  for (const audit of cycleData.failedAudits ?? []) {
    const sameAudit = (entry) =>
      entry.url === audit.url && (entry.siteSlug ?? entry.site) === (audit.siteSlug ?? audit.site);
    const index = night.failedAudits.findIndex(sameAudit);
    if (index === -1) {
      night.failedAudits.push({
        ...audit,
        cycleNumber,
        time,
        firstCycleNumber: cycleNumber,
        lastCycleNumber: cycleNumber,
        lastTime: time,
        attempts: 1
      });
      counts.failedAudits += 1;
      continue;
    }
    const existing = night.failedAudits[index];
    night.failedAudits[index] = {
      ...existing,
      ...audit,
      cycleNumber: existing.cycleNumber,
      time: existing.time,
      firstCycleNumber: existing.firstCycleNumber ?? existing.cycleNumber,
      lastCycleNumber: cycleNumber,
      lastTime: time,
      attempts: (existing.attempts ?? 1) + 1
    };
  }

  for (const bucket of ["rejected", "blocked", "needsHuman"]) {
    for (const entry of night[bucket]) {
      const attemptState = night.attempts[entry.fingerprint];
      if (attemptState && Number.isInteger(attemptState.attempts) && attemptState.attempts > (entry.attempts ?? 0)) {
        entry.attempts = attemptState.attempts;
      }
    }
  }

  night.stats.steps += cycleData.stats.steps ?? 0;
  night.stats.modelCalls += cycleData.stats.modelCalls ?? 0;
  night.stats.tirionCalls += cycleData.stats.tirionCalls ?? 0;
  night.stats.estimatedCostUsd += cycleData.stats.estimatedCostUsd ?? 0;
  const nightStart = Date.parse(night.startedAt);
  const nightEnd = Date.parse(night.finishedAt);
  night.stats.durationMs =
    Number.isFinite(nightStart) && Number.isFinite(nightEnd) ? Math.max(0, nightEnd - nightStart) : 0;

  const audited =
    cycleData.sites.length === 0
      ? "no sites"
      : cycleData.sites
          .map((site) => `${site.name} (${site.pages} page${site.pages === 1 ? "" : "s"})`)
          .join(", ");
  const changes = changeSummaryText(counts);
  const quiet = changes.length === 0;
  night.cycles.push({
    cycleNumber,
    cycleId,
    startedAt: cycleStartedAt,
    finishedAt: cycleFinishedAt,
    time,
    durationMs: Math.max(0, Date.parse(cycleFinishedAt) - Date.parse(cycleStartedAt)),
    quiet,
    audited,
    changes: quiet ? "re-checked, nothing new" : changes,
    counts,
    sites: cycleData.sites.map((site) => ({
      name: site.name,
      slug: site.slug,
      pages: site.pages,
      before: site.grades.before,
      after: site.grades.after,
      beforeGrade: site.grades.beforeGrade,
      afterGrade: site.grades.afterGrade
    })),
    stats: {
      steps: cycleData.stats.steps,
      modelCalls: cycleData.stats.modelCalls,
      tirionCalls: cycleData.stats.tirionCalls,
      estimatedCostUsd: cycleData.stats.estimatedCostUsd
    }
  });
  night.cycles.sort((a, b) => a.cycleNumber - b.cycleNumber);
  night.cyclesCompleted = night.cycles.length;
  if (night.cycles.length === 1 && cycleData.summary) night.summary = cycleData.summary;
  return night;
}

export function nightSummaryToReportData(night) {
  const kept = night.kept ?? [];
  const alreadyFixed = night.alreadyFixed ?? [];
  const counts = fixCounts([...kept, ...alreadyFixed]);
  const sites = Object.values(night.sites ?? {}).map((site) => {
    const first = site.firstGrade ?? null;
    const latest = site.latestGrade ?? null;
    const siteSolved = [...kept, ...alreadyFixed].filter((entry) => entry.siteSlug === site.slug);
    return {
      name: site.name,
      slug: site.slug,
      url: site.url,
      mode: site.mode ?? "fix",
      subdir: site.subdir ?? null,
      error: site.error ?? null,
      pages: site.pages ?? 0,
      grades: {
        before: first?.score ?? null,
        after: latest?.score ?? null,
        beforeGrade: first?.grade ?? "N/A",
        afterGrade: latest?.grade ?? "N/A"
      },
      failedAudits: [],
      findings: [],
      pushError: site.pushError ?? null,
      prUrl: site.prUrl ?? null,
      prError: site.prError ?? null,
      sonar: site.sonar ?? null,
      codeFixes: siteSolved.filter(isCodeFixFinding).length,
      solvedFindings: siteSolved.length
    };
  });
  const stats = {
    durationMs: night.stats?.durationMs ?? 0,
    steps: night.stats?.steps ?? 0,
    modelCalls: night.stats?.modelCalls ?? 0,
    tirionCalls: night.stats?.tirionCalls ?? 0,
    estimatedCostUsd: night.stats?.estimatedCostUsd ?? 0
  };
  return {
    runId: night.runId,
    status: night.status ?? "complete",
    dryRun: Boolean(night.dryRun),
    startedAt: night.startedAt,
    finishedAt: night.finishedAt,
    durationMs: stats.durationMs,
    cyclesCompleted: night.cyclesCompleted ?? night.cycles?.length ?? 1,
    modelSpec: night.modelSpec ?? "echo",
    summary: night.summary ?? "",
    stats,
    timeline: night.cycles ?? [],
    sites,
    failedAudits: night.failedAudits ?? [],
    regressions: night.regressions ?? [],
    kept,
    rejected: night.rejected ?? [],
    blocked: night.blocked ?? [],
    skipped: night.skipped ?? [],
    deferred: night.deferred ?? [],
    alreadyFixed,
    codeFixes: counts.codeFixes,
    solvedFindings: counts.solvedFindings,
    needsHuman: night.needsHuman ?? []
  };
}

function sonarStatusCount(sites, status) {
  return (Array.isArray(sites) ? sites : []).filter((site) => site?.sonar?.status === status).length;
}

function reportFixCounts(data) {
  const solved = [...(Array.isArray(data.kept) ? data.kept : []), ...(Array.isArray(data.alreadyFixed) ? data.alreadyFixed : [])];
  return fixCounts(solved);
}

function findingCountLabel(count) {
  return `${count} ${count === 1 ? "finding" : "findings"}`;
}

function groupSolvedForReport(findings) {
  const groups = new Map();
  for (const finding of findings) {
    const solver =
      finding.solvedBy ??
      finding.fixId ??
      finding.id ??
      `${finding.pageUrl ?? ""}|${fingerprintFinding(finding)}`;
    let group = groups.get(solver);
    if (!group) {
      group = { solver, site: finding.site, pageUrl: finding.pageUrl, rules: [], detail: "", count: 0 };
      groups.set(solver, group);
    }
    group.count += 1;
    if (finding.rule && !group.rules.includes(finding.rule)) group.rules.push(finding.rule);
    const detail = cleanErrorText(finding.triageReason ?? finding.summary ?? finding.help ?? finding.reason ?? "", 200);
    const codeFix = isCodeFixFinding(finding);
    if (detail && (codeFix || !group.detail)) group.detail = detail;
  }
  return [...groups.values()].map((group) => ({
    ...group,
    rule: group.rules.length > 0 ? group.rules.join(", ") : "finding"
  }));
}

function groupNeedsHumanForReport(findings) {
  const groups = new Map();
  for (const finding of findings ?? []) {
    const key = `${finding.siteSlug ?? finding.site ?? ""}|${finding.pageUrl ?? ""}|${finding.rule ?? ""}`;
    let group = groups.get(key);
    if (!group) {
      group = { key, site: finding.site, pageUrl: finding.pageUrl, rule: finding.rule, details: [], count: 0 };
      groups.set(key, group);
    }
    group.count += 1;
    const detail = cleanErrorText(finding.triageReason ?? finding.reason ?? "", 200);
    if (detail && !group.details.includes(detail)) group.details.push(detail);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    detail: group.details.join("; ")
  }));
}

export function fallbackSummary(data) {
  const gatesPassed = sonarStatusCount(data.sites, "passed");
  const gatesFailed = sonarStatusCount(data.sites, "failed");
  const counts = reportFixCounts(data);
  return (
    `Audited ${data.sites.length} site(s): ${counts.codeFixes} fix(es) kept (${counts.label}), ` +
    `${data.rejected.length} rejected, ${data.blocked.length} blocked, ${(data.deferred ?? []).length} deferred, ` +
    `${data.regressions.length} regression(s) and ${data.failedAudits.length} failed audit(s), ` +
    `and ${data.needsHuman.length} item(s) need human review. ` +
    `SonarQube gates: ${gatesPassed} passed, ${gatesFailed} failed.`
  );
}

export function buildSummaryPrompt(data) {
  const siteSummary = data.sites
    .map((site) => {
      const { beforeGrade, afterGrade } = site.grades;
      const suffix = site.error ? ` (scan error: ${site.error})` : "";
      return `${site.name}: grade ${beforeGrade} -> ${afterGrade}${suffix}`;
    })
    .join("; ");
  const counts = reportFixCounts(data);
  return (
    `Write a two-sentence executive summary of this overnight website audit for a morning report. ` +
    `Never ask questions. Use plain text only. Sites: ${siteSummary}. ` +
    `${counts.label}. Fixes rejected: ${data.rejected.length}. ` +
    `Fixes blocked: ${data.blocked.length}. Needs human: ${data.needsHuman.length}. ` +
    `Regressions: ${data.regressions.length}. Failed audits: ${data.failedAudits.length}. ` +
    `SonarQube gates passed: ${sonarStatusCount(data.sites, "passed")}. ` +
    `SonarQube gates failed: ${sonarStatusCount(data.sites, "failed")}. ` +
    `Duration: ${formatDuration(data.durationMs)}. Model calls: ${data.stats.modelCalls}.`
  );
}

function mdCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

function gradeLabel(grades) {
  const before = grades.before === null ? "N/A" : `${grades.beforeGrade} (${grades.before})`;
  const after = grades.after === null ? "N/A" : `${grades.afterGrade} (${grades.after})`;
  return `${before} -> ${after}`;
}

function attemptsLabel(attempts) {
  const count = Number.isInteger(attempts) && attempts > 0 ? attempts : 1;
  return `${count} attempt${count === 1 ? "" : "s"}`;
}

function sonarStatusOf(site) {
  return site?.sonar ?? { status: "skipped", runUrl: null, dashboardUrl: null, conditions: [], reason: "not run" };
}

function sonarGateLine(site) {
  const sonar = sonarStatusOf(site);
  const parts = [`${site.name}: ${sonar.status}`];
  if (sonar.reason) parts.push(`reason: ${cleanErrorText(sonar.reason, 300)}`);
  if (sonar.dashboardUrl) parts.push(`dashboard: ${sonar.dashboardUrl}`);
  if (sonar.runUrl) parts.push(`Actions run: ${sonar.runUrl}`);
  return parts.join(" | ");
}

function htmlLink(url) {
  if (!url) return "";
  return `<a href="${escapeHtml(url)}">${escapeHtml(url)}</a>`;
}

function siteNotes(site) {
  const notes = [];
  if (site.error) notes.push(`Scan error: ${cleanErrorText(site.error)}`);
  if (site.pushError) notes.push(`Push warning: ${cleanErrorText(site.pushError)}`);
  if (site.prError) {
    const prError = cleanErrorText(site.prError, 500);
    notes.push(prError.startsWith("pull request not opened") ? prError : `pull request not opened: ${prError}`);
  }
  if (site.prUrl) notes.push(`PR: ${site.prUrl}`);
  return notes.join("; ");
}

function markdownTable(headers, rows) {
  if (rows.length === 0) return "_None._\n";
  const headerLine = `| ${headers.map((header) => mdCell(header)).join(" | ")} |`;
  const separator = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map((cell) => mdCell(cell)).join(" | ")} |`);
  return `${[headerLine, separator, ...body].join("\n")}\n`;
}

function timelineLines(cycles = []) {
  const lines = [];
  let quietStart = null;
  let quietEnd = null;
  const flushQuiet = () => {
    if (quietStart === null) return;
    lines.push(
      quietStart === quietEnd
        ? `cycle ${quietStart}: re-checked, nothing new`
        : `cycles ${quietStart}-${quietEnd}: re-checked, nothing new`
    );
    quietStart = null;
    quietEnd = null;
  };
  for (const cycle of cycles) {
    if (cycle.quiet) {
      if (quietStart === null) quietStart = cycle.cycleNumber;
      quietEnd = cycle.cycleNumber;
      continue;
    }
    flushQuiet();
    const time = cycle.finishedAt ?? cycle.startedAt ?? cycle.time ?? "";
    lines.push(`${time} | audited ${cycle.audited || "no sites"} | ${cycle.changes || "nothing new"}`);
  }
  flushQuiet();
  return lines;
}

export function renderMarkdown(data) {
  const lines = [];
  const cyclesCompleted = data.cyclesCompleted ?? 1;
  const counts = reportFixCounts(data);
  lines.push("# Nightlight Morning Report", "");
  lines.push(
    `Run \`${data.runId}\` | Status: **${data.status}** | Mode: **${data.dryRun ? "dry-run" : "live"}** | Cycles: ${cyclesCompleted}`
  );
  lines.push(`Started: ${data.startedAt} | Ended: ${data.finishedAt}`);
  lines.push(`Counts: ${counts.label}`, "");
  if (data.summary) lines.push(data.summary, "");
  if (Array.isArray(data.timeline) && data.timeline.length > 0) {
    lines.push("## Timeline", "");
    for (const line of timelineLines(data.timeline)) lines.push(`- ${line}`);
    lines.push("");
  }
  lines.push("## Site grades", "");
  lines.push(
    markdownTable(
      ["Site", "Pages", "Before -> After", "Notes"],
      data.sites.map((site) => [
        site.name,
        site.pages,
        gradeLabel(site.grades),
        siteNotes(site)
      ])
    )
  );
  lines.push("## SonarQube gate", "");
  if (data.sites.length === 0) lines.push("_None._");
  else for (const site of data.sites) lines.push(`- ${sonarGateLine(site)}`);
  lines.push("");
  lines.push("## Failed audits", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Error", "Attempts"],
      data.failedAudits.map((audit) => [
        audit.site,
        audit.url,
        cleanErrorText(audit.error ?? "scan failed"),
        attemptsLabel(audit.attempts)
      ])
    )
  );
  lines.push("## Regressions", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Detail"],
      data.regressions.map((finding) => [
        finding.site,
        finding.pageUrl,
        finding.rule,
        cleanErrorText(finding.regressionDetail ?? finding.triageReason ?? "previously fixed issue reappeared")
      ])
    )
  );
  const solvedFindings = [...(data.kept ?? []), ...(data.alreadyFixed ?? [])];
  const solvedGroups = groupSolvedForReport(solvedFindings);
  lines.push("## Fixes kept", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Findings", "Summary"],
      solvedGroups.map((group) => [
        group.site,
        group.pageUrl,
        group.rule,
        findingCountLabel(group.count),
        group.detail
      ])
    )
  );
  lines.push("## Fixes rejected", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Why", "Attempts"],
      data.rejected.map((finding) => [
        finding.site,
        finding.pageUrl,
        finding.rule,
        cleanErrorText(finding.reason ?? ""),
        attemptsLabel(finding.attempts)
      ])
    )
  );
  lines.push("## Fixes blocked", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Why", "Attempts"],
      data.blocked.map((finding) => [
        finding.site,
        finding.pageUrl,
        finding.rule,
        cleanErrorText(finding.reason ?? ""),
        attemptsLabel(finding.attempts)
      ])
    )
  );
  if (data.skipped.length > 0) {
    lines.push("## Skipped (dry run)", "");
    lines.push(
      markdownTable(
        ["Site", "Page", "Rule", "Why"],
        data.skipped.map((finding) => [
          finding.site,
          finding.pageUrl,
          finding.rule,
          cleanErrorText(finding.reason ?? "")
        ])
      )
    );
  }
  const deferred = data.deferred ?? [];
  if (deferred.length > 0) {
    lines.push("## Deferred (Tirion budget reached)", "");
    lines.push(
      markdownTable(
        ["Site", "Page", "Rule", "Why"],
        deferred.map((finding) => [
          finding.site,
          finding.pageUrl,
          finding.rule,
          cleanErrorText(finding.reason ?? "Tirion budget reached")
        ])
      )
    );
  }
  const needsHumanGroups = groupNeedsHumanForReport(data.needsHuman ?? []);
  lines.push("## Needs human", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Count", "Why"],
      needsHumanGroups.map((group) => [
        group.site,
        group.pageUrl,
        group.rule,
        findingCountLabel(group.count),
        group.detail
      ])
    )
  );
  lines.push("## Run stats", "");
  lines.push(`- Code fixes (commits): ${counts.codeFixes}`);
  lines.push(`- Findings solved: ${counts.solvedFindings}`);
  lines.push(`- Cycles: ${data.cyclesCompleted ?? 1}`);
  lines.push(`- Duration: ${formatDuration(data.stats.durationMs)} (${data.durationMs} ms)`);
  lines.push(`- Steps: ${data.stats.steps}`);
  lines.push(`- Model calls: ${data.stats.modelCalls} (${data.modelSpec})`);
  lines.push(`- Tirion calls: ${data.stats.tirionCalls ?? 0}`);
  lines.push(`- Estimated cost: $${data.stats.estimatedCostUsd.toFixed(4)}`);
  lines.push("");
  return lines.join("\n").replace(/·/g, " | ");
}

function htmlGrade(value) {
  const grade = /^[A-F]$/.test(value) ? value : "NA";
  return `<span class="grade grade-${grade}">${escapeHtml(value)}</span>`;
}

function htmlTable(headers, rows, emptyText) {
  if (rows.length === 0) return `<p class="empty">${escapeHtml(emptyText)}</p>`;
  const head = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("");
  const body = rows
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`)
    .join("\n");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function renderHtml(data) {
  const cyclesCompleted = data.cyclesCompleted ?? 1;
  const counts = reportFixCounts(data);
  const siteRows = data.sites.map((site) => [
    escapeHtml(site.name),
    escapeHtml(site.pages),
    `${htmlGrade(site.grades.beforeGrade)} <span class="score">${site.grades.before ?? "N/A"}</span> ` +
      `<span class="arrow">-&gt;</span> ${htmlGrade(site.grades.afterGrade)} ` +
      `<span class="score">${site.grades.after ?? "N/A"}</span>`,
    escapeHtml(siteNotes(site))
  ]);
  const findingRows = (items, key, withAttempts = false) =>
    items.map((finding) => [
      escapeHtml(finding.site),
      escapeHtml(finding.pageUrl),
      escapeHtml(finding.rule),
      escapeHtml(cleanErrorText(finding[key] ?? finding.summary ?? finding.reason ?? finding.help ?? "")),
      ...(withAttempts ? [escapeHtml(attemptsLabel(finding.attempts))] : [])
    ]);
  const failedRows = data.failedAudits.map((audit) => [
    escapeHtml(audit.site),
    escapeHtml(audit.url),
    escapeHtml(cleanErrorText(audit.error ?? "scan failed")),
    escapeHtml(attemptsLabel(audit.attempts))
  ]);
  const findingHeaders = ["Site", "Page", "Rule", "Detail"];
  const solvedFindings = [...(data.kept ?? []), ...(data.alreadyFixed ?? [])];
  const solvedRows = groupSolvedForReport(solvedFindings).map((group) => [
    escapeHtml(group.site),
    escapeHtml(group.pageUrl),
    escapeHtml(group.rule),
    escapeHtml(findingCountLabel(group.count)),
    escapeHtml(group.detail)
  ]);
  const needsHumanRows = groupNeedsHumanForReport(data.needsHuman ?? []).map((group) => [
    escapeHtml(group.site),
    escapeHtml(group.pageUrl),
    escapeHtml(group.rule),
    escapeHtml(findingCountLabel(group.count)),
    escapeHtml(group.detail)
  ]);
  const sonarRows = data.sites.map((site) => {
    const sonar = sonarStatusOf(site);
    return [
      escapeHtml(site.name),
      escapeHtml(sonar.status),
      htmlLink(sonar.dashboardUrl),
      htmlLink(sonar.runUrl),
      escapeHtml(cleanErrorText(sonar.reason ?? "", 500))
    ];
  });
  const sections = [
    [
      ["Site", "Gate", "Dashboard", "Actions run", "Reason"],
      "SonarQube gate",
      sonarRows,
      "No sites were audited."
    ],
    [["Site", "Page", "Error", "Attempts"], "Failed audits", failedRows, "No failed audits."],
    [findingHeaders, "Regressions", findingRows(data.regressions, "regressionDetail"), "No regressions detected."],
    [
      ["Site", "Page", "Rule", "Findings", "Summary"],
      "Fixes kept",
      solvedRows,
      "No fixes were kept."
    ],
    [
      [...findingHeaders, "Attempts"],
      "Fixes rejected",
      findingRows(data.rejected, "reason", true),
      "No fixes were rejected."
    ],
    [
      [...findingHeaders, "Attempts"],
      "Fixes blocked",
      findingRows(data.blocked, "reason", true),
      "No fixes were blocked."
    ]
  ];
  if (data.skipped.length > 0) {
    sections.push([findingHeaders, "Skipped (dry run)", findingRows(data.skipped, "reason"), "No fixes skipped."]);
  }
  const deferred = data.deferred ?? [];
  if (deferred.length > 0) {
    sections.push([
      findingHeaders,
      "Deferred (Tirion budget reached)",
      findingRows(deferred, "reason"),
      "No fixes were deferred."
    ]);
  }
  sections.push([
    ["Site", "Page", "Rule", "Count", "Why"],
    "Needs human",
    needsHumanRows,
    "Nothing needs human review."
  ]);
  const sectionHtml = sections
    .map(
      ([headers, title, rows, empty]) =>
        `<section><h2>${escapeHtml(title)}</h2>${htmlTable(headers, rows, empty)}</section>`
    )
    .join("\n");
  const timelineHtml =
    Array.isArray(data.timeline) && data.timeline.length > 0
      ? `<section class="card"><h2>Timeline</h2><ul>${timelineLines(data.timeline)
          .map((line) => `<li>${escapeHtml(line)}</li>`)
          .join("")}</ul></section>`
      : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nightlight Morning Report ${escapeHtml(data.runId)}</title>
<style>
:root { --ink:#1b2430; --muted:#5c6b7a; --line:#dde4ea; --bg:#f4f7fa; --card:#fff; --accent:#1f6feb; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
header { background:#14243a; color:#fff; padding:32px 24px; }
main { max-width:1040px; margin:0 auto; padding:24px; }
h1 { margin:0 0 8px; font-size:1.8rem; }
h2 { margin:28px 0 10px; font-size:1.25rem; }
.meta { color:#c7d4e2; font-size:.95rem; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:18px; margin-top:18px; }
.summary { font-size:1.05rem; }
.stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; margin-top:12px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; }
.stat .label { color:var(--muted); font-size:.8rem; text-transform:uppercase; letter-spacing:.04em; }
.stat .value { font-size:1.35rem; font-weight:700; margin-top:4px; }
table { width:100%; border-collapse:collapse; margin-top:10px; font-size:.92rem; background:var(--card); }
th, td { text-align:left; padding:9px 10px; border-bottom:1px solid var(--line); vertical-align:top; word-break:break-word; }
th { color:var(--muted); font-size:.78rem; text-transform:uppercase; letter-spacing:.04em; }
.empty { color:var(--muted); font-style:italic; }
.grade { display:inline-block; min-width:28px; text-align:center; padding:2px 7px; border-radius:6px; font-weight:700; color:#fff; }
.grade-A { background:#1a7f37; } .grade-B { background:#2f8f5b; } .grade-C { background:#9a6700; }
.grade-D { background:#bc4c00; } .grade-F { background:#b42318; } .grade-NA { background:#6e7781; }
.score { color:var(--muted); font-size:.85rem; } .arrow { color:var(--muted); }
footer { color:var(--muted); text-align:center; padding:28px 16px; font-size:.85rem; }
</style>
</head>
<body>
<header>
  <h1>Nightlight Morning Report</h1>
  <div class="meta">Run ${escapeHtml(data.runId)} | Status ${escapeHtml(data.status)} | ${data.dryRun ? "Dry run" : "Live run"} | Cycles: ${escapeHtml(cyclesCompleted)}</div>
  <div class="meta">Started: ${escapeHtml(data.startedAt)} | Ended: ${escapeHtml(data.finishedAt)}</div>
  <div class="meta">${escapeHtml(counts.label)}</div>
</header>
<main>
  <div class="card summary">${escapeHtml(data.summary || fallbackSummary(data))}</div>
  <div class="stats">
    <div class="stat"><div class="label">Code fixes</div><div class="value">${escapeHtml(counts.codeFixes)}</div></div>
    <div class="stat"><div class="label">Findings solved</div><div class="value">${escapeHtml(counts.solvedFindings)}</div></div>
    <div class="stat"><div class="label">Cycles</div><div class="value">${escapeHtml(cyclesCompleted)}</div></div>
    <div class="stat"><div class="label">Duration</div><div class="value">${escapeHtml(formatDuration(data.stats.durationMs))}</div></div>
    <div class="stat"><div class="label">Steps</div><div class="value">${escapeHtml(data.stats.steps)}</div></div>
    <div class="stat"><div class="label">Model calls</div><div class="value">${escapeHtml(data.stats.modelCalls)}</div></div>
    <div class="stat"><div class="label">Tirion calls</div><div class="value">${escapeHtml(data.stats.tirionCalls ?? 0)}</div></div>
    <div class="stat"><div class="label">Estimated cost</div><div class="value">$${escapeHtml(data.stats.estimatedCostUsd.toFixed(4))}</div></div>
  </div>
  ${timelineHtml}
  <section class="card"><h2>Site grades</h2>${htmlTable(["Site", "Pages", "Before -&gt; After", "Notes"], siteRows, "No sites were audited.")}</section>
  ${sectionHtml.split("\n").map((chunk) => `<div class="card">${chunk}</div>`).join("\n")}
</main>
<footer>Nightlight | model ${escapeHtml(data.modelSpec)} | completed ${escapeHtml(data.finishedAt)}</footer>
</body>
</html>
`.replace(/·/g, " | ");
}

export function writeReports(runDir, data) {
  const markdownPath = join(runDir, "MORNING_REPORT.md");
  const htmlPath = join(runDir, "MORNING_REPORT.html");
  writeTextAtomic(markdownPath, `${renderMarkdown(data)}\n`, { baseDir: runDir });
  writeTextAtomic(htmlPath, renderHtml(data), { baseDir: runDir });
  return { markdownPath, htmlPath };
}
