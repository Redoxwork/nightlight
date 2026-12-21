import { join } from "node:path";
import { gradeSite } from "./grading.js";
import { writeTextAtomic } from "./store.js";
import { cleanErrorText, escapeHtml } from "./util.js";

export function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return "0s";
  const totalSeconds = Math.round(ms / 1000);
  const hours = Math.floor(totalSeconds / 3600);
  const minutes = Math.floor((totalSeconds % 3600) / 60);
  const seconds = totalSeconds % 60;
  if (hours > 0) return `${hours}h ${minutes}m`;
  if (minutes > 0) return `${minutes}m ${seconds}s`;
  return `${seconds}s`;
}

function sitePageAudits(site) {
  return Object.entries(site.pages ?? {}).map(([url, page]) => ({
    site: site.name,
    siteSlug: site.slug,
    url,
    score: page.failed ? null : page.score ?? null,
    failed: Boolean(page.failed || page.error),
    error: page.error ? cleanErrorText(page.error) : null
  }));
}

function cleanedFinding(finding) {
  return {
    ...finding,
    ...(finding.reason ? { reason: cleanErrorText(finding.reason) } : {}),
    ...(finding.regressionDetail ? { regressionDetail: cleanErrorText(finding.regressionDetail) } : {})
  };
}

export function buildReportData(state, { now = new Date() } = {}) {
  const finishedAt = state.finishedAt ?? now.toISOString();
  const startedAt = state.startedAt ?? state.createdAt ?? finishedAt;
  const durationMs = Math.max(0, Date.parse(finishedAt) - Date.parse(startedAt));
  const sites = Object.values(state.sites ?? {}).map((site) => {
    const findings = (site.findings ?? []).map(cleanedFinding);
    const pageAudits = sitePageAudits(site);
    return {
      name: site.name,
      slug: site.slug,
      url: site.url,
      mode: site.mode ?? "fix",
      subdir: site.subdir ?? null,
      error: site.error ? cleanErrorText(site.error) : null,
      pages: Object.keys(site.pages ?? {}).length,
      grades: gradeSite(site.pages ?? {}),
      failedAudits: pageAudits.filter((page) => page.failed),
      findings,
      pushError: site.pushError ? cleanErrorText(site.pushError) : null,
      prUrl: site.prUrl ?? null,
      prError: site.prError ? cleanErrorText(site.prError) : null
    };
  });
  const allFindings = sites.flatMap((site) => site.findings);
  const byStatus = (status) => allFindings.filter((finding) => finding.status === status);
  return {
    runId: state.runId,
    status: state.status ?? "complete",
    dryRun: Boolean(state.dryRun),
    startedAt,
    finishedAt,
    durationMs,
    modelSpec: state.modelSpec ?? "echo",
    summary: state.reportSummary ?? "",
    stats: {
      durationMs,
      steps: state.stepCount ?? 0,
      modelCalls: state.modelCalls ?? 0,
      estimatedCostUsd: state.estimatedCostUsd ?? 0
    },
    sites,
    failedAudits: sites.flatMap((site) => site.failedAudits),
    regressions: allFindings.filter((finding) => finding.regression === true),
    kept: byStatus("fixed"),
    rejected: byStatus("rejected"),
    blocked: byStatus("blocked"),
    skipped: byStatus("skipped"),
    deferred: byStatus("deferred"),
    needsHuman: byStatus("needs-human")
  };
}

export function fallbackSummary(data) {
  return (
    `Audited ${data.sites.length} site(s): ${data.kept.length} fix(es) kept, ` +
    `${data.rejected.length} rejected, ${data.blocked.length} blocked, ${(data.deferred ?? []).length} deferred, ` +
    `${data.regressions.length} regression(s) and ${data.failedAudits.length} failed audit(s), ` +
    `and ${data.needsHuman.length} item(s) need human review.`
  );
}

