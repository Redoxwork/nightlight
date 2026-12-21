import { fingerprintFinding } from "./findings.js";
import { cleanWorktree, commitAll } from "./git.js";

export function evaluateRecheck({ finding, beforeFindings, afterFindings }) {
  const target = fingerprintFinding(finding);
  const before = new Set(beforeFindings ?? []);
  const after = new Set(afterFindings ?? []);
  if (after.has(target)) {
    return { kept: false, reason: `target violation still present: ${target}` };
  }
  const fresh = [...after].filter((fingerprint) => !before.has(fingerprint)).sort();
  if (fresh.length > 0) {
    return { kept: false, reason: `new violations on page: ${fresh.join(", ")}` };
  }
  return { kept: true, reason: null };
}

export async function gateFix({ finding, pageState, recheck, dir, dryRun }) {
  let recheckResult;
  try {
    recheckResult = await recheck();
  } catch (err) {
    if (!dryRun) cleanWorktree(dir);
    return { kept: false, reason: `re-check failed: ${err.message}` };
  }
  const afterFingerprints = (recheckResult.findings ?? []).map(fingerprintFinding);
  const verdict = evaluateRecheck({
    finding,
    beforeFindings: pageState?.findings ?? [],
    afterFindings: afterFingerprints
  });
  if (!verdict.kept) {
    if (!dryRun) cleanWorktree(dir);
    return { kept: false, reason: verdict.reason };
  }
  if (!dryRun) {
    const commit = commitAll(dir, `Nightlight fix: ${finding.rule} on ${finding.pageUrl}`);
    if (!commit.ok) {
      cleanWorktree(dir);
      return { kept: false, reason: commit.reason };
    }
  }
  return { kept: true, reason: null, score: recheckResult.score, findings: afterFingerprints };
}
