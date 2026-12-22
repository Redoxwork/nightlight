import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join, resolve } from "node:path";
import { clearActiveRuntime, setActiveRuntime } from "./active-runtime.js";
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_MODEL_CALLS,
  DEFAULT_MAX_TIRION_CALLS,
  MAX_PAGES,
  parseIntegerEnv
} from "./config.js";
import { createCrewWorkflow, crewNodeDescriptions, CREW_STEP_ROLES, logAgentForStep } from "./crew.js";
import {
  buildRunConfig,
  createInitialState,
  nextCrewUnit,
  nightlightMeta,
  replayCrewRun
} from "./crew-state.js";
import { createModelClient } from "./model.js";
import {
  createCrewController,
  createCrewRuntime,
  createCrewWorker,
  createRunTraceSink,
  isBudgetExhaustedError,
  markBudgetPaused,
  openDurableStoreChecked
} from "./omega.js";
import { RunLog } from "./run-log.js";
import { acquireRunLock } from "./run-lock.js";
import { loadRegressionWatch } from "./regression-watch.js";
import { resolveRunPath } from "./safe-path.js";
import { createBrowserAuditor } from "./scout.js";
import { loadSites } from "./sites.js";
import { writeJsonAtomic } from "./store.js";
import { cleanErrorText } from "./util.js";
import { createCrewUnitContext } from "./units.js";

const MAX_STEP_ATTEMPTS = 3;

function activePointerPath(rootDir) {
  return join(rootDir, ".nightlight", "active-run.json");
}

function readActiveRun(rootDir) {
  const filePath = activePointerPath(rootDir);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    if (typeof parsed?.runId !== "string") return null;
    return {
      runId: parsed.runId,
      sitesPath: typeof parsed.sitesPath === "string" ? parsed.sitesPath : null,
      startedAt: typeof parsed.startedAt === "string" ? parsed.startedAt : null
    };
  } catch {
    return null;
  }
}

function writeActiveRun(rootDir, runId, sitesPath, startedAt, at) {
  writeJsonAtomic(
    activePointerPath(rootDir),
    {
      runId,
      sitesPath,
      startedAt,
      updatedAt: at
    },
    { baseDir: rootDir }
  );
}

function clearActiveRun(rootDir) {
  try {
    unlinkSync(activePointerPath(rootDir));
  } catch {
    // The pointer is already gone.
  }
}

function createRunId(rootDir, now) {
  const base = now().toISOString().replace(/[:.]/g, "-");
  let runId = base;
  let suffix = 2;
  while (existsSync(resolveRunPath(rootDir, runId))) {
    runId = `${base}-${suffix}`;
    suffix += 1;
  }
  return runId;
}

function readLoopStateFile(runDir) {
  const filePath = join(runDir, "loop.json");
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function firstLogTimestamp(runDir) {
  const filePath = join(runDir, "run.log");
  if (!existsSync(filePath)) return null;
  try {
    const lines = readFileSync(filePath, "utf8").split("\n");
    for (const line of lines) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (typeof entry.timestamp === "string" && Number.isFinite(Date.parse(entry.timestamp))) {
          return entry.timestamp;
        }
      } catch {
        // Skip a torn line.
      }
    }
  } catch {
    return null;
  }
  return null;
}

function recoverRunStartedAt({ runDir, active, loopState }) {
  if (typeof loopState?.startedAt === "string") return loopState.startedAt;
  if (typeof active?.startedAt === "string") return active.startedAt;
  return firstLogTimestamp(runDir);
}

function loadRecoveredKeptKeys({ rootDir, loopState }) {
  const keys = new Set();
  const watch = loadRegressionWatch(rootDir);
  for (const entry of watch.fixes ?? []) {
    if (typeof entry.key === "string") keys.add(entry.key);
  }
  if (Array.isArray(loopState?.keptFingerprints)) {
    for (const key of loopState.keptFingerprints) {
      if (typeof key === "string") keys.add(key);
    }
  }
  return [...keys];
}

async function recordsForRun(store, runId) {
  const records = await store.list();
  return records.filter((record) => nightlightMeta(record)?.runId === runId);
}

