import { resolve } from "node:path";
import { loadRegressionWatch } from "./regression-watch.js";
import { RunLog } from "./run-log.js";
import { runNightlight } from "./runner.js";
import {
  existsWithin,
  readTextFileWithin,
  resolveRunPath,
  resolveWithin
} from "./safe-path.js";
import { writeJsonAtomic } from "./store.js";

export function loopStatePath(runDir) {
  const base = resolve(runDir);
  return resolveWithin(base, resolve(base, "loop.json"), "loop state path");
}

function loopLogPath(loopDir) {
  const base = resolve(loopDir);
  return resolveWithin(base, resolve(base, "run.log"), "run log path");
}

function emptyLoopState() {
  return { cycleInProgress: null, cyclesCompleted: 0, keptFingerprints: [], startedAt: null };
}

function normalizeLoopState(raw) {
  const state = emptyLoopState();
  if (!raw || typeof raw !== "object") return state;
  if (typeof raw.startedAt === "string" && Number.isFinite(Date.parse(raw.startedAt))) {
    state.startedAt = raw.startedAt;
  }
  if (Number.isInteger(raw.cyclesCompleted) && raw.cyclesCompleted > 0) {
    state.cyclesCompleted = raw.cyclesCompleted;
  }
  if (Array.isArray(raw.keptFingerprints)) {
    state.keptFingerprints = [...new Set(raw.keptFingerprints.filter((value) => typeof value === "string"))].sort(
      (a, b) => a.localeCompare(b)
    );
  }
  const inProgress = raw.cycleInProgress;
  if (inProgress && typeof inProgress === "object") {
    const number = Number(inProgress.number);
    const id = typeof inProgress.id === "string" ? inProgress.id : null;
    if (Number.isInteger(number) && number > 0 && id) {
      state.cycleInProgress = {
        number,
        id,
        startedAt: typeof inProgress.startedAt === "string" ? inProgress.startedAt : null
      };
    }
  }
  return state;
}

export function loadLoopState(runDir) {
  const filePath = loopStatePath(runDir);
  if (!existsWithin(runDir, filePath, "loop state path")) return emptyLoopState();
  try {
    return normalizeLoopState(JSON.parse(readTextFileWithin(runDir, filePath, "loop state path")));
  } catch {
    return emptyLoopState();
  }
}

export function saveLoopState(runDir, state) {
  const normalized = normalizeLoopState(state);
  writeJsonAtomic(loopStatePath(runDir), normalized, { baseDir: runDir });
  return normalized;
}

export function cycleRunIdFor(baseRunId, cycleNumber) {
  return cycleNumber <= 1 ? baseRunId : `${baseRunId}-cycle-${cycleNumber}`;
}

function mergeKeptFingerprints(state, rootDir) {
  const keys = new Set(state.keptFingerprints ?? []);
  const watch = loadRegressionWatch(rootDir);
  for (const entry of watch.fixes ?? []) {
    if (typeof entry.key === "string") keys.add(entry.key);
  }
  state.keptFingerprints = [...keys].sort((a, b) => a.localeCompare(b));
}

function appendLoopLog(loopDir, now, description) {
  const log = new RunLog({ filePath: loopLogPath(loopDir), baseDir: loopDir, now });
  return log.append({ agent: "system", description });
}

export async function runNightlightLoop({
  config,
  runCycle = runNightlight,
  onResult = () => {},
  sleep = async () => {},
  now = () => new Date()
}) {
  const rootDir = config.rootDir ?? process.cwd();
  const loopStartedAt = now().toISOString();
  const deadline = Date.now() + config.hours * 3_600_000;
  let baseRunId = config.runId ?? null;
  let loopDir = baseRunId ? resolveRunPath(rootDir, baseRunId) : null;
  let state = loopDir ? loadLoopState(loopDir) : emptyLoopState();
  if (loopDir && !state.startedAt) {
    state.startedAt = loopStartedAt;
    saveLoopState(loopDir, state);
  }
  let nextCycleNumber = null;
  let resumeCycleNumber = null;

  if (loopDir) {
    if (state.cycleInProgress) {
      nextCycleNumber = state.cycleInProgress.number;
      resumeCycleNumber = nextCycleNumber;
    } else if (state.cyclesCompleted > 0) {
      appendLoopLog(loopDir, now, "night shift resumed after restart");
      nextCycleNumber = state.cyclesCompleted + 1;
    } else {
      nextCycleNumber = 1;
    }
  }

  for (;;) {
    const cycleNumber = nextCycleNumber ?? state.cyclesCompleted + 1;
    const resumingThisCycle = resumeCycleNumber === cycleNumber;
    let cycleId = null;
    if (state.cycleInProgress?.number === cycleNumber && state.cycleInProgress.id) {
      cycleId = state.cycleInProgress.id;
    } else if (baseRunId) {
      cycleId = cycleRunIdFor(baseRunId, cycleNumber);
    }

    if (loopDir && cycleId) {
      if (!(state.cycleInProgress?.number === cycleNumber && state.cycleInProgress.id === cycleId)) {
        state.cycleInProgress = { number: cycleNumber, id: cycleId, startedAt: now().toISOString() };
        saveLoopState(loopDir, state);
      }
    }

    const cycleOptions = loopDir
      ? {
          ...config,
          runId: cycleId,
          nightRunId: baseRunId ?? cycleId,
          runDir: loopDir,
          logFilePath: loopLogPath(loopDir),
          cycleNumber,
          cycleStartedAt: state.cycleInProgress?.startedAt ?? now().toISOString(),
          ...(resumingThisCycle ? { resumingCycle: true } : {})
        }
      : { ...config };
    const result = await runCycle(cycleOptions);
    onResult(result);

    if (!loopDir) {
      loopDir = result.reportDir ?? resolveRunPath(rootDir, result.runId);
      baseRunId = result.runId ?? baseRunId;
      state = loadLoopState(loopDir);
      if (!state.startedAt) state.startedAt = loopStartedAt;
      if (result.status === "paused") {
        state.cycleInProgress = {
          number: 1,
          id: result.runId,
          startedAt: now().toISOString()
        };
        saveLoopState(loopDir, state);
        return result;
      }
      if (result.status !== "complete" && !result.alreadyComplete) return result;
      state.cyclesCompleted = Math.max(state.cyclesCompleted, 1);
      state.cycleInProgress = null;
      mergeKeptFingerprints(state, rootDir);
      saveLoopState(loopDir, state);
    } else if (result.status === "paused") {
      return result;
    } else if (result.status === "complete" || result.alreadyComplete) {
      if (result.alreadyComplete && !resumingThisCycle && state.cyclesCompleted === 0) {
        appendLoopLog(loopDir, now, "night shift resumed after restart");
      }
      state.cyclesCompleted = Math.max(state.cyclesCompleted, cycleNumber);
      state.cycleInProgress = null;
      mergeKeptFingerprints(state, rootDir);
      saveLoopState(loopDir, state);
    } else {
      return result;
    }

    resumeCycleNumber = null;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return result;
    const cycleMs = Math.max(0, config.cycleMs ?? config.loopDelayMs ?? 0);
    await sleep(Math.min(cycleMs, remaining), {
      intervalMs: config.heartbeatMs,
      filePath: loopLogPath(loopDir)
    });
    if (Date.now() >= deadline) return result;
    nextCycleNumber = state.cyclesCompleted + 1;
  }
}
