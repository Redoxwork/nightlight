import { existsSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import {
  DEFAULT_HEARTBEAT_MS,
  DEFAULT_MAX_MODEL_CALLS,
  MAX_PAGES
} from "./config.js";
import { createCrewWorkflow, crewNodeDescriptions, CREW_STEP_ROLES } from "./crew.js";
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
  openDurableStore
} from "./omega.js";
import { RunLog } from "./run-log.js";
import { createBrowserAuditor } from "./scout.js";
import { loadSites } from "./sites.js";
import { writeJsonAtomic } from "./store.js";
import { createCrewUnitContext } from "./units.js";

function activePointerPath(rootDir) {
  return join(rootDir, ".nightlight", "active-run.json");
}

function readActiveRunId(rootDir) {
  const filePath = activePointerPath(rootDir);
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return typeof parsed?.runId === "string" ? parsed.runId : null;
  } catch {
    return null;
  }
}

function writeActiveRun(rootDir, runId, at) {
  writeJsonAtomic(activePointerPath(rootDir), { runId, updatedAt: at });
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
  while (existsSync(join(rootDir, "runs", runId))) {
    runId = `${base}-${suffix}`;
    suffix += 1;
  }
  return runId;
}

async function recordsForRun(store, runId) {
  const records = await store.list();
  return records.filter((record) => nightlightMeta(record)?.runId === runId);
}

async function resolveRunId({ store, rootDir, explicitRunId, now }) {
  if (explicitRunId) return explicitRunId;
  const activeRunId = readActiveRunId(rootDir);
  if (!activeRunId) return createRunId(rootDir, now);
  const records = await recordsForRun(store, activeRunId);
  if (records.length === 0) return createRunId(rootDir, now);
  const replay = replayCrewRun({ records, runId: activeRunId, now });
  if (replay.state && !replay.state.reportWritten) return activeRunId;
  clearActiveRun(rootDir);
  return createRunId(rootDir, now);
}

async function loadOrCreateState({ store, runId, options, sitesPath, now }) {
  const records = await recordsForRun(store, runId);
  if (records.length > 0) {
    const replay = replayCrewRun({ records, runId, now });
    if (replay.state) {
      return { state: replay.state, resumed: true };
    }
  }
  const sites = loadSites(sitesPath);
  const createdAt = now().toISOString();
  const state = createInitialState({ runId, sites, options, createdAt });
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
    runLog.append({ agent: meta.step, description: `resume ${meta.description} after pause` });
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
    agent: meta.step,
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

function buildRunContext({ options, env, rootDir, runDir, state, auditor, modelClient, runLog, now }) {
  return createCrewUnitContext({
    rootDir,
    runDir,
    env,
    options,
    now,
    state,
    auditor,
    modelClient,
    runLog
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
    throw new Error(`Omega step ${meta.step} ended ${record.status}: ${record.error ?? "unknown error"}`);
  }
}

export async function runNightlight(options = {}) {
  const env = options.env ?? process.env;
  const now = options.now ?? (() => new Date());
  const rootDir = options.rootDir ?? process.cwd();
  const sitesPath = options.sitesPath ?? join(rootDir, "sites.json");
  const maxPages = options.maxPages ?? MAX_PAGES;
  const runOptions = {
    dryRun: options.dryRun ?? false,
    modelSpec: options.modelSpec ?? "echo",
    maxModelCalls: options.maxModelCalls ?? DEFAULT_MAX_MODEL_CALLS
  };
  const store = openDurableStore(rootDir);
  const runId = await resolveRunId({
    store,
    rootDir,
    explicitRunId: options.runId ?? null,
    now
  });
  const runDir = options.runDir ?? join(rootDir, "runs", runId);
  const loaded = await loadOrCreateState({ store, runId, options: runOptions, sitesPath, now });
  const state = loaded.state;
  const runLog = new RunLog({ filePath: options.logFilePath ?? join(runDir, "run.log"), now });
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
  writeActiveRun(rootDir, runId, now().toISOString());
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
    now
  });
  const units = new Map();
  const summaries = new Map();
  const trace = createRunTraceSink({ runLog, units, summaries });
  const runtime = createCrewRuntime({ context, trace, summaries });
  const controller = createCrewController({ runtime, store, trace });
  const worker = createCrewWorker(controller);
  const activity = { current: resumed ? "resumed" : "starting" };
  if (options.heartbeatMs !== 0) {
    runLog.startHeartbeat({
      intervalMs: options.heartbeatMs ?? DEFAULT_HEARTBEAT_MS,
      describe: () => `heartbeat: ${activity.current}`
    });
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
    runLog.stopHeartbeat();
    await auditor.close?.();
  }
}
