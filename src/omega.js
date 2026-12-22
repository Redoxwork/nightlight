import { existsSync, renameSync } from "node:fs";
import { join } from "node:path";
import { DurableRunController, DurableRunWorker, FileDurableRunStore, ToolRegistry } from "@future-agi/omega-core";
import { logAgentForStep } from "./crew.js";
import { executeCrewUnit } from "./units.js";

export function durableRunsPath(rootDir) {
  return join(rootDir, ".nightlight", "omega", "runs.json");
}

export function openDurableStore(rootDir) {
  return new FileDurableRunStore(durableRunsPath(rootDir));
}

export async function openDurableStoreChecked(rootDir, { now = () => new Date() } = {}) {
  const filePath = durableRunsPath(rootDir);
  const store = openDurableStore(rootDir);
  try {
    await store.list();
    return { store, damaged: false, damagedPath: null };
  } catch (err) {
    let damagedPath = null;
    if (existsSync(filePath)) {
      const stamp = now().toISOString().replace(/[:.]/g, "-");
      damagedPath = `${filePath}.damaged-${stamp}`;
      renameSync(filePath, damagedPath);
    }
    return { store: openDurableStore(rootDir), damaged: true, damagedPath, error: err };
  }
}

function traceMeta(units, event) {
  return units.get(event.runId) ?? null;
}

export function createRunTraceSink({ runLog, units, summaries }) {
  return {
    record(event) {
      const meta = traceMeta(units, event);
      if (!meta) return;
      const agent = logAgentForStep(meta.step);
      if (event.kind === "run.dispatching") {
        runLog.append({ agent, description: `start ${meta.description}` });
        return;
      }
      if (event.kind === "run.finished") {
        const summary = summaries.get(event.runId) ?? meta.description;
        runLog.append({ agent, description: `finish ${summary}` });
        return;
      }
      if (event.kind === "run.failed") {
        runLog.append({
          agent,
          description: `failed ${meta.description}: ${String(event.data.error ?? "unknown error")}`
        });
        return;
      }
      if (event.kind === "run.resumed") {
        runLog.append({ agent, description: `resumed ${meta.description}` });
        return;
      }
      if (event.kind === "run.checkpointed") {
        const reason = String(event.data.reason ?? "");
        if (reason.includes("Recovered stale")) {
          runLog.append({ agent, description: `resume ${meta.description} after crash` });
        } else if (reason.includes("Scheduled another run attempt")) {
          runLog.append({ agent, description: `retry ${meta.description}` });
        }
      }
    }
  };
}

function runtimeOutput(agent, input, meta, result) {
  return {
    id: input.metadata?.durableRunId ?? meta.unitKey,
    agentId: agent.id,
    sessionId: input.sessionId ?? "nightlight",
    content: result.summary ?? "",
    messages: [],
    toolResults: [],
    learningItems: [],
    memoriesWritten: [],
    traceId: input.metadata?.durableTraceId ?? "trace",
    nightlight: { step: meta.step, unitKey: meta.unitKey, result }
  };
}

export function createCrewRuntime({ context, trace, summaries }) {
  return {
    journalDisabled: true,
    journalSource: undefined,
    tools: new ToolRegistry(),
    trace,
    async run(agent, input) {
      const meta = input.metadata?.nightlight;
      if (!meta) throw new Error("Nightlight Omega run is missing step metadata");
      const result = await executeCrewUnit(context, meta);
      const runId = input.metadata?.durableRunId;
      if (runId) summaries.set(runId, result.summary ?? meta.description);
      return runtimeOutput(agent, input, meta, result);
    }
  };
}

export function createCrewController({ runtime, store, trace, retry }) {
  return new DurableRunController({
    runtime,
    store,
    trace,
    ...(retry ? { retry } : {})
  });
}

export function createCrewWorker(controller, options = {}) {
  return new DurableRunWorker({
    controller,
    workerId: options.workerId ?? "nightlight-worker",
    maxRuns: 1,
    idleTimeoutMs: 0,
    pollIntervalMs: 50,
    recoverStaleAfterMs: options.recoverStaleAfterMs ?? 0
  });
}

export function isBudgetExhaustedError(error) {
  const text = String(error ?? "");
  return text.includes("Model call budget exhausted") || text.includes("MODEL_BUDGET_EXCEEDED");
}

export async function markBudgetPaused(store, record) {
  await store.checkpoint(record.id, {
    status: "paused",
    reason: "Model call budget exhausted",
    metadata: { nightlightPaused: true }
  });
  return store.update(record.id, { status: "paused" });
}
