import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { loadLoopState, runNightlightLoop, saveLoopState } from "../src/loop.js";
import { acquireRunLock, lockPathFor } from "../src/run-lock.js";
import { RunLog } from "../src/run-log.js";
import { resolveRegularFile, resolveWithin, validateRunId } from "../src/safe-path.js";
import { writeJsonAtomic, writeTextAtomic } from "../src/store.js";

const tempDir = (prefix) => mkdtempSync(join(tmpdir(), prefix));

test("validateRunId accepts safe run ids and rejects traversal or invalid characters", () => {
  assert.equal(validateRunId("run-1"), "run-1");
  assert.equal(validateRunId("2026-12-21T01-00-00-000Z"), "2026-12-21T01-00-00-000Z");
  assert.equal(validateRunId("a".repeat(64)), "a".repeat(64));
  assert.equal(validateRunId("A1._-"), "A1._-");
  for (const bad of ["", "../escape", "a/b", ".hidden", "-dash", "has space", "a".repeat(65), null, 42]) {
    assert.throws(() => validateRunId(bad), /invalid run id/, `expected ${JSON.stringify(bad)} to be rejected`);
  }
});

test("resolveWithin keeps paths inside the base directory and rejects escapes", () => {
  const root = tempDir("nightlight-safe-path-");
  try {
    const base = join(root, "base");
    mkdirSync(base);
    assert.equal(resolveWithin(base, join(base, "sub", "file.txt")), join(base, "sub", "file.txt"));
    assert.equal(resolveWithin(base, "relative/file.txt"), join(base, "relative", "file.txt"));
    assert.throws(() => resolveWithin(base, join(root, "outside.txt")), /escapes allowed directory/);
    assert.throws(() => resolveWithin(base, "../outside.txt"), /escapes allowed directory/);
    assert.throws(() => resolveWithin(base, "/etc/passwd"), /escapes allowed directory/);
    assert.throws(() => resolveWithin(base, `${base}-evil/file.txt`), /escapes allowed directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("atomic store writes validate paths against the allowed base directory", () => {
  const root = tempDir("nightlight-safe-store-");
  try {
    const base = join(root, "base");
    mkdirSync(base);
    const reportPath = join(base, "runs", "run-1", "report.md");
    writeTextAtomic(reportPath, "# Report\n", { baseDir: base });
    assert.equal(readFileSync(reportPath, "utf8"), "# Report\n");
    const jsonPath = join(base, "runs", "run-1", "state.json");
    writeJsonAtomic(jsonPath, { ok: true }, { baseDir: base });
    assert.deepEqual(JSON.parse(readFileSync(jsonPath, "utf8")), { ok: true });
    const outside = join(root, "escaped.txt");
    assert.throws(() => writeTextAtomic(outside, "nope", { baseDir: base }), /escapes allowed directory/);
    assert.equal(existsSync(outside), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("RunLog rejects log paths outside its allowed base directory", () => {
  const root = tempDir("nightlight-safe-log-");
  try {
    const base = join(root, "base");
    mkdirSync(base);
    const logPath = join(base, "run.log");
    const log = new RunLog({ filePath: logPath, baseDir: base });
    log.append({ agent: "system", description: "ok" });
    assert.equal(existsSync(logPath), true);
    const outside = join(root, "escaped.log");
    assert.throws(() => new RunLog({ filePath: outside, baseDir: base }), /escapes allowed directory/);
    assert.equal(existsSync(outside), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("run ids are validated before lock or loop state files are touched", async () => {
  const root = tempDir("nightlight-safe-runid-");
  try {
    assert.throws(() => lockPathFor(root, "../escape"), /invalid run id/);
    assert.throws(() => acquireRunLock({ rootDir: root, runId: "../escape", heartbeatMs: 0 }), /invalid run id/);
    assert.equal(existsSync(join(root, "escape")), false);

    let called = false;
    await assert.rejects(
      () =>
        runNightlightLoop({
          config: { rootDir: root, runId: "../escape", hours: 1 },
          runCycle: () => {
            called = true;
            return { status: "complete" };
          }
        }),
      /invalid run id/
    );
    assert.equal(called, false);

    const runDir = join(root, "runs", "safe-run");
    saveLoopState(runDir, { keptFingerprints: ["b", "a", "b"], cyclesCompleted: 0 });
    assert.deepEqual(loadLoopState(runDir).keptFingerprints, ["a", "b"]);
    assert.equal(loadLoopState(runDir).cyclesCompleted, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("resolveRegularFile resolves files and rejects non-regular paths", () => {
  const root = tempDir("nightlight-safe-file-");
  try {
    const filePath = join(root, "sites.json");
    writeTextAtomic(filePath, "{}");
    assert.equal(resolveRegularFile(root, filePath), resolve(filePath));
    assert.throws(() => resolveRegularFile(root, root), /not a regular file/);
    assert.throws(() => resolveRegularFile(root, join(root, "missing.json")), /ENOENT/);
    assert.throws(() => resolveRegularFile(root, join(root, "..", "outside.json")), /escapes allowed directory/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
