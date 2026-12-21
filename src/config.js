import { resolve } from "node:path";
import { validateRunId } from "./safe-path.js";

export const DEFAULT_MAX_MODEL_CALLS = 50;
export const DEFAULT_MAX_TIRION_CALLS = 20;
export const DEFAULT_HEARTBEAT_MS = 300_000;
export const DEFAULT_TIRION_TIMEOUT_MS = 600_000;
export const DEFAULT_CYCLE_MINUTES = 20;
export const DEFAULT_LOOP_DELAY_MS = DEFAULT_CYCLE_MINUTES * 60_000;
export const DEFAULT_LOOP_HOURS = 8;
export const MAX_PAGES = 20;

export function parseIntegerEnv(env, name, fallback, minimum = 0) {
  const raw = env[name];
  if (raw === undefined || raw === "") return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) {
    throw new Error(`${name} must be an integer >= ${minimum}`);
  }
  return value;
}

function parseHours(value) {
  if (value === undefined) return DEFAULT_LOOP_HOURS;
  const hours = Number(value);
  if (!Number.isFinite(hours) || hours <= 0) {
    throw new Error("--hours must be a positive number");
  }
  return hours;
}

function parseCycle(env) {
  const raw = env.NIGHTLIGHT_CYCLE_MINUTES;
  if (raw !== undefined && raw !== "") {
    const minutes = Number(raw);
    if (!Number.isFinite(minutes) || minutes < 0) {
      throw new Error("NIGHTLIGHT_CYCLE_MINUTES must be a number >= 0");
    }
    return { cycleMinutes: minutes, cycleMs: Math.round(minutes * 60_000) };
  }
  const cycleMs = parseIntegerEnv(env, "LOOP_DELAY_MS", DEFAULT_LOOP_DELAY_MS);
  return { cycleMinutes: cycleMs / 60_000, cycleMs };
}

export function loadConfig({ env = process.env, args = {} } = {}) {
  const rootDir = process.cwd();
  const modelSpec = env.OMEGA_MODEL?.trim() || (env.GEMINI_API_KEY ? "gemini:gemini-3.5-flash" : "echo");
  const sitesPath = resolve(rootDir, args.sites ?? env.NIGHTLIGHT_SITES ?? "sites.json");
  const { cycleMinutes, cycleMs } = parseCycle(env);
  const runId = args.runId ?? env.NIGHTLIGHT_RUN_ID ?? null;
  if (runId !== null) validateRunId(runId);
  return {
    rootDir,
    sitesPath,
    modelSpec,
    maxModelCalls: parseIntegerEnv(env, "MAX_MODEL_CALLS", DEFAULT_MAX_MODEL_CALLS),
    maxTirionCalls: parseIntegerEnv(env, "MAX_TIRION_CALLS", DEFAULT_MAX_TIRION_CALLS),
    heartbeatMs: parseIntegerEnv(env, "HEARTBEAT_INTERVAL_MS", DEFAULT_HEARTBEAT_MS),
    tirionBin: env.TIRION_BIN?.trim() || "tirion",
    tirionTimeoutMs: parseIntegerEnv(env, "TIRION_TIMEOUT_MS", DEFAULT_TIRION_TIMEOUT_MS, 1),
    loopDelayMs: cycleMs,
    cycleMinutes,
    cycleMs,
    maxPages: MAX_PAGES,
    dryRun: Boolean(args.dryRun),
    loop: Boolean(args.loop),
    hours: parseHours(args.hours),
    runId
  };
}
