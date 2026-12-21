import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fingerprintFinding } from "./findings.js";
import { cleanWorktree, commitAll, exportSubdirFromHead } from "./git.js";
import { localUrlForPage, startStaticServer } from "./local-site.js";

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

function findingForLocalAudit(finding, site, serverUrl) {
  if (finding.source === "link-check" && finding.targetUrl) {
    return { ...finding, targetUrl: localUrlForPage(serverUrl, site.url, finding.targetUrl) };
  }
  return finding;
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
    const basePath = new URL(site.url).pathname.replace(/\/+$/, "") || "/";
    server = await startStaticServer({ root: unfixedDir, basePath });
    const localUrl = localUrlForPage(server.url, site.url, finding.pageUrl);
    const before = await recheckPage(localUrl);
    server.setRoot(join(dir, site.subdir));
    const after = await recheckPage(localUrl);
    const localFinding = findingForLocalAudit(finding, site, server.url);
    return await gateFix({
      finding: localFinding,
      pageState: {
        score: before.score,
        findings: (before.findings ?? []).map(fingerprintFinding)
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
