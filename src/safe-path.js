import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync
} from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export function validateRunId(runId, label = "run id") {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(
      `invalid ${label} ${JSON.stringify(runId)}: must be 1-64 characters of letters, digits, ".", "_" or "-" and start with a letter or digit`
    );
  }
  return runId;
}

export function resolveWithin(baseDir, targetPath, label = "path") {
  if (typeof baseDir !== "string" || baseDir.trim() === "") {
    throw new Error(`${label}: base directory is required`);
  }
  if (typeof targetPath !== "string" || targetPath.trim() === "") {
    throw new Error(`${label}: path is required`);
  }
  const base = resolve(baseDir);
  const resolved = resolve(base, targetPath);
  const relativePath = relative(base, resolved);
  if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || relativePath.startsWith("..") || isAbsolute(relativePath)) {
    throw new Error(`${label} escapes allowed directory ${base}: ${targetPath}`);
  }
  return resolved;
}

export function resolveRunPath(rootDir, runId, ...segments) {
  validateRunId(runId);
  const root = resolve(rootDir);
  return resolveWithin(root, join(root, "runs", runId, ...segments), "run path");
}

export function existsWithin(baseDir, targetPath, label = "path") {
  return existsSync(resolveWithin(baseDir, targetPath, label));
}

export function readTextFileWithin(baseDir, targetPath, label = "path") {
  return readFileSync(resolveWithin(baseDir, targetPath, label), "utf8");
}

export function appendTextFileWithin(baseDir, targetPath, text, label = "path") {
  appendFileSync(resolveWithin(baseDir, targetPath, label), text, "utf8");
}

export function ensureDirWithin(baseDir, directory, label = "directory") {
  const safeDirectory = resolveWithin(baseDir, directory, label);
  mkdirSync(safeDirectory, { recursive: true });
  return safeDirectory;
}

export function removeFileWithin(baseDir, targetPath, label = "path") {
  rmSync(resolveWithin(baseDir, targetPath, label), { force: true });
}

function toFilePath(filePath) {
  if (filePath instanceof URL) return fileURLToPath(filePath);
  if (typeof filePath !== "string" || filePath.trim() === "") {
    throw new Error("file path is required");
  }
  return filePath;
}

export function resolveRegularFile(baseDir, filePath, label = "file") {
  const resolved = resolveWithin(baseDir, toFilePath(filePath), label);
  const stats = statSync(resolved);
  if (!stats.isFile()) {
    throw new Error(`${label} is not a regular file: ${resolved}`);
  }
  return resolved;
}

export function readRegularFile(baseDir, filePath, label = "file") {
  return readFileSync(resolveRegularFile(baseDir, filePath, label), "utf8");
}
