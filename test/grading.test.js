import assert from "node:assert/strict";
import test from "node:test";
import { averageScore, gradeSite, scoreToGrade } from "../src/grading.js";

test("scoreToGrade maps scores to A-F grades at boundaries", () => {
  assert.equal(scoreToGrade(100), "A");
  assert.equal(scoreToGrade(90), "A");
  assert.equal(scoreToGrade(89.9), "B");
  assert.equal(scoreToGrade(80), "B");
  assert.equal(scoreToGrade(79.9), "C");
  assert.equal(scoreToGrade(70), "C");
  assert.equal(scoreToGrade(69.9), "D");
  assert.equal(scoreToGrade(60), "D");
  assert.equal(scoreToGrade(59.9), "F");
  assert.equal(scoreToGrade(0), "F");
  assert.equal(scoreToGrade(null), "N/A");
  assert.equal(scoreToGrade(Number.NaN), "N/A");
});

test("averageScore ignores missing scores and rounds to the nearest point", () => {
  assert.equal(averageScore([]), null);
  assert.equal(averageScore([null, Number.NaN]), null);
  assert.equal(averageScore([80, 90]), 85);
  assert.equal(averageScore([70, 81, null]), 76);
});

test("gradeSite reports before and after grades for a site", () => {
  const pages = {
    "https://example.com/": { initialScore: 60, score: 85 },
    "https://example.com/about": { initialScore: 80, score: 100 }
  };
  assert.deepEqual(gradeSite(pages), {
    before: 70,
    after: 93,
    beforeGrade: "C",
    afterGrade: "A"
  });
});

test("gradeSite handles an empty site", () => {
  assert.deepEqual(gradeSite({}), {
    before: null,
    after: null,
    beforeGrade: "N/A",
    afterGrade: "N/A"
  });
});
