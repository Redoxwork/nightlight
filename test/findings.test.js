import assert from "node:assert/strict";
import test from "node:test";
import { createFindingId, fingerprintFinding, scoreFindings } from "../src/findings.js";

test("scoreFindings subtracts impact penalties and clamps at zero", () => {
  assert.equal(scoreFindings([]), 100);
  assert.equal(scoreFindings([{ source: "axe", impact: "minor" }]), 98);
  assert.equal(scoreFindings([{ source: "axe", impact: "moderate" }]), 95);
  assert.equal(scoreFindings([{ source: "axe", impact: "serious" }]), 90);
  assert.equal(scoreFindings([{ source: "axe", impact: "critical" }]), 85);
  assert.equal(scoreFindings([{ source: "axe", impact: "unknown" }]), 95);
  assert.equal(scoreFindings([{ source: "link-check" }]), 95);
  assert.equal(
    scoreFindings([
      { source: "axe", impact: "critical" },
      { source: "axe", impact: "critical" },
      { source: "axe", impact: "critical" },
      { source: "axe", impact: "critical" },
      { source: "axe", impact: "critical" },
      { source: "axe", impact: "critical" },
      { source: "axe", impact: "critical" }
    ]),
    0
  );
});

test("fingerprintFinding distinguishes axe selectors and link-check targets", () => {
  assert.equal(
    fingerprintFinding({ source: "axe", rule: "image-alt", selector: "img.hero" }),
    "image-alt|img.hero"
  );
  assert.equal(
    fingerprintFinding({
      source: "link-check",
      rule: "broken-internal-link",
      targetUrl: "https://example.com/old"
    }),
    "broken-internal-link|https://example.com/old"
  );
});

test("createFindingId is deterministic and changes with the finding", () => {
  const finding = {
    pageUrl: "https://example.com/",
    rule: "image-alt",
    selector: "img.hero",
    html: "<img>"
  };
  const first = createFindingId("example", finding);
  assert.equal(first, createFindingId("example", finding));
  assert.notEqual(first, createFindingId("example", { ...finding, selector: "img.logo" }));
  assert.equal(first.length, 12);
});