async function loadOrCreateState({ store, runId, sites, options, now, recovered, startedAt }) {
  const records = await recordsForRun(store, runId);
  if (records.length > 0) {
    const replay = replayCrewRun({ records, runId, now });
    if (replay.state) {
      return { state: replay.state, resumed: true };
    }
  }
  const createdAt = recovered?.createdAt ?? now().toISOString();
  const state = createInitialState({
    runId,
    sites,
    options: {
      ...options,
      ...(recovered?.keptKeys?.length ? { recoveredKeptKeys: recovered.keptKeys } : {}),
      startedAt: startedAt ?? createdAt
    },
    createdAt
  });
  return { state, resumed: false };
}

function unitMetaFor(state, unit) {
  return {
    ...unit,
    runId: state.runId,
    runConfig: buildRunConfig(state)
  };
}

function agentSpecFor(meta, descriptions) {
  return {
    id: `nightlight-${meta.step}`,
    name: `Nightlight ${meta.step}`,
    instructions: descriptions[meta.step] ?? CREW_STEP_ROLES[meta.step] ?? meta.description,
    model: meta.runConfig?.modelSpec ?? "echo"
  };
}

async function submitUnitRecord(controller, units, meta, descriptions) {
  const input = { input: meta.description, metadata: { nightlight: meta } };
  const record = await controller.submit(agentSpecFor(meta, descriptions), input, {
    metadata: { nightlight: meta }
  });
  units.set(record.id, meta);
  return record;
}

async function drainTarget({ worker, store, targetId }) {
  for (let attempt = 0; attempt < 10; attempt += 1) {
    const current = await store.get(targetId);
    if (current && ["succeeded", "failed", "cancelled"].includes(current.status)) return current;
    await worker.run();
  }
  return store.get(targetId);
}

async function runNextOmegaUnit({ controller, worker, store, units, meta, existing, runLog, descriptions }) {
  if (existing?.status === "paused") {
    units.set(existing.id, meta);
    runLog.append({ agent: logAgentForStep(meta.step), description: `resume ${meta.description} after pause` });
    return controller.resume(existing.id);
  }
  let target = existing;
  if (target) {
    units.set(target.id, meta);
  } else {
    target = await submitUnitRecord(controller, units, meta, descriptions);
  }
  await worker.run();
  return drainTarget({ worker, store, targetId: target.id });
}

async function pauseRun({ store, record, meta, state, runLog, runDir, now }) {
  const message = record.error ?? "Model call budget exhausted";
  await markBudgetPaused(store, record);
  runLog.append({
    agent: logAgentForStep(meta.step),
    description: `paused: ${message} at ${meta.activity ?? meta.description}`
  });
  return {
    status: "paused",
    runId: state.runId,
    reportDir: runDir,
    paused: {
      reason: "model-budget",
      message,
      at: meta.activity ?? meta.description,
      atTime: now().toISOString(),
      modelCalls: state.modelCalls,
      maxModelCalls: state.maxModelCalls
    }
  };
}

function buildRunContext({
  options,
  env,
  rootDir,
  runDir,
  state,
  auditor,
  modelClient,
  runLog,
  now,
  nightRunId,
  cycleNumber,
  cycleStartedAt
}) {
  return createCrewUnitContext({
    rootDir,
    runDir,
    env,
    options,
    now,
    state,
    auditor,
    modelClient,
    runLog,
    nightRunId,
    cycleNumber,
    cycleStartedAt
  });
}

function createModelForRun({ options, env, state }) {
  return (
    options.modelClient ??
    createModelClient({
      modelSpec: state.modelSpec,
      maxCalls: state.maxModelCalls,
      used: state.modelCalls ?? 0,
      env
    })
  );
}

function countUnitStarts(filePath, description) {
  if (!existsSync(filePath)) return 0;
  const target = cleanErrorText(`start ${description}`, 200);
  let count = 0;
  try {
    for (const line of readFileSync(filePath, "utf8").split("\n")) {
      if (!line.trim()) continue;
      try {
        const entry = JSON.parse(line);
        if (entry.description === target) count += 1;
      } catch {
        // Skip a torn line.
      }
    }
  } catch {
    return 0;
  }
  return count;
}

function isFindingUnit(meta) {
  return (meta.step === "fixer" && meta.phase === "apply") || meta.step === "gatekeeper";
}

function tooManyAttemptsResult(state, meta) {
  const site = state.sites?.[meta.siteSlug];
  const finding = site?.findings?.find((item) => item.id === meta.findingId);
  const index = finding?.fixIndex ?? 0;
  const total = finding?.fixTotal ?? 0;
  return {
    findingId: meta.findingId,
    status: "blocked",
    reason: "too many attempts",
    summary: `fix ${index} of ${total} blocked: too many attempts`
  };
}

