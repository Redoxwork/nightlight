import { hostname as osHostname } from "node:os";
import { RunLog } from "./run-log.js";
import {
  existsWithin,
  readTextFileWithin,
  removeFileWithin,
  resolveRunPath
} from "./safe-path.js";
import { writeJsonAtomic } from "./store.js";

export const DEFAULT_LOCK_HEARTBEAT_MS = 30_000;
export const DEFAULT_LOCK_STALE_MS = 120_000;

export class AlreadyRunningError extends Error {
  constructor({ runId, pid, hostname }) {
    super(`nightlight is already running run ${runId} (pid ${pid ?? "unknown"} on ${hostname ?? "unknown host"})`);
    this.name = "AlreadyRunningError";
    this.code = "RUN_LOCK_HELD";
    this.exitCode = 75;
    this.runId = runId;
    this.pid = pid ?? null;
    this.hostname = hostname ?? null;
  }
}

export function lockPathFor(rootDir, runId) {
  return resolveRunPath(rootDir, runId, "lock.json");
}

function readLockFile(filePath, baseDir) {
  try {
    const parsed = JSON.parse(readTextFileWithin(baseDir, filePath, "run lock path"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function heartbeatTimestamp(lock) {
  for (const key of ["heartbeatAt", "heartbeat", "updatedAt"]) {
    const raw = lock?.[key];
    if (typeof raw === "string") {
      const time = Date.parse(raw);
      if (Number.isFinite(time)) return time;
    }
    if (typeof raw === "number" && Number.isFinite(raw)) return raw;
  }
  return null;
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === "EPERM";
  }
}

function lockIsStale(lock, { nowMs, staleMs, currentHost }) {
  if (!lock) return true;
  const heartbeat = heartbeatTimestamp(lock);
  if (heartbeat === null) return true;
  if (nowMs - heartbeat > staleMs) return true;
  // A crashed local Nightlight (SIGKILL) leaves a fresh timestamp; its own
  // locks carry startedAt, so allow immediate takeover once that pid is gone.
  if (lock.hostname === currentHost && lock.startedAt !== undefined && !pidAlive(lock.pid)) return true;
  return false;
}

export function acquireRunLock({
  rootDir,
  runId,
  now = () => new Date(),
  pid = process.pid,
  hostname = osHostname(),
  heartbeatMs = DEFAULT_LOCK_HEARTBEAT_MS,
  staleMs = DEFAULT_LOCK_STALE_MS
}) {
  const filePath = lockPathFor(rootDir, runId);
  const nowMs = now().getTime();
  const existing = existsWithin(rootDir, filePath, "run lock path") ? readLockFile(filePath, rootDir) : null;
  if (existing || existsWithin(rootDir, filePath, "run lock path")) {
    if (!lockIsStale(existing, { nowMs, staleMs, currentHost: hostname })) {
      throw new AlreadyRunningError({ runId, pid: existing?.pid, hostname: existing?.hostname });
    }
    const log = new RunLog({ filePath: resolveRunPath(rootDir, runId, "run.log"), baseDir: rootDir, now });
    log.append({
      agent: "system",
      description: `took over stale lock from pid ${existing?.pid ?? "unknown"}`
    });
  }
  const startedAt = existing?.startedAt ?? now().toISOString();
  const lockState = () => {
    const at = now().toISOString();
    return { pid, hostname, heartbeatAt: at, updatedAt: at, heartbeat: at, startedAt };
  };
  writeJsonAtomic(filePath, lockState(), { baseDir: rootDir });
  let timer = null;
  if (Number.isFinite(heartbeatMs) && heartbeatMs > 0) {
    timer = setInterval(() => {
      try {
        writeJsonAtomic(filePath, lockState(), { baseDir: rootDir });
      } catch {
        // The run directory or lock is temporarily unavailable; keep the crew running.
      }
    }, heartbeatMs);
    timer.unref?.();
  }
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    try {
      const current = readLockFile(filePath, rootDir);
      if (!current || (current.pid === pid && current.hostname === hostname)) {
        removeFileWithin(rootDir, filePath, "run lock path");
      }
    } catch {
      // The lock is already gone.
    }
  };
  return { filePath, release };
}
