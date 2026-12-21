import assert from "node:assert/strict";
import test from "node:test";
import { classifyFinding, triageFindings } from "../src/triage.js";

const axeFinding = (rule, overrides = {}) => ({
  id: `${rule}-1`,
  site: "Example",
  pageUrl: "https://example.com/",
  source: "axe",
  rule,
  impact: "serious",
  ...overrides
});

test("safe axe rules are queued", () => {
  const cases = {
    "image-alt": "missing alt text",
    label: "missing form label",
    "html-has-lang": "missing html lang",
    "document-title": "missing document title",
    "color-contrast": "low colour contrast set in CSS"
  };
  for (const [rule, reason] of Object.entries(cases)) {
    assert.deepEqual(classifyFinding(axeFinding(rule)), { status: "queued", reason });
  }
});

test("unknown axe rules are marked needs-human", () => {
  const verdict = classifyFinding(axeFinding("button-name"));
  assert.equal(verdict.status, "needs-human");
  assert.match(verdict.reason, /not on the safe-fix allowlist/);
});

test("broken internal links are queued while external links and images are needs-human", () => {
  const base = {
    source: "link-check",
    impact: "serious",
    pageUrl: "https://example.com/",
    site: "Example"
  };
  assert.equal(
    classifyFinding({ ...base, rule: "broken-internal-link", isInternal: true }).status,
    "queued"
  );
  assert.equal(
    classifyFinding({ ...base, rule: "broken-internal-link", isInternal: false }).status,
    "needs-human"
  );
  assert.equal(classifyFinding({ ...base, rule: "broken-external-link" }).status, "needs-human");
  assert.equal(classifyFinding({ ...base, rule: "broken-image" }).status, "needs-human");
});

test("triage ranks queued before needs-human, by severity, and numbers queued fixes", () => {
  const findings = [
    axeFinding("button-name", { id: "risky", impact: "critical" }),
    axeFinding("image-alt", { id: "queued-minor", impact: "minor" }),
    axeFinding("document-title", { id: "queued-critical", impact: "critical" }),
    axeFinding("label", { id: "queued-serious", impact: "serious" })
  ];
  const triaged = triageFindings(findings);
  assert.deepEqual(
    triaged.map((finding) => finding.id),
    ["queued-critical", "queued-serious", "queued-minor", "risky"]
  );
  const queued = triaged.filter((finding) => finding.status === "queued");
  assert.deepEqual(
    queued.map((finding) => [finding.fixIndex, finding.fixTotal]),
    [
      [1, 3],
      [2, 3],
      [3, 3]
    ]
  );
  assert.equal(triaged.at(-1).status, "needs-human");
  assert.equal(triaged.at(-1).fixIndex, undefined);
});

test("triage queues a fingerprint once unless the repeat is a regression", () => {
  const duplicate = axeFinding("image-alt", { id: "dup-second", selector: "img.hero" });
  const unique = axeFinding("label", { id: "label-first", selector: "form input" });
  const triaged = triageFindings([
    axeFinding("image-alt", { id: "dup-first", selector: "img.hero" }),
    duplicate,
    unique,
    axeFinding("image-alt", { id: "regression", selector: "img.hero", regression: true })
  ]);
  const queued = triaged.filter((finding) => finding.status === "queued");
  assert.deepEqual(
    queued.map((finding) => finding.id).sort(),
    ["dup-first", "label-first", "regression"]
  );
  const deferred = triaged.find((finding) => finding.id === "dup-second");
  assert.equal(deferred.status, "needs-human");
  assert.match(deferred.triageReason, /duplicate/);
});
