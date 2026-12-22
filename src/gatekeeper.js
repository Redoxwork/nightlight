import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintFinding, mapFindingUrls } from "./findings.js";
import { cleanWorktree, commitAll, exportSubdirFromHead } from "./git.js";
import { liveUrlForLocalPage, localUrlForPage, startStaticServer } from "./local-site.js";
import { stripTrailingSlashes } from "./util.js";

export function evaluateRecheck({ finding, beforeFindings, afterFindings }) {
  const target = fingerprintFinding(finding);
  const before = new Set(beforeFindings ?? []);
  const after = new Set(afterFindings ?? []);
  if (after.has(target)) {
    return { kept: false, reason: `target violation still present: ${target}` };
  }
  const fresh = [...after].filter((fingerprint) => !before.has(fingerprint)).sort((a, b) => a.localeCompare(b));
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
  if (finding.source === "link-check" && recheckResult?.checks?.linkCheck === false) {
    if (!dryRun) cleanWorktree(dir);
    return { kept: false, reason: `re-check could not run link check for ${fingerprintFinding(finding)}` };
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
  return {
    kept: true,
    reason: null,
    score: recheckResult.score,
    findings: afterFingerprints,
    linkCheckAvailable: recheckResult?.checks?.linkCheck !== false
  };
}

export async function gateSubdirFix({ site, finding, dir, dryRun, recheckPage }) {
  const unfixedDir = mkdtempSync(join(tmpdir(), "nightlight-unfixed-"));
  let server = null;
  try {
    const exported = exportSubdirFromHead({ dir, subdir: site.subdir, destDir: unfixedDir });
    if (!exported.ok) {
      if (!dryRun) cleanWorktree(dir);
      return { kept: false, reason: `re-check failed: ${exported.reason}` };
    }
    const basePath = stripTrailingSlashes(new URL(site.url).pathname) || "/";
    server = await startStaticServer({ root: unfixedDir, basePath });
    const mapUrl = (url) => (typeof url === "string" ? liveUrlForLocalPage(server.url, site.url, url) : url);
    const mapRecheck = (result) => {
      const mapped = {
        ...result,
        url: mapUrl(result.url),
        findings: (result.findings ?? []).map((item) => mapFindingUrls(site, item, mapUrl))
      };
      if (result.checks) {
        Object.defineProperty(mapped, "checks", { value: result.checks, enumerable: false });
      }
      return mapped;
    };
    const localUrl = localUrlForPage(server.url, site.url, finding.pageUrl);
    const localSite = { ...site, url: localUrl, localCopy: true };
    const before = mapRecheck(await recheckPage(localUrl, localSite));
    const beforeFingerprints = (before.findings ?? []).map(fingerprintFinding);
    if (!beforeFingerprints.includes(fingerprintFinding(finding))) {
      if (!dryRun) cleanWorktree(dir);
      return { kept: false, reason: "issue not reproduced in the local copy" };
    }
    server.setRoot(join(dir, site.subdir));
    const after = mapRecheck(await recheckPage(localUrl, localSite));
    return await gateFix({
      finding,
      pageState: {
        score: before.score,
        findings: beforeFingerprints
      },
      recheck: async () => after,
      dir,
      dryRun
    });
  } catch (err) {
    if (!dryRun) cleanWorktree(dir);
    return { kept: false, reason: `re-check failed: ${err.message}` };
  } finally {
    if (server) await server.close();
    rmSync(unfixedDir, { recursive: true, force: true });
  }
}
