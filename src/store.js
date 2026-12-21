import { closeSync, fsyncSync, mkdirSync, openSync, renameSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { resolveWithin } from "./safe-path.js";

function resolveOutputPath(filePath, options = {}) {
  const configuredBase = options.baseDir ?? options.rootDir;
  if (configuredBase === undefined || configuredBase === null) {
    const absoluteFilePath = resolve(filePath);
    return { baseDir: dirname(absoluteFilePath), filePath: absoluteFilePath };
  }
  const absolutePath = isAbsolute(filePath) ? resolve(filePath) : resolve(configuredBase, filePath);
  return { baseDir: configuredBase, filePath: absolutePath };
}

export function writeTextAtomic(filePath, text, options = {}) {
  const output = resolveOutputPath(filePath, options);
  const baseDir = output.baseDir;
  const safeFilePath = resolveWithin(baseDir, output.filePath, "output file");
  const tmpPath = resolveWithin(baseDir, `${safeFilePath}.${process.pid}.tmp`, "temporary output file");
  mkdirSync(dirname(safeFilePath), { recursive: true });
  writeFileSync(tmpPath, text, "utf8");
  const fd = openSync(tmpPath, "r+");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmpPath, safeFilePath);
}

export function writeJsonAtomic(filePath, value, options = {}) {
  writeTextAtomic(filePath, `${JSON.stringify(value, null, 2)}\n`, options);
}
