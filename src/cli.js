#!/usr/bin/env node
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { clearActiveRuntime, getActiveRuntime } from "./active-runtime.js";
import { loadConfig } from "./config.js";
import { runNightlightLoop } from "./loop.js";
import { RunLog } from "./run-log.js";
import { runNightlight } from "./runner.js";
import { killActiveTirionProcesses } from "./tirion.js";

const envPath = resolve(process.cwd(), ".env");
if (existsSync(envPath)) {
  try {
    process.loadEnvFile(envPath);
  } catch (err) {
    console.error(`could not load .env: ${err.message}`);
  }
}

const HELP = `Nightlight - overnight website audit and safe-fix crew

Usage:
  npm start -- [options]

Options:
  --dry-run         Scan and report, but skip Tirion, commits and pushes
  --loop            Repeat the full cycle until the --hours limit
  --hours <n>       Hours to keep looping (default 8 with --loop)
  --run-id <id>     Use or resume a specific run id
  --sites <path>    Path to sites.json (default sites.json)
  -h, --help        Show this help

Environment: see .env.example (OMEGA_MODEL, GEMINI_API_KEY, OPENROUTER_API_KEY,
MAX_MODEL_CALLS, MAX_TIRION_CALLS, HEARTBEAT_INTERVAL_MS, TIRION_BIN, TIRION_TIMEOUT_MS,
NIGHTLIGHT_CYCLE_MINUTES, LOOP_DELAY_MS, NIGHTLIGHT_SITES, NIGHTLIGHT_RUN_ID, GH_TOKEN).
`;

export function parseCliArgs(argv) {
  const parsed = parseArgs({
    args: argv,
    allowPositionals: false,
    options: {
      loop: { type: "boolean", default: false },
      hours: { type: "string" },
      "dry-run": { type: "boolean", default: false },
      "run-id": { type: "string" },
      sites: { type: "string" },
      help: { type: "boolean", short: "h", default: false }
    }
  });
  const values = parsed.values;
  return {
    loop: values.loop,
    hours: values.hours,
    dryRun: values["dry-run"],
    runId: values["run-id"],
    sites: values.sites,
    help: values.help
  };
}

function sleep(ms) {
  return new Promise((resolvePromise) => setTimeout(resolvePromise, ms));
}

async function sleepWithHeartbeat(ms, { intervalMs, filePath, now }) {
  if (ms <= 0) return;
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) {
    await sleep(ms);
    return;
  }
  const log = new RunLog({ filePath, now });
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    const wait = Math.min(intervalMs, deadline - Date.now());
    await sleep(wait);
    if (Date.now() >= deadline) break;
    log.append({ agent: "system", description: "heartbeat: waiting for next cycle" });
  }
}

function printResult(result) {
  if (result.status === "paused") {
    const where = result.paused?.at ?? "unknown step";
    console.log(`paused cleanly: ${result.paused?.message ?? "budget exhausted"} at ${where}`);
    console.log(`durable state: .nightlight/omega/runs.json and ${result.reportDir}/run.log`);
    console.log("raise MAX_MODEL_CALLS and rerun the same command to resume from the saved step.");
    return;
  }
  if (result.alreadyComplete) {
    console.log(`run ${result.runId} is already complete (${result.reportDir})`);
    return;
  }
  console.log(`run ${result.runId} complete`);
  console.log(`report: ${result.reportPath}`);
}

export function stopOnSignal(signal, { exit = (code) => process.exit(code) } = {}) {
  const code = signal === "SIGINT" ? 130 : 143;
  const runtime = getActiveRuntime();
  try {
    if (runtime?.runLog) {
      const step = runtime.runLog.step;
      try {
        runtime.runLog.append({
          agent: "system",
          description: `stopping on ${signal} at step ${step}`
        });
      } catch {
        // Keep trying to shut down even when the log cannot be written.
      }
    }
    try {
      killActiveTirionProcesses("SIGKILL");
    } catch {
      // No live Tirion group.
    }
    try {
      runtime?.releaseLock?.();
    } catch {
      // The lock is already gone.
    }
    clearActiveRuntime(runtime);
  } finally {
    exit(code);
  }
}

export function installSignalHandlers({ processRef = process, exit } = {}) {
  let stopped = false;
  const handler = (signal) => {
    if (stopped) return;
    stopped = true;
    stopOnSignal(signal, exit ? { exit } : {});
  };
  const onTerm = () => handler("SIGTERM");
  const onInt = () => handler("SIGINT");
  processRef.on("SIGTERM", onTerm);
  processRef.on("SIGINT", onInt);
  return () => {
    processRef.removeListener?.("SIGTERM", onTerm);
    processRef.removeListener?.("SIGINT", onInt);
  };
}

export async function main() {
  const args = parseCliArgs(process.argv.slice(2));
  if (args.help) {
    process.stdout.write(HELP);
    return;
  }
  const config = loadConfig({ args });
  if (!config.loop) {
    printResult(await runNightlight(config));
    return;
  }
  await runNightlightLoop({
    config,
    onResult: printResult,
    sleep: sleepWithHeartbeat
  });
}

const isEntry =
  Boolean(process.argv[1]) && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isEntry) {
  installSignalHandlers();
  main().catch((err) => {
    if (err?.code === "RUN_LOCK_HELD" || err?.exitCode === 75) {
      console.error(err.message);
      process.exitCode = 75;
      return;
    }
    console.error(`nightlight failed: ${err.message}`);
    process.exitCode = 1;
  });
}
