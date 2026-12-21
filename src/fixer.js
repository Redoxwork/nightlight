import { cleanWorktree, hasWorkingChanges, prepareTargetRepo } from "./git.js";
import { runTirion } from "./tirion.js";

export function buildFixBrief(site, finding) {
  return [
    `Fix one safe ${finding.rule} accessibility issue on ${finding.pageUrl} (site: ${site.name}).`,
    `Rule: ${finding.rule}`,
    finding.selector ? `Element selector: ${finding.selector}` : null,
    finding.html ? `Element HTML: ${finding.html}` : null,
    finding.targetUrl ? `Broken URL: ${finding.targetUrl}` : null,
    finding.failureSummary ? `Audit detail: ${finding.failureSummary}` : null,
    "",
    "Make the smallest change in this repository that resolves this issue.",
    "Keep existing content and behaviour unchanged, and do not touch unrelated files.",
    "If you cannot resolve it safely, make no changes."
  ]
    .filter((line) => line !== null)
    .join("\n");
}

export async function applyFix({ rootDir, site, finding, branch, tirionBin, tirionTimeoutMs, tirionRunner = runTirion }) {
  const prepared = prepareTargetRepo({ rootDir, site, branch });
  if (!prepared.ok) {
    return { ok: false, status: "blocked", reason: prepared.reason, exitCode: null };
  }
  const result = await tirionRunner({
    bin: tirionBin,
    targetDir: prepared.dir,
    prompt: buildFixBrief(site, finding),
    timeoutMs: tirionTimeoutMs
  });
  if (!result.ok) {
    cleanWorktree(prepared.dir);
    return { ok: false, status: "blocked", reason: result.reason, exitCode: result.exitCode ?? null };
  }
  if (!hasWorkingChanges(prepared.dir)) {
    cleanWorktree(prepared.dir);
    return { ok: false, status: "blocked", reason: "Tirion exited 0 but made no changes", exitCode: 0 };
  }
  return { ok: true, dir: prepared.dir, branch: prepared.branch };
}
