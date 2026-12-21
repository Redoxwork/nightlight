import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fingerprintFinding } from "./findings.js";
import { writeJsonAtomic } from "./store.js";

export function regressionWatchPath(rootDir) {
  return join(rootDir, ".nightlight", "regression-watch.json");
}

export function loadRegressionWatch(rootDir) {
  const filePath = regressionWatchPath(rootDir);
  if (!existsSync(filePath)) return { fixes: [] };
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return { fixes: Array.isArray(parsed?.fixes) ? parsed.fixes : [] };
  } catch {
    return { fixes: [] };
  }
}

export function saveRegressionWatch(rootDir, watch) {
  writeJsonAtomic(regressionWatchPath(rootDir), { fixes: watch.fixes ?? [] }, { baseDir: rootDir });
}

export function fixKeyFor(siteSlug, finding) {
  return `${siteSlug}|${finding.pageUrl}|${fingerprintFinding(finding)}`;
}

export function recordKeptFix(watch, site, finding, at = new Date().toISOString()) {
  const key = fixKeyFor(site.slug, finding);
  const existing = watch.fixes.find((entry) => entry.key === key);
  if (existing) {
    existing.lastFixedAt = at;
    if (site.branch) existing.branch = site.branch;
    return watch;
  }
  watch.fixes.push({
    key,
    siteSlug: site.slug,
    site: site.name,
    branch: site.branch ?? null,
    pageUrl: finding.pageUrl,
    rule: finding.rule,
    source: finding.source ?? null,
    selector: finding.selector ?? null,
    targetUrl: finding.targetUrl ?? null,
    firstFixedAt: at,
    lastFixedAt: at
  });
  return watch;
}

export function markRegressions(site, findings, watch) {
  const entries = new Map(
    (watch.fixes ?? [])
      .filter(
        (entry) =>
          entry.siteSlug === site.slug &&
          (entry.branch == null || site.branch == null || entry.branch === site.branch)
      )
      .map((entry) => [entry.key, entry])
  );
  let count = 0;
  for (const finding of findings) {
    const entry = entries.get(fixKeyFor(site.slug, finding));
    if (!entry) continue;
    finding.regression = true;
    finding.regressionDetail = `previously fixed on ${entry.firstFixedAt} and broken again`;
    count += 1;
  }
  return count;
}
