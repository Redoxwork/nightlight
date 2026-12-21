import { fingerprintFinding } from "./findings.js";

const SAFE_AXE_RULES = Object.freeze({
  "image-alt": "missing alt text",
  label: "missing form label",
  "html-has-lang": "missing html lang",
  "document-title": "missing document title",
  "color-contrast": "low colour contrast set in CSS"
});

const STATUS_ORDER = { queued: 0, "needs-human": 1 };
const IMPACT_ORDER = { critical: 0, serious: 1, moderate: 2, minor: 3 };

export function classifyFinding(finding) {
  if (finding.rule === "broken-internal-link") {
    if (finding.isInternal === true) {
      return { status: "queued", reason: "broken internal link" };
    }
    return { status: "needs-human", reason: "link check did not confirm the link is internal" };
  }
  if (finding.rule === "broken-external-link") {
    return { status: "needs-human", reason: "broken external link needs human verification" };
  }
  if (finding.rule === "broken-image") {
    return { status: "needs-human", reason: "broken image needs a human-selected replacement" };
  }
  if (finding.source === "axe" && Object.hasOwn(SAFE_AXE_RULES, finding.rule)) {
    return { status: "queued", reason: SAFE_AXE_RULES[finding.rule] };
  }
  return {
    status: "needs-human",
    reason: `rule "${finding.rule}" is not on the safe-fix allowlist`
  };
}

function compareFindings(left, right) {
  const statusDiff = (STATUS_ORDER[left.status] ?? 9) - (STATUS_ORDER[right.status] ?? 9);
  if (statusDiff !== 0) return statusDiff;
  const impactDiff = (IMPACT_ORDER[left.impact] ?? 9) - (IMPACT_ORDER[right.impact] ?? 9);
  if (impactDiff !== 0) return impactDiff;
  return (
    String(left.rule).localeCompare(String(right.rule)) ||
    String(left.pageUrl).localeCompare(String(right.pageUrl)) ||
    String(left.id).localeCompare(String(right.id))
  );
}

export function triageFindings(findings) {
  const classified = findings.map((finding) => {
    const verdict = classifyFinding(finding);
    return {
      ...finding,
      status: verdict.status,
      triageReason: verdict.reason
    };
  });
  classified.sort(compareFindings);
  const queuedFingerprints = new Set();
  for (const finding of classified) {
    if (finding.status !== "queued") continue;
    const fingerprint = fingerprintFinding(finding);
    if (queuedFingerprints.has(fingerprint) && !finding.regression) {
      finding.status = "needs-human";
      finding.triageReason = "duplicate finding already queued in this run";
      continue;
    }
    queuedFingerprints.add(fingerprint);
  }
  classified.sort(compareFindings);
  let queuedIndex = 0;
  const queuedTotal = classified.filter((finding) => finding.status === "queued").length;
  for (const finding of classified) {
    if (finding.status !== "queued") continue;
    queuedIndex += 1;
    finding.fixIndex = queuedIndex;
    finding.fixTotal = queuedTotal;
  }
  return classified;
}
