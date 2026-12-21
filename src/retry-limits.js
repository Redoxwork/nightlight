import { createHash } from "node:crypto";
import { fingerprintFinding } from "./findings.js";
import { loadOrCreateNightSummary, saveNightSummary } from "./reporter.js";
import { cleanErrorMessage } from "./util.js";

export const MAX_FINDING_ATTEMPTS = 2;

export function findingAttemptKey(site, finding) {
  const slug = site.slug ?? site.siteSlug ?? site.name ?? "";
  return `${slug}|${finding.pageUrl ?? ""}|${fingerprintFinding(finding)}`;
}

export function findingHtmlHash(finding) {
  return createHash("sha256")
    .update(String(finding.html ?? ""))
    .digest("hex");
}

export function gaveUpReasonFor(lastReason) {
  return `gave up after ${MAX_FINDING_ATTEMPTS} attempts: ${lastReason}`;
}

export function retryDecisionFor({ runDir, runId, site, finding, now = () => new Date() }) {
  if (!runDir) return { allowed: true, attempts: 0 };
  const night = loadOrCreateNightSummary(runDir, runId);
  const key = findingAttemptKey(site, finding);
  const record = night.attempts?.[key];
  if (!record) return { allowed: true, attempts: 0 };
  const attempts = Number.isInteger(record.attempts) ? record.attempts : 0;
  if (attempts < MAX_FINDING_ATTEMPTS) return { allowed: true, attempts };
  const hash = findingHtmlHash(finding);
  if (record.htmlHash === hash) {
    return {
      allowed: false,
      attempts,
      gaveUp: true,
      reason: gaveUpReasonFor(record.lastReason ?? "unknown error")
    };
  }
  night.attempts[key] = {
    ...record,
    attempts: 0,
    lastReason: null,
    lastOutcome: null,
    htmlHash: hash,
    updatedAt: now().toISOString()
  };
  saveNightSummary(runDir, night);
  return { allowed: true, attempts: 0, contentChanged: true };
}

export function recordFindingAttempt({ runDir, runId, site, finding, outcome, reason, now = () => new Date() }) {
  const lastReason = cleanErrorMessage(reason ?? "unknown reason", 500);
  if (!runDir) {
    const attempts = 1;
    return { attempts, gaveUp: false, gaveUpReason: null };
  }
  const night = loadOrCreateNightSummary(runDir, runId);
  const key = findingAttemptKey(site, finding);
  const hash = findingHtmlHash(finding);
  const existing = night.attempts?.[key];
  const priorAttempts = existing && existing.htmlHash === hash ? existing.attempts ?? 0 : 0;
  const attempts = priorAttempts + 1;
  night.attempts = night.attempts ?? {};
  night.attempts[key] = {
    ...existing,
    attempts,
    lastReason,
    lastOutcome: outcome,
    htmlHash: hash,
    updatedAt: now().toISOString(),
    siteSlug: site.slug ?? null,
    site: site.name ?? null,
    pageUrl: finding.pageUrl ?? null,
    rule: finding.rule ?? null
  };
  saveNightSummary(runDir, night);
  const gaveUp = attempts >= MAX_FINDING_ATTEMPTS;
  return {
    attempts,
    gaveUp,
    ...(gaveUp ? { gaveUpReason: gaveUpReasonFor(lastReason) } : { gaveUpReason: null })
  };
}

export function clearFindingAttempts({ runDir, site, finding }) {
  if (!runDir) return;
  const night = loadOrCreateNightSummary(runDir);
  const key = findingAttemptKey(site, finding);
  if (!night.attempts?.[key]) return;
  delete night.attempts[key];
  saveNightSummary(runDir, night);
}
