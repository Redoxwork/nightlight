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

export function mapFindingUrls(site, finding, mapUrl) {
  const pageUrl = typeof finding.pageUrl === "string" ? mapUrl(finding.pageUrl) : finding.pageUrl;
  const targetUrl = typeof finding.targetUrl === "string" ? mapUrl(finding.targetUrl) : finding.targetUrl;
  const pageChanged = pageUrl !== finding.pageUrl;
  const targetChanged = targetUrl !== finding.targetUrl;
  if (!pageChanged && !targetChanged) return finding;
  const mapped = { ...finding, pageUrl };
  if (finding.targetUrl !== undefined) mapped.targetUrl = targetUrl;
  if (targetChanged) {
    for (const key of ["selector", "help", "description", "failureSummary", "html"]) {
      if (typeof mapped[key] === "string" && mapped[key].includes(finding.targetUrl)) {
        mapped[key] = mapped[key].split(finding.targetUrl).join(targetUrl);
      }
    }
  }
  return { ...mapped, id: createFindingId(site.slug, mapped) };
}

export function isAlreadyFixedFinding(finding) {
  if (!finding) return false;
  if (finding.alreadyFixed === true) return true;
  if (finding.status === "already-fixed") return true;
  return /already fixed/i.test(finding.reason ?? "") || /already fixed/i.test(finding.triageReason ?? "");
}

export function isCodeFixFinding(finding) {
  if (!finding) return false;
  if (finding.codeFix === true) return true;
  if (finding.alreadyFixed === true) return false;
  if (finding.solvedBy && finding.id && finding.solvedBy !== finding.id) return false;
  return !isAlreadyFixedFinding(finding);
}

export function fixCounts(findings) {
  const solvedFindings = findings.length;
  const codeFixes = findings.filter(isCodeFixFinding).length;
  const codeLabel = `${codeFixes} ${codeFixes === 1 ? "code fix" : "code fixes"}`;
  const solvedLabel = `${solvedFindings} ${solvedFindings === 1 ? "finding" : "findings"} solved`;
  return {
    codeFixes,
    solvedFindings,
    label: `${codeLabel}, ${solvedLabel}`
  };
}

export function scoreFindings(findings) {
  const penalty = findings.reduce((total, finding) => {
    if (finding.source === "link-check") return total + LINK_CHECK_PENALTY;
    return total + (IMPACT_PENALTY[finding.impact] ?? 5);
  }, 0);
  return Math.max(0, 100 - penalty);
}
