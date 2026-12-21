import assert from "node:assert/strict";
import test from "node:test";
import { siteBasePath } from "../src/units.js";

test("siteBasePath strips trailing slashes from site URL pathnames", () => {
  assert.equal(siteBasePath("https://example.com/base///"), "/base");
  assert.equal(siteBasePath("https://example.com/"), "/");
  assert.equal(siteBasePath("https://example.com///"), "/");
});