export function buildSummaryPrompt(data) {
  const siteSummary = data.sites
    .map((site) => {
      const { beforeGrade, afterGrade } = site.grades;
      const suffix = site.error ? ` (scan error: ${site.error})` : "";
      return `${site.name}: grade ${beforeGrade} -> ${afterGrade}${suffix}`;
    })
    .join("; ");
  return (
    `Write a two-sentence executive summary of this overnight website audit for a morning report. ` +
    `Never ask questions. Use plain text only. Sites: ${siteSummary}. ` +
    `Fixes kept: ${data.kept.length}. Fixes rejected: ${data.rejected.length}. ` +
    `Fixes blocked: ${data.blocked.length}. Needs human: ${data.needsHuman.length}. ` +
    `Regressions: ${data.regressions.length}. Failed audits: ${data.failedAudits.length}. ` +
    `Duration: ${formatDuration(data.durationMs)}. Model calls: ${data.stats.modelCalls}.`
  );
}

function mdCell(value) {
  return String(value ?? "")
    .replace(/\|/g, "\\|")
    .replace(/\s+/g, " ")
    .trim();
}

function gradeLabel(grades) {
  const before = grades.before === null ? "N/A" : `${grades.beforeGrade} (${grades.before})`;
  const after = grades.after === null ? "N/A" : `${grades.afterGrade} (${grades.after})`;
  return `${before} -> ${after}`;
}

function siteNotes(site) {
  const notes = [];
  if (site.error) notes.push(`Scan error: ${cleanErrorText(site.error)}`);
  if (site.pushError) notes.push(`Push warning: ${cleanErrorText(site.pushError)}`);
  if (site.prError) notes.push(`PR warning: ${cleanErrorText(site.prError)}`);
  if (site.prUrl) notes.push(`PR: ${site.prUrl}`);
  return notes.join("; ");
}

function markdownTable(headers, rows) {
  if (rows.length === 0) return "_None._\n";
  const headerLine = `| ${headers.map((header) => mdCell(header)).join(" | ")} |`;
  const separator = `| ${headers.map(() => "---").join(" | ")} |`;
  const body = rows.map((row) => `| ${row.map((cell) => mdCell(cell)).join(" | ")} |`);
  return `${[headerLine, separator, ...body].join("\n")}\n`;
}

export function renderMarkdown(data) {
  const lines = [];
  lines.push("# Nightlight Morning Report", "");
  lines.push(
    `Run \`${data.runId}\` · Status: **${data.status}** · Mode: **${data.dryRun ? "dry-run" : "live"}**`,
    ""
  );
  if (data.summary) lines.push(data.summary, "");
  lines.push("## Site grades", "");
  lines.push(
    markdownTable(
      ["Site", "Pages", "Before -> After", "Notes"],
      data.sites.map((site) => [
        site.name,
        site.pages,
        gradeLabel(site.grades),
        siteNotes(site)
      ])
    )
  );
  lines.push("## Failed audits", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Error"],
      data.failedAudits.map((audit) => [
        audit.site,
        audit.url,
        cleanErrorText(audit.error ?? "scan failed")
      ])
    )
  );
  lines.push("## Regressions", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Detail"],
      data.regressions.map((finding) => [
        finding.site,
        finding.pageUrl,
        finding.rule,
        cleanErrorText(finding.regressionDetail ?? finding.triageReason ?? "previously fixed issue reappeared")
      ])
    )
  );
  lines.push("## Fixes kept", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Summary"],
      data.kept.map((finding) => [
        finding.site,
        finding.pageUrl,
        finding.rule,
        finding.triageReason ?? finding.help ?? ""
      ])
    )
  );
  lines.push("## Fixes rejected", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Why"],
      data.rejected.map((finding) => [
        finding.site,
        finding.pageUrl,
        finding.rule,
        cleanErrorText(finding.reason ?? "")
      ])
    )
  );
  lines.push("## Fixes blocked", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Why"],
      data.blocked.map((finding) => [
        finding.site,
        finding.pageUrl,
        finding.rule,
        cleanErrorText(finding.reason ?? "")
      ])
    )
  );
  if (data.skipped.length > 0) {
    lines.push("## Skipped (dry run)", "");
    lines.push(
      markdownTable(
        ["Site", "Page", "Rule", "Why"],
        data.skipped.map((finding) => [
          finding.site,
          finding.pageUrl,
          finding.rule,
          cleanErrorText(finding.reason ?? "")
        ])
      )
    );
  }
  const deferred = data.deferred ?? [];
  if (deferred.length > 0) {
    lines.push("## Deferred (Tirion budget reached)", "");
    lines.push(
      markdownTable(
        ["Site", "Page", "Rule", "Why"],
        deferred.map((finding) => [
          finding.site,
          finding.pageUrl,
          finding.rule,
          cleanErrorText(finding.reason ?? "Tirion budget reached")
        ])
      )
    );
  }
  lines.push("## Needs human", "");
  lines.push(
    markdownTable(
      ["Site", "Page", "Rule", "Why"],
      data.needsHuman.map((finding) => [
        finding.site,
        finding.pageUrl,
        finding.rule,
        finding.triageReason ?? finding.reason ?? ""
      ])
    )
  );
  lines.push("## Run stats", "");
  lines.push(`- Duration: ${formatDuration(data.stats.durationMs)} (${data.durationMs} ms)`);
  lines.push(`- Steps: ${data.stats.steps}`);
  lines.push(`- Model calls: ${data.stats.modelCalls} (${data.modelSpec})`);
  lines.push(`- Estimated cost: $${data.stats.estimatedCostUsd.toFixed(4)}`);
  lines.push("");
  return lines.join("\n");
}

