import { dirname, isAbsolute, resolve } from "node:path";
import {
  appendTextFileWithin,
  ensureDirWithin,
  existsWithin,
  readTextFileWithin,
  resolveWithin
} from "./safe-path.js";
import { cleanErrorText } from "./util.js";

const HEARTBEAT_AGENT = "system";

function resolveLogPath(filePath, baseDir) {
  if (baseDir === null || baseDir === undefined) {
    const absoluteFilePath = resolve(filePath);
    return { baseDir: dirname(absoluteFilePath), filePath: absoluteFilePath };
  }
  const absolutePath = isAbsolute(filePath) ? resolve(filePath) : resolve(baseDir, filePath);
  return { baseDir, filePath: absolutePath };
}

export class RunLog {
  constructor({ filePath, step, now = () => new Date(), baseDir = null, rootDir = null }) {
    const resolvedLog = resolveLogPath(filePath, baseDir ?? rootDir);
    this.baseDir = resolvedLog.baseDir;
    this.filePath = resolveWithin(this.baseDir, resolvedLog.filePath, "run log path");
    this.now = now;
    this.step = step ?? RunLog.lastStep(this.filePath, this.baseDir);
    this.heartbeatTimer = null;
    ensureDirWithin(this.baseDir, dirname(this.filePath), "run log directory");
  }

  static lastStep(filePath, baseDir = null) {
    const resolvedLog = resolveLogPath(filePath, baseDir);
    const safeFilePath = resolveWithin(resolvedLog.baseDir, resolvedLog.filePath, "run log path");
    if (!existsWithin(resolvedLog.baseDir, safeFilePath, "run log path")) return 0;
    const lines = readTextFileWithin(resolvedLog.baseDir, safeFilePath, "run log path").split("\n").filter(Boolean);
    let lastStep = 0;
    for (const line of lines) {
      try {
        const entry = JSON.parse(line);
        if (Number.isInteger(entry.step) && entry.step > lastStep) {
          lastStep = entry.step;
        }
      } catch {
        // Ignore a torn trailing line after a hard kill; the next append starts cleanly.
      }
    }
    return lastStep;
  }

  append({ agent, description, maxChars = 200 }) {
    this.step += 1;
    const limit = Number.isInteger(maxChars) && maxChars > 0 ? maxChars : 200;
    const entry = {
      step: this.step,
      timestamp: this.now().toISOString(),
      agent,
      description: cleanErrorText(description, limit)
    };
    appendTextFileWithin(this.baseDir, this.filePath, `${JSON.stringify(entry)}\n`, "run log path");
    return entry;
  }

  startHeartbeat({ intervalMs = 300_000, describe = () => "heartbeat: run active" } = {}) {
    this.stopHeartbeat();
    if (!Number.isFinite(intervalMs) || intervalMs <= 0) return;
    this.heartbeatTimer = setInterval(() => {
      this.append({ agent: HEARTBEAT_AGENT, description: describe() });
    }, intervalMs);
    this.heartbeatTimer.unref?.();
  }

  stopHeartbeat() {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
  }
}
