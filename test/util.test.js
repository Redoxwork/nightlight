import assert from "node:assert/strict";
import test from "node:test";
import {
  collapseRepeatedSlashes,
  slugify,
  stripEdgeHyphens,
  stripLeadingSlashes,
  stripTrailingSlashes
} from "../src/util.js";

test("slugify lowercases, hyphenates and trims edge hyphens", () => {
  assert.equal(slugify("  Crumb & Co Demo  "), "crumb-co-demo");
  assert.equal(slugify("---Nightlight---"), "nightlight");
  assert.equal(slugify("!!!"), "site");
  assert.equal(slugify("Upper CASE 123"), "upper-case-123");
  assert.equal(slugify("a".repeat(80)).length, 60);
});

test("string path helpers trim and collapse slash runs without regexes", () => {
  assert.equal(stripTrailingSlashes("/base/path///"), "/base/path");
  assert.equal(stripTrailingSlashes("///"), "");
  assert.equal(stripTrailingSlashes("/"), "");
  assert.equal(stripLeadingSlashes("///base/path"), "base/path");
  assert.equal(stripLeadingSlashes("path"), "path");
  assert.equal(collapseRepeatedSlashes("/base///about//page"), "/base/about/page");
  assert.equal(collapseRepeatedSlashes("//example.com//a"), "/example.com/a");
  assert.equal(stripEdgeHyphens("---a-b---"), "a-b");
  assert.equal(stripEdgeHyphens("---"), "");
});