async function recordForcedResult({ controller, store, units, meta, existing, descriptions, result }) {
  let target = existing;
  if (!target) {
    target = await submitUnitRecord(controller, units, meta, descriptions);
  }
  const output = {
    id: meta.unitKey,
    agentId: `nightlight-${meta.step}`,
    sessionId: "nightlight",
    content: result.summary ?? meta.description,
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: "trace",
    nightlight: { step: meta.step, unitKey: meta.unitKey, result }
  };
  return store.update(target.id, { status: "succeeded", output });
}

async function executeCrewLoop({
  store,
  runDir,
  runId,
  initial,
  context,
  controller,
  worker,
  units,
  runLog,
  descriptions,
  activity,
  now
}) {
  for (;;) {
    const records = await recordsForRun(store, runId);
    const replay =
      records.length === 0
        ? { state: initial, activeByUnit: new Map() }
        : replayCrewRun({ records, runId, now });
    if (!replay.state) throw new Error(`Omega store has no state for run ${runId}`);
    const unit = nextCrewUnit(replay.state);
    if (!unit) return { status: "complete", runId, reportDir: runDir, state: replay.state };
    const existing = replay.activeByUnit.get(unit.unitKey);
    const meta = existing ? nightlightMeta(existing) : unitMetaFor(replay.state, unit);
    context.state = replay.state;
    activity.current = meta.activity ?? meta.description;
    if (isFindingUnit(meta) && countUnitStarts(runLog.filePath, meta.description) >= MAX_STEP_ATTEMPTS) {
      const result = tooManyAttemptsResult(replay.state, meta);
      await recordForcedResult({ controller, store, units, meta, existing, descriptions, result });
      runLog.append({ agent: meta.step, description: result.summary });
      continue;
    }
    const record = await runNextOmegaUnit({
      controller,
      worker,
      store,
      units,
      meta,
      existing,
      runLog,
      descriptions
    });
    if (record.status === "succeeded") continue;
    if (record.status === "failed" && isBudgetExhaustedError(record.error)) {
      return pauseRun({ store, record, meta, state: replay.state, runLog, runDir, now });
    }
    if (record.status === "failed" && isFindingUnit(meta)) {
      // Retry until the per-step attempt cap records the finding blocked and moves on.
      continue;
    }
    throw new Error(`Omega step ${meta.step} ended ${record.status}: ${record.error ?? "unknown error"}`);
  }
}

