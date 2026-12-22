import { changedPaths, cleanWorktree, hasWorkingChanges, prepareTargetRepo } from "./git.js";
import { runTirion } from "./tirion.js";
import { cleanErrorMessage, stripTrailingSlashes } from "./util.js";

export function buildFixBrief(site, finding) {
  const subdirRule = site.subdir
    ? `Keep every change inside the "${site.subdir}" directory; do not modify files outside it.`
    : null;
  return [
    `Fix one safe ${finding.rule} accessibility issue on ${finding.pageUrl} (site: ${site.name}).`,
    `Rule: ${finding.rule}`,
    finding.selector ? `Element selector: ${finding.selector}` : null,
    finding.html ? `Element HTML: ${finding.html}` : null,
    finding.targetUrl ? `Broken URL: ${finding.targetUrl}` : null,
    finding.failureSummary ? `Audit detail: ${finding.failureSummary}` : null,
    site.subdir ? `Repository subdirectory: ${site.subdir}` : null,
    subdirRule,
    "",
    "Make the smallest change in this repository that resolves this issue.",
    "Keep existing content and behaviour unchanged, and do not touch unrelated files.",
    "If you cannot resolve it safely, make no changes."
  ]
    .filter((line) => line !== null)
    .join("\n");
}

export function buildPullRequestTitle(site, keptFindings) {
  return `Nightlight: ${keptFindings.length} accessibility fixes for ${site.name}`;
}

export function buildPullRequestDescription(site, keptFindings) {
  const lines = [
    `Nightlight kept ${keptFindings.length} accessibility fix(es) for ${site.name} on branch ${site.branch}.`,
    "",
    "Kept fixes:"
  ];
  for (const finding of keptFindings) {
    const detail = cleanErrorMessage(finding.triageReason ?? finding.summary ?? finding.help ?? "", 200);
    lines.push(`- ${finding.rule} on ${finding.pageUrl}${detail ? `: ${detail}` : ""}`);
  }
  lines.push("");
  lines.push("This pull request stays a draft until the SonarQube quality gate passes.");
  return lines.join("\n");
}
function changesOutsideSubdir(dir, subdir) {
  const paths = changedPaths(dir);
  if (!paths) return { ok: false, reason: "could not read git status" };
  const prefix = `${stripTrailingSlashes(subdir)}/`;
  const outside = paths.filter((file) => file !== subdir && !file.startsWith(prefix));
  if (outside.length > 0) {
    return { ok: false, reason: `Tirion changed files outside subdir "${subdir}": ${outside.join(", ")}` };
  }
  return { ok: true, reason: null };
}

export async function applyFix({ rootDir, site, finding, branch, tirionBin, tirionTimeoutMs, tirionRunner = runTirion }) {
  const prepared = prepareTargetRepo({ rootDir, site, branch });
  if (!prepared.ok) {
    return { ok: false, status: "blocked", reason: prepared.reason, exitCode: null, tirionCalled: false };
  }
  const result = await tirionRunner({
    bin: tirionBin,
    targetDir: prepared.dir,
    prompt: buildFixBrief(site, finding),
    timeoutMs: tirionTimeoutMs
  });
  if (!result.ok) {
    cleanWorktree(prepared.dir);
    return {
      ok: false,
      status: "blocked",
      reason: result.reason,
      exitCode: result.exitCode ?? null,
      tirionCalled: true
    };
  }
  if (!hasWorkingChanges(prepared.dir)) {
    cleanWorktree(prepared.dir);
    return { ok: false, status: "blocked", reason: "Tirion exited 0 but made no changes", exitCode: 0, tirionCalled: true };
  }
  if (site.subdir) {
    const scope = changesOutsideSubdir(prepared.dir, site.subdir);
    if (!scope.ok) {
      cleanWorktree(prepared.dir);
      return { ok: false, status: "blocked", reason: scope.reason, exitCode: 0, tirionCalled: true };
    }
  }
  return { ok: true, dir: prepared.dir, branch: prepared.branch, tirionCalled: true };
}
