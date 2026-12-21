import assert from "node:assert/strict";
import test from "node:test";
import { evaluateRecheck } from "../src/gatekeeper.js";

const axeFinding = (overrides = {}) => ({
  id: "a1",
  source: "axe",
  rule: "image-alt",
  pageUrl: "https://example.com/",
  selector: "img.hero",
  ...overrides
});

test("gatekeeper keeps a fix when the target violation is gone and no new violations appear", () => {
  const finding = axeFinding();
  const verdict = evaluateRecheck({
    finding,
    beforeFindings: ["image-alt|img.hero", "label|form input"],
    afterFindings: ["label|form input"]
  });
  assert.deepEqual(verdict, { kept: true, reason: null });
});

test("gatekeeper rejects when the target violation is still present", () => {
  const finding = axeFinding();
  const verdict = evaluateRecheck({
    finding,
    beforeFindings: ["image-alt|img.hero"],
    afterFindings: ["image-alt|img.hero"]
  });
  assert.equal(verdict.kept, false);
  assert.match(verdict.reason, /still present/);
});

test("gatekeeper rejects when a new violation appears", () => {
  const finding = axeFinding();
  const verdict = evaluateRecheck({
    finding,
    beforeFindings: ["image-alt|img.hero"],
    afterFindings: ["label|form input"]
  });
  assert.equal(verdict.kept, false);
  assert.match(verdict.reason, /new violations/);
});

test("gatekeeper allows fixing one of several same-rule findings", () => {
  const finding = axeFinding();
  const verdict = evaluateRecheck({
    finding,
    beforeFindings: ["image-alt|img.hero", "image-alt|img.logo"],
    afterFindings: ["image-alt|img.logo"]
  });
  assert.equal(verdict.kept, true);
});

test("gatekeeper compares broken-link findings by target URL", () => {
  const finding = {
    id: "b1",
    source: "link-check",
    rule: "broken-internal-link",
    targetUrl: "https://example.com/old",
    pageUrl: "https://example.com/"
  };
  assert.equal(
    evaluateRecheck({
      finding,
      beforeFindings: ["broken-internal-link|https://example.com/old"],
      afterFindings: []
    }).kept,
    true
  );
});

test("gatekeeper sorts new violations with a string comparator", () => {
  const finding = axeFinding();
  const verdict = evaluateRecheck({
    finding,
    beforeFindings: [],
    afterFindings: ["z-rule|z-selector", "a-rule|a-selector", "m-rule|m-selector"]
  });
  assert.equal(verdict.kept, false);
  assert.match(verdict.reason, /a-rule\|a-selector, m-rule\|m-selector, z-rule\|z-selector/);
});
