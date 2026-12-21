import { createHash } from "node:crypto";

const IMPACT_PENALTY = {
  critical: 15,
  serious: 10,
  moderate: 5,
  minor: 2
};
const LINK_CHECK_PENALTY = 5;

export function fingerprintFinding(finding) {
  if (finding.source === "link-check") {
    return `${finding.rule}|${finding.targetUrl ?? ""}`;
  }
  return `${finding.rule}|${finding.selector ?? ""}`;
}

export function createFindingId(siteSlug, finding) {
  const raw = [
    siteSlug,
    finding.pageUrl,
    finding.rule,
    finding.selector ?? finding.targetUrl ?? "",
    finding.html ?? ""
  ].join("|");
  return createHash("sha256").update(raw).digest("hex").slice(0, 12);
}

export function scoreFindings(findings) {
  const penalty = findings.reduce((total, finding) => {
    if (finding.source === "link-check") return total + LINK_CHECK_PENALTY;
    return total + (IMPACT_PENALTY[finding.impact] ?? 5);
  }, 0);
  return Math.max(0, 100 - penalty);
}
