import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  buildReportData,
  buildSummaryPrompt,
  fallbackSummary,
  formatDuration,
  renderHtml,
  renderMarkdown,
  writeReports
} from "../src/reporter.js";

function sampleState() {
  return {
    runId: "2026-12-21T01-00-00-000Z",
    status: "complete",
    dryRun: false,
    modelSpec: "gemini:gemini-3.5-flash",
    createdAt: "2026-12-21T01:00:00.000Z",
    startedAt: "2026-12-21T01:00:00.000Z",
    finishedAt: "2026-12-21T01:12:30.000Z",
    stepCount: 12,
    modelCalls: 2,
    estimatedCostUsd: 0.0012,
    reportSummary: "One fix landed and one needs review.",
    sites: {
      example: {
        name: "Example <Site>",
        slug: "example",
        url: "https://example.com",
        phase: "rechecked",
        pages: {
          "https://example.com/": { initialScore: 75, score: 95, findings: [] }
        },
        findings: [
          {
            site: "Example <Site>",
            pageUrl: "https://example.com/",
            rule: "image-alt",
            status: "fixed",
            triageReason: "missing alt text"
          },
          {
            site: "Example <Site>",
            pageUrl: "https://example.com/",
            rule: "label",
            status: "rejected",
            reason: "new violations on page: label|form"
          },
          {
            site: "Example <Site>",
            pageUrl: "https://example.com/",
            rule: "button-name",
            status: "needs-human",
            triageReason: 'rule "button-name" is not on the safe-fix allowlist'
          }
        ]
      }
    }
  };
}

test("formatDuration renders seconds, minutes and hours", () => {
  assert.equal(formatDuration(0), "0s");
  assert.equal(formatDuration(45_000), "45s");
  assert.equal(formatDuration(125_000), "2m 5s");
  assert.equal(formatDuration(3_725_000), "1h 2m");
  assert.equal(formatDuration(-5), "0s");
});

test("buildReportData computes grades, status buckets and stats", () => {
  const data = buildReportData(sampleState());
  assert.equal(data.runId, "2026-12-21T01-00-00-000Z");
  assert.equal(data.sites.length, 1);
  assert.deepEqual(data.sites[0].grades, {
    before: 75,
    after: 95,
    beforeGrade: "C",
    afterGrade: "A"
  });
  assert.equal(data.kept.length, 1);
  assert.equal(data.rejected.length, 1);
  assert.equal(data.blocked.length, 0);
  assert.equal(data.needsHuman.length, 1);
  assert.equal(data.stats.durationMs, 750_000);
  assert.equal(data.stats.steps, 12);
  assert.equal(data.stats.modelCalls, 2);
  assert.equal(data.stats.estimatedCostUsd, 0.0012);
  assert.match(fallbackSummary(data), /1 fix\(es\) kept/);
  assert.match(buildSummaryPrompt(data), /Example <Site>: grade C -> A/);
});

test("markdown report includes grades, kept, rejected, needs-human and stats", () => {
  const markdown = renderMarkdown(buildReportData(sampleState()));
  assert.match(markdown, /# Nightlight Morning Report/);
  assert.match(markdown, /C \(75\) -> A \(95\)/);
  assert.match(markdown, /## Fixes kept/);
  assert.match(markdown, /image-alt/);
  assert.match(markdown, /## Fixes rejected/);
  assert.match(markdown, /new violations on page: label\\\|form/);
  assert.match(markdown, /## Needs human/);
  assert.match(markdown, /button-name/);
  assert.match(markdown, /Model calls: 2/);
  assert.match(markdown, /Estimated cost: \$0\.0012/);
});

test("html report is styled, escaped and lists every section", () => {
  const html = renderHtml(buildReportData(sampleState()));
  assert.match(html, /<!doctype html>/);
  assert.match(html, /<style>/);
  assert.match(html, /Example &lt;Site&gt;/);
  assert.equal(html.includes("Example <Site>"), false);
  assert.match(html, /grade-A/);
  assert.match(html, /Fixes kept/);
  assert.match(html, /Fixes rejected/);
  assert.match(html, /Needs human/);
  assert.match(html, /Estimated cost/);
});

test("writeReports writes both markdown and html files", () => {
  const dir = mkdtempSync(join(tmpdir(), "nightlight-report-"));
  try {
    const data = buildReportData(sampleState());
    const { markdownPath, htmlPath } = writeReports(dir, data);
    assert.equal(existsSync(markdownPath), true);
    assert.equal(existsSync(htmlPath), true);
    assert.match(readFileSync(markdownPath, "utf8"), /Nightlight Morning Report/);
    assert.match(readFileSync(htmlPath, "utf8"), /Nightlight Morning Report/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
