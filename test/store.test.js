import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { writeJsonAtomic, writeTextAtomic } from "../src/store.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "nightlight-store-"));

test("atomic text writer creates parent directories and leaves no temp file", () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "runs", "run-1", "report.md");
    writeTextAtomic(filePath, "# Report\n");
    assert.equal(readFileSync(filePath, "utf8"), "# Report\n");
    assert.deepEqual(readdirSync(join(dir, "runs", "run-1")), ["report.md"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("atomic JSON writer overwrites and keeps a trailing newline", () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "checkpoint.json");
    writeJsonAtomic(filePath, { stepCount: 1, progress: "scan" });
    writeJsonAtomic(filePath, { stepCount: 8, progress: "fix 7 of 12" });
    const raw = readFileSync(filePath, "utf8");
    assert.equal(raw.endsWith("\n"), true);
    assert.deepEqual(JSON.parse(raw), { stepCount: 8, progress: "fix 7 of 12" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
