import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

export function writeTextAtomic(filePath, text) {
  mkdirSync(dirname(filePath), { recursive: true });
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, text, "utf8");
  const fd = openSync(tmpPath, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, filePath);
}

export function writeJsonAtomic(filePath, value) {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`);
}

export class CheckpointStore {
  constructor(filePath) {
    this.filePath = filePath;
  }

  load() {
    if (!existsSync(this.filePath)) return null;
    try {
      const parsed = JSON.parse(readFileSync(this.filePath, "utf8"));
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
        throw new Error("checkpoint root is not an object");
      }
      return parsed;
    } catch {
      const corruptPath = `${this.filePath}.corrupt-${Date.now()}`;
      renameSync(this.filePath, corruptPath);
      return null;
    }
  }

  save(state) {
    writeJsonAtomic(this.filePath, state);
  }
}
