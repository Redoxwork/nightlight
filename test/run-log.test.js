import assert from "node:assert/strict";
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { RunLog } from "../src/run-log.js";

const tempDir = () => mkdtempSync(join(tmpdir(), "nightlight-log-"));

const readEntries = (filePath) =>
  readFileSync(filePath, "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));

test("log writer appends timestamped JSONL with step, agent and description", () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "run.log");
    const fixed = new Date("2026-12-21T01:02:03.000Z");
    const log = new RunLog({ filePath, now: () => fixed });
    const first = log.append({ agent: "scout", description: "scanned 3 pages" });
    const second = log.append({ agent: "triage", description: "queued 2 findings" });
    assert.equal(first.step, 1);
    assert.equal(second.step, 2);
    const entries = readEntries(filePath);
    assert.deepEqual(entries, [
      {
        step: 1,
        timestamp: "2026-12-21T01:02:03.000Z",
        agent: "scout",
        description: "scanned 3 pages"
      },
      {
        step: 2,
        timestamp: "2026-12-21T01:02:03.000Z",
        agent: "triage",
        description: "queued 2 findings"
      }
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("log writer resumes step numbering and keeps earlier lines", () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "run.log");
    const firstLog = new RunLog({ filePath });
    firstLog.append({ agent: "scout", description: "scan" });
    firstLog.append({ agent: "triage", description: "triage" });
    const resumedLog = new RunLog({ filePath });
    const entry = resumedLog.append({ agent: "fixer", description: "fix 1 of 2" });
    assert.equal(entry.step, 3);
    const entries = readEntries(filePath);
    assert.deepEqual(
      entries.map((item) => [item.step, item.agent]),
      [
        [1, "scout"],
        [2, "triage"],
        [3, "fixer"]
      ]
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("log writer ignores a torn trailing line when resuming", () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "run.log");
    const log = new RunLog({ filePath });
    log.append({ agent: "scout", description: "first" });
    const raw = readFileSync(filePath, "utf8");
    appendFileSync(filePath, '{"step":2,"broken"\n');
    const resumed = new RunLog({ filePath });
    assert.equal(resumed.append({ agent: "triage", description: "second" }).step, 2);
    assert.equal(readFileSync(filePath, "utf8").startsWith(raw), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("heartbeat writes a system entry at the configured interval and stops cleanly", async () => {
  const dir = tempDir();
  try {
    const filePath = join(dir, "run.log");
    const log = new RunLog({ filePath });
    log.append({ agent: "scout", description: "scan" });
    log.startHeartbeat({ intervalMs: 10, describe: () => "heartbeat: scanning" });
    await new Promise((resolve) => setTimeout(resolve, 45));
    log.stopHeartbeat();
    const entries = readEntries(filePath);
    const beats = entries.filter((entry) => entry.agent === "system");
    assert.ok(beats.length >= 1, "expected at least one heartbeat entry");
    assert.equal(beats[0].description, "heartbeat: scanning");
    const count = entries.length;
    await new Promise((resolve) => setTimeout(resolve, 25));
    assert.equal(readEntries(filePath).length, count);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
