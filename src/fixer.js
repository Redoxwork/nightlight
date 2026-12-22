import { fingerprintFinding, fixCounts, isAlreadyFixedFinding } from "./findings.js";
import { changedPaths, cleanWorktree, hasWorkingChanges, prepareTargetRepo } from "./git.js";
import { runTirion } from "./tirion.js";
import { cleanErrorMessage, stripTrailingSlashes } from "./util.js";

const MAX_PR_BODY_CHARS = 60000;

function findingCountLabel(count) {
  return `${count} ${count === 1 ? "finding" : "findings"}`;
}

function findingDetail(finding) {
  return cleanErrorMessage(finding.triageReason ?? finding.summary ?? finding.help ?? finding.reason ?? "", 200);
}

function groupSolvedFindings(findings) {
  const groups = new Map();
  for (const finding of findings) {
    const solver =
      finding.solvedBy ??
      finding.fixId ??
      finding.id ??
      `${finding.pageUrl ?? ""}|${fingerprintFinding(finding)}`;
    let group = groups.get(solver);
    if (!group) {
      group = {
        solver,
        site: finding.site,
        pageUrl: finding.pageUrl,
        rules: [],
        detail: "",
        count: 0
      };
      groups.set(solver, group);
    }
    group.count += 1;
    if (finding.rule && !group.rules.includes(finding.rule)) group.rules.push(finding.rule);
    const detail = findingDetail(finding);
    const codeFix = !isAlreadyFixedFinding(finding);
    if (detail && (codeFix || !group.detail)) group.detail = detail;
  }
  return [...groups.values()];
}

function groupNeedsHumanFindings(findings) {
  const groups = new Map();
  for (const finding of findings) {
    const key = `${finding.siteSlug ?? finding.site ?? ""}|${finding.pageUrl ?? ""}|${finding.rule ?? ""}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        key,
        site: finding.site,
        pageUrl: finding.pageUrl,
        rule: finding.rule,
        details: [],
        count: 0
      };
      groups.set(key, group);
    }
    group.count += 1;
    const detail = cleanErrorMessage(finding.triageReason ?? finding.reason ?? "", 200);
    if (detail && !group.details.includes(detail)) group.details.push(detail);
  }
  return [...groups.values()].map((group) => ({
    ...group,
    detail: group.details.join("; ")
  }));
}

function truncatePrBody(body) {
  if (body.length < MAX_PR_BODY_CHARS) return body;
  const marker = "\n... (truncated to keep this pull request body under 60000 characters)";
  const budget = MAX_PR_BODY_CHARS - marker.length - 1;
  let cut = body.slice(0, budget);
  const lastNewline = cut.lastIndexOf("\n");
  if (lastNewline > 0) cut = cut.slice(0, lastNewline);
  return `${cut}${marker}`;
}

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
  const counts = fixCounts(keptFindings);
  if (counts.codeFixes === counts.solvedFindings) {
    return `Nightlight: ${counts.solvedFindings} accessibility fixes for ${site.name}`;
  }
  return `Nightlight: ${counts.label} for ${site.name}`;
}

export function buildPullRequestDescription(site, keptFindings, needsHumanFindings = []) {
  const counts = fixCounts(keptFindings);
  const solvedGroups = groupSolvedFindings(keptFindings);
  const needsGroups = groupNeedsHumanFindings(needsHumanFindings);
  const lines = [
    `Nightlight kept ${counts.codeFixes} code ${counts.codeFixes === 1 ? "fix" : "fixes"} for ${site.name} on branch ${site.branch}: ${counts.label}.`,
    "",
    "Findings solved:"
  ];
  if (solvedGroups.length === 0) lines.push("- None.");
  for (const group of solvedGroups) {
    const rules = group.rules.length > 0 ? group.rules.join(", ") : "finding";
    const detail = group.detail ? `: ${group.detail}` : "";
    lines.push(`- ${rules} on ${group.pageUrl}${detail} (${findingCountLabel(group.count)})`);
  }
  lines.push("", "Needs human:");
  if (needsGroups.length === 0) lines.push("- None.");
  for (const group of needsGroups) {
    const detail = group.detail ? `: ${group.detail}` : "";
    lines.push(`- ${group.rule} on ${group.pageUrl}${detail} (${findingCountLabel(group.count)})`);
  }
  lines.push("");
  lines.push("This pull request stays a draft until the SonarQube quality gate passes.");
  return truncatePrBody(lines.join("\n"));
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