function htmlGrade(value) {
  const grade = /^[A-F]$/.test(value) ? value : "NA";
  return `<span class="grade grade-${grade}">${escapeHtml(value)}</span>`;
}

function htmlTable(headers, rows, emptyText) {
  if (rows.length === 0) return `<p class="empty">${escapeHtml(emptyText)}</p>`;
  const head = headers.map((header) => `<th>${escapeHtml(header)}</th>`).join("");
  const body = rows
    .map((row) => `<tr>${row.map((cell) => `<td>${cell}</td>`).join("")}</tr>`)
    .join("\n");
  return `<table><thead><tr>${head}</tr></thead><tbody>${body}</tbody></table>`;
}

export function renderHtml(data) {
  const siteRows = data.sites.map((site) => [
    escapeHtml(site.name),
    escapeHtml(site.pages),
    `${htmlGrade(site.grades.beforeGrade)} <span class="score">${site.grades.before ?? "N/A"}</span> ` +
      `<span class="arrow">-&gt;</span> ${htmlGrade(site.grades.afterGrade)} ` +
      `<span class="score">${site.grades.after ?? "N/A"}</span>`,
    escapeHtml(siteNotes(site))
  ]);
  const findingRows = (items, key) =>
    items.map((finding) => [
      escapeHtml(finding.site),
      escapeHtml(finding.pageUrl),
      escapeHtml(finding.rule),
      escapeHtml(cleanErrorText(finding[key] ?? finding.reason ?? finding.help ?? ""))
    ]);
  const failedRows = data.failedAudits.map((audit) => [
    escapeHtml(audit.site),
    escapeHtml(audit.url),
    escapeHtml(cleanErrorText(audit.error ?? "scan failed"))
  ]);
  const sections = [
    ["Failed audits", failedRows, "No failed audits."],
    ["Regressions", findingRows(data.regressions, "regressionDetail"), "No regressions detected."],
    ["Fixes kept", findingRows(data.kept, "triageReason"), "No fixes were kept."],
    ["Fixes rejected", findingRows(data.rejected, "reason"), "No fixes were rejected."],
    ["Fixes blocked", findingRows(data.blocked, "reason"), "No fixes were blocked."],
    ["Needs human", findingRows(data.needsHuman, "triageReason"), "Nothing needs human review."]
  ];
  if (data.skipped.length > 0) {
    sections.splice(5, 0, ["Skipped (dry run)", findingRows(data.skipped, "reason"), "No fixes skipped."]);
  }
  const deferred = data.deferred ?? [];
  if (deferred.length > 0) {
    sections.splice(5, 0, [
      "Deferred (Tirion budget reached)",
      findingRows(deferred, "reason"),
      "No fixes were deferred."
    ]);
  }
  const sectionHtml = sections
    .map(
      ([title, rows, empty]) =>
        `<section><h2>${escapeHtml(title)}</h2>${htmlTable(["Site", "Page", "Rule", "Detail"], rows, empty)}</section>`
    )
    .join("\n");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Nightlight Morning Report ${escapeHtml(data.runId)}</title>
<style>
:root { --ink:#1b2430; --muted:#5c6b7a; --line:#dde4ea; --bg:#f4f7fa; --card:#fff; --accent:#1f6feb; }
* { box-sizing:border-box; }
body { margin:0; background:var(--bg); color:var(--ink); font:16px/1.5 system-ui,-apple-system,Segoe UI,Roboto,sans-serif; }
header { background:#14243a; color:#fff; padding:32px 24px; }
main { max-width:1040px; margin:0 auto; padding:24px; }
h1 { margin:0 0 8px; font-size:1.8rem; }
h2 { margin:28px 0 10px; font-size:1.25rem; }
.meta { color:#c7d4e2; font-size:.95rem; }
.card { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:18px; margin-top:18px; }
.summary { font-size:1.05rem; }
.stats { display:grid; grid-template-columns:repeat(auto-fit,minmax(170px,1fr)); gap:12px; margin-top:12px; }
.stat { background:var(--card); border:1px solid var(--line); border-radius:10px; padding:14px; }
.stat .label { color:var(--muted); font-size:.8rem; text-transform:uppercase; letter-spacing:.04em; }
.stat .value { font-size:1.35rem; font-weight:700; margin-top:4px; }
table { width:100%; border-collapse:collapse; margin-top:10px; font-size:.92rem; background:var(--card); }
th, td { text-align:left; padding:9px 10px; border-bottom:1px solid var(--line); vertical-align:top; word-break:break-word; }
th { color:var(--muted); font-size:.78rem; text-transform:uppercase; letter-spacing:.04em; }
.empty { color:var(--muted); font-style:italic; }
.grade { display:inline-block; min-width:28px; text-align:center; padding:2px 7px; border-radius:6px; font-weight:700; color:#fff; }
.grade-A { background:#1a7f37; } .grade-B { background:#2f8f5b; } .grade-C { background:#9a6700; }
.grade-D { background:#bc4c00; } .grade-F { background:#b42318; } .grade-NA { background:#6e7781; }
.score { color:var(--muted); font-size:.85rem; } .arrow { color:var(--muted); }
footer { color:var(--muted); text-align:center; padding:28px 16px; font-size:.85rem; }
</style>
</head>
<body>
<header>
  <h1>Nightlight Morning Report</h1>
  <div class="meta">Run ${escapeHtml(data.runId)} · Status ${escapeHtml(data.status)} · ${data.dryRun ? "Dry run" : "Live run"}</div>
</header>
<main>
  <div class="card summary">${escapeHtml(data.summary || fallbackSummary(data))}</div>
  <div class="stats">
    <div class="stat"><div class="label">Duration</div><div class="value">${escapeHtml(formatDuration(data.stats.durationMs))}</div></div>
    <div class="stat"><div class="label">Steps</div><div class="value">${escapeHtml(data.stats.steps)}</div></div>
    <div class="stat"><div class="label">Model calls</div><div class="value">${escapeHtml(data.stats.modelCalls)}</div></div>
    <div class="stat"><div class="label">Estimated cost</div><div class="value">$${escapeHtml(data.stats.estimatedCostUsd.toFixed(4))}</div></div>
  </div>
  <section class="card"><h2>Site grades</h2>${htmlTable(["Site", "Pages", "Before -&gt; After", "Notes"], siteRows, "No sites were audited.")}</section>
  ${sectionHtml.split("\n").map((chunk) => `<div class="card">${chunk}</div>`).join("\n")}
</main>
<footer>Nightlight · model ${escapeHtml(data.modelSpec)} · completed ${escapeHtml(data.finishedAt)}</footer>
</body>
</html>
`;
}

export function writeReports(runDir, data) {
  const markdownPath = join(runDir, "MORNING_REPORT.md");
  const htmlPath = join(runDir, "MORNING_REPORT.html");
  writeTextAtomic(markdownPath, `${renderMarkdown(data)}\n`, { baseDir: runDir });
  writeTextAtomic(htmlPath, renderHtml(data), { baseDir: runDir });
  return { markdownPath, htmlPath };
}
