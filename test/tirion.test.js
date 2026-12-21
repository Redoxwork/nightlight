import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { runTirion } from "../src/tirion.js";

function fakeChild({ emitExitOnKill = true } = {}) {
  const child = new EventEmitter();
  const handlers = {};
  const killedSignals = [];
  child.stdout = { on: (_event, callback) => { handlers.stdout = callback; } };
  child.stderr = { on: (_event, callback) => { handlers.stderr = callback; } };
  child.kill = (signal) => {
    killedSignals.push(signal);
    if (emitExitOnKill) child.emit("exit", null, signal);
  };
  return {
    child,
    writeStdout: (text) => handlers.stdout?.(text),
    writeStderr: (text) => handlers.stderr?.(text),
    killedSignals
  };
}

test("runTirion passes the required headless flags detached and reports success", async () => {
  const fake = fakeChild();
  let captured = null;
  const promise = runTirion({
    bin: "tirion-test",
    targetDir: "/tmp/target",
    prompt: "fix alt text",
    timeoutMs: 5_000,
    spawnImpl: (bin, args, options) => {
      captured = { bin, args, options };
      return fake.child;
    }
  });
  fake.writeStdout("hello");
  fake.writeStderr("warn");
  fake.child.emit("exit", 0, null);
  const result = await promise;
  assert.equal(result.ok, true);
  assert.equal(result.exitCode, 0);
  assert.equal(result.stdout, "hello");
  assert.equal(result.stderr, "warn");
  assert.equal(captured.bin, "tirion-test");
  assert.deepEqual(captured.args, [
    "--cd",
    "/tmp/target",
    "--mode",
    "build",
    "--access",
    "workspace",
    "--prompt-permission-mode",
    "allow-and-record",
    "--prompt",
    "fix alt text"
  ]);
  assert.equal(captured.options.cwd, "/tmp/target");
  assert.equal(captured.options.detached, true);
});

test("runTirion reports a non-zero exit code", async () => {
  const fake = fakeChild();
  const promise = runTirion({
    targetDir: "/tmp/target",
    prompt: "fix",
    timeoutMs: 5_000,
    spawnImpl: () => fake.child
  });
  fake.child.emit("exit", 2, null);
  const result = await promise;
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 2);
  assert.match(result.reason, /code 2/);
});

test("runTirion sends SIGTERM then SIGKILL on timeout and reports the timeout", async () => {
  const fake = fakeChild({ emitExitOnKill: false });
  const result = await runTirion({
    targetDir: "/tmp/target",
    prompt: "fix",
    timeoutMs: 10,
    killGraceMs: 15,
    spawnImpl: () => fake.child
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /timed out after 10ms/);
  assert.deepEqual(fake.killedSignals, ["SIGTERM", "SIGKILL"]);
});

test("runTirion reports a timeout and settles on exit after SIGTERM", async () => {
  const fake = fakeChild();
  const result = await runTirion({
    targetDir: "/tmp/target",
    prompt: "fix",
    timeoutMs: 10,
    killGraceMs: 5_000,
    spawnImpl: () => fake.child
  });
  assert.equal(result.ok, false);
  assert.match(result.reason, /timed out after 10ms/);
  assert.equal(fake.killedSignals[0], "SIGTERM");
});

test("runTirion reports a missing executable", async () => {
  const fake = fakeChild();
  const promise = runTirion({
    bin: "missing-tirion",
    targetDir: "/tmp/target",
    prompt: "fix",
    timeoutMs: 5_000,
    spawnImpl: () => fake.child
  });
  const error = Object.assign(new Error("spawn missing-tirion ENOENT"), { code: "ENOENT" });
  fake.child.emit("error", error);
  const result = await promise;
  assert.equal(result.ok, false);
  assert.match(result.reason, /Tirion CLI not found: missing-tirion/);
});

test("runTirion reports a synchronous spawn failure and an error event", async () => {
  const thrown = await runTirion({
    targetDir: "/tmp/target",
    prompt: "fix",
    timeoutMs: 100,
    spawnImpl: () => {
      throw new Error("no spawn");
    }
  });
  assert.equal(thrown.ok, false);
  assert.match(thrown.reason, /could not start Tirion: no spawn/);

  const fake = fakeChild();
  const promise = runTirion({
    targetDir: "/tmp/target",
    prompt: "fix",
    timeoutMs: 5_000,
    spawnImpl: () => fake.child
  });
  fake.child.emit("error", new Error("crashed"));
  const eventFailure = await promise;
  assert.equal(eventFailure.ok, false);
  assert.match(eventFailure.reason, /Tirion failed to start: crashed/);
});