export async function runNightlight(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const rootDir = options.rootDir ?? process.cwd();
  const sitesPath = options.sitesPath ? resolve(options.sitesPath) : join(rootDir, "sites.json");
  // A missing or unreadable sites file must always fail, even when a run could be resumed.
  const sites = loadSites(sitesPath);
  const maxPages = options.maxPages ?? MAX_PAGES;
  const maxTirionCalls =
    options.maxTirionCalls ?? parseIntegerEnv(env, "MAX_TIRION_CALLS", DEFAULT_MAX_TIRION_CALLS);
  const runOptions = {
    dryRun: options.dryRun ?? false,
    modelSpec: options.modelSpec ?? "echo",
    maxModelCalls: options.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS,
    maxTirionCalls
  };
  const active = readActiveRun(rootDir);
  const sameSites = Boolean(active?.sitesPath && resolve(active.sitesPath) === sitesPath);
  let runId = options.runId ?? (sameSites ? active.runId : createRunId(rootDir, now));
  const initialRunDir = resolveRunPath(rootDir, runId);
  let runDir = options.runDir ?? initialRunDir;
  const lockOptions = {
    rootDir,
    now,
    ...(options.lockHeartbeatMs !== undefined ? { heartbeatMs: options.lockHeartbeatMs } : {}),
    ...(options.lockStaleMs !== undefined ? { staleMs: options.lockStaleMs } : {})
  };
  let lock = acquireRunLock({ ...lockOptions, runId });
  let runtimeHandle = null;
  let runLog = null;
  let heartbeatStarted = false;
  try {
    const checked = await openDurableStoreChecked(rootDir, { now });
    const store = checked.store;
    const damaged = checked.damaged;
    if (!options.runId && sameSites && !damaged) {
      const records = await recordsForRun(store, runId);
      let startFresh = records.length === 0;
      if (!startFresh) {
        const replay = replayCrewRun({ records, runId, now });
        if (replay.state?.reportWritten) startFresh = true;
      }
      if (startFresh) {
        lock.release();
        clearActiveRun(rootDir);
        runId = createRunId(rootDir, now);
        runDir = options.runDir ?? resolveRunPath(rootDir, runId);
        lock = acquireRunLock({ ...lockOptions, runId });
      }
    }
    const loopState = readLoopStateFile(runDir);
    let recovered = null;
    if (damaged) {
      recovered = {
        createdAt: recoverRunStartedAt({
          runDir,
          active: active?.runId === runId ? active : null,
          loopState
        }) ?? now().toISOString(),
        keptKeys: loadRecoveredKeptKeys({ rootDir, loopState })
      };
    }
    runLog = new RunLog({
      filePath: options.logFilePath ?? join(runDir, "run.log"),
      baseDir: rootDir,
      now
    });
    if (damaged) {
      runLog.append({
        agent: "system",
        description: "Omega store damaged; moved aside and continuing from run state"
      });
    }
    const runStartedAt = typeof loopState?.startedAt === "string" ? loopState.startedAt : null;
    const loaded = await loadOrCreateState({
      store,
      runId,
      sites,
      options: runOptions,
      now,
      recovered,
      startedAt: runStartedAt
    });
    const state = loaded.state;
    if (state.reportWritten) {
      if (options.resumingCycle && options.cycleNumber) {
        runLog.append({
          agent: "system",
          description: `resumed cycle ${options.cycleNumber} from step ${runLog.step}`
        });
      }
      return { status: "complete", runId, reportDir: runDir, alreadyComplete: true };
    }
    state.status = "running";
    state.maxModelCalls = options.maxModelCalls ?? state.maxModelCalls;
    state.maxTirionCalls = options.maxTirionCalls ?? state.maxTirionCalls ?? maxTirionCalls;
    state.tirionCalls = state.tirionCalls ?? 0;
    const resumed = loaded.resumed;
    if (resumed) {
      const description = options.cycleNumber
        ? `resumed cycle ${options.cycleNumber} from step ${runLog.step}`
        : `resumed from step ${runLog.step} (run ${runId})`;
      runLog.append({ agent: "system", description });
    } else if (options.resumingCycle && options.cycleNumber) {
      runLog.append({
        agent: "system",
        description: `resumed cycle ${options.cycleNumber} from step ${runLog.step}`
      });
    }
    writeActiveRun(
      rootDir,
      runId,
      sitesPath,
      state.startedAt ?? state.createdAt ?? now().toISOString(),
      now().toISOString()
    );
    const descriptions = crewNodeDescriptions(createCrewWorkflow({ modelSpec: state.modelSpec }));
    const auditor = options.auditor ?? createBrowserAuditor({ maxPages });
    const modelClient = createModelForRun({ options, env, state });
    const context = buildRunContext({
      options,
      env,
      rootDir,
      runDir,
      state,
      auditor,
      modelClient,
      runLog,
      now,
      nightRunId: options.nightRunId ?? runId,
      cycleNumber: options.cycleNumber ?? 1,
      cycleStartedAt: options.cycleStartedAt ?? state.startedAt ?? state.createdAt ?? null
    });
    const units = new Map();
    const summaries = new Map();
    const trace = createRunTraceSink({ runLog, units, summaries });
    const runtime = createCrewRuntime({ context, trace, summaries });
    const controller = createCrewController({ runtime, store, trace });
    const worker = createCrewWorker(controller);
    const activity = { current: resumed ? "resumed" : "starting" };
    runtimeHandle = setActiveRuntime({
      runId,
      runDir,
      runLog,
      releaseLock: () => lock.release()
    });
    if (options.heartbeatMs !== 0) {
      runLog.startHeartbeat({
        intervalMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
        describe: () => `heartbeat: ${activity.current}`
      });
      heartbeatStarted = true;
    }
    try {
      const result = await executeCrewLoop({
        store,
        runDir,
        runId,
        initial: state,
        context,
        controller,
        worker,
        units,
        runLog,
        descriptions,
        activity,
        now
      });
      if (result.status === "complete") {
        clearActiveRun(rootDir);
        return {
          status: "complete",
          runId,
          reportDir: runDir,
          reportPath: join(runDir, "MORNING_REPORT.html")
        };
      }
      return result;
    } finally {
      if (heartbeatStarted) runLog.stopHeartbeat();
      await auditor.close?.();
    }
  } finally {
    if (runLog && heartbeatStarted) runLog.stopHeartbeat();
    clearActiveRuntime(runtimeHandle);
    lock.release();
  }
}
