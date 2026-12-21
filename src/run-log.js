import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import { cleanErrorText } from "./util.js";

const HEARTBEAT_AGENT = "system";

export class RunLog {
  constructor({ filePath, step, now = () => new Date() }) {
    this.filePath = filePath;
    this.now = now;
    this.step = step ?? RunLog.lastStep(filePath);
    this.heartbeatTimer = null;
    mkdirSync(dirname(filePath), { recursive: true });
  }

  static lastStep(filePath) {
    if (!existsSync(filePath)) return 0;
    const lines = readFileSync(filePath, "utf8").split("\n").filter(Boolean);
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

  append({ agent, description }) {
    this.step += 1;
    const entry = {
      step: this.step,
      timestamp: this.now().toISOString(),
      agent,
      description: cleanErrorText(description, 200)
    };
    appendFileSync(this.filePath, `${JSON.stringify(entry)}\n`, "utf8");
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
