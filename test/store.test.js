import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { CheckpointStore } from "../src/store.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "nightlight-store-"));

test("checkpoint store returns null when no checkpoint exists", () => {
  const dir = tempDir();
  try {
    const store = new CheckpointStore(join(dir, "nested", "checkpoint.json"));
    assert.equal(store.load(), null);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint store saves and loads state without leaving temp files", () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "runs", "run-1", "checkpoint.json");
    const store = new CheckpointStore(filePath);
    const state = { runId: "run-1", status: "running", stepCount: 7, findings: [1, 2, 3] };
    store.save(state);
    assert.deepEqual(store.load(), state);
    assert.deepEqual(readdirSync(join(dir, "runs", "run-1")), ["checkpoint.json"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint store overwrites atomically and keeps the latest step", () => {
  const dir = tempDir();
  try {
    const store = new CheckpointStore(join(dir, "checkpoint.json"));
    store.save({ stepCount: 1, progress: "scan" });
    store.save({ stepCount: 8, progress: "fix 7 of 12" });
    assert.deepEqual(store.load(), { stepCount: 8, progress: "fix 7 of 12" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint store moves a corrupt checkpoint aside and starts clean", () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "checkpoint.json");
    writeFileSync(filePath, "{not-json", "utf8");
    const store = new CheckpointStore(filePath);
    assert.equal(store.load(), null);
    const files = readdirSync(dir);
    assert.equal(files.length, 1);
    assert.match(files[0], /checkpoint\.json\.corrupt-/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("checkpoint store writes valid JSON with a trailing newline", () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "checkpoint.json");
    const store = new CheckpointStore(filePath);
    store.save({ hello: "world" });
    const raw = readFileSync(filePath, "utf8");
    assert.equal(raw.endsWith("\n"), true);
    assert.deepEqual(JSON.parse(raw), { hello: "world" });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
