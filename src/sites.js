import { resolve } from "node:path";
import { readRegularFile } from "./safe-path.js";
import { slugify, stripTrailingSlashes } from "./util.js";

function assertHttpUrl(value, label) {
  let parsed;
  try {
    parsed = new URL(value);
  } catch {
    throw new Error(`${label} must be a valid URL`);
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error(`${label} must use http or https`);
  }
}

const SITE_MODES = new Set(["fix", "audit-only"]);

function parseMode(entry, index, name) {
  const mode = String(entry?.mode ?? "fix").trim();
  if (!SITE_MODES.has(mode)) {
    throw new Error(`site ${index} (${name}): mode must be "fix" or "audit-only"`);
  }
  return mode;
}

function normalizeSubdirPath(value) {
  let normalized = value.split("\\").join("/");
  if (normalized.startsWith(".")) {
    let index = 1;
    while (normalized[index] === "/") index += 1;
    if (index > 1) normalized = normalized.slice(index);
  }
  return stripTrailingSlashes(normalized);
}

function parseSubdir(entry, index, name) {
  if (entry?.subdir === undefined || entry?.subdir === null) return null;
  const raw = normalizeSubdirPath(String(entry.subdir).trim());
  if (!raw) throw new Error(`site ${index} (${name}): subdir must not be empty`);
  if (raw.startsWith("/") || raw.split("/").includes("..") || raw === ".") {
    throw new Error(`site ${index} (${name}): subdir must be a relative path inside the repo`);
  }
  return raw;
}

function parseMaxPages(entry, index, name) {
  if (entry?.maxPages === undefined) return null;
  const value = entry.maxPages;
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > 20) {
    throw new Error(`site ${index} (${name}): maxPages must be an integer from 1 to 20`);
  }
  return value;
}

function parsePartialCopy(entry, index, name) {
  if (entry?.partialCopy === undefined) return false;
  if (typeof entry.partialCopy !== "boolean") {
    throw new Error(`site ${index} (${name}): partialCopy must be a boolean`);
  }
  return entry.partialCopy;
}

export function parseSites(input) {
  const raw = Array.isArray(input) ? input : input?.sites;
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('sites config must contain a non-empty "sites" array');
  }
  const seenSlugs = new Set();
  return raw.map((entry, index) => {
    const name = String(entry?.name ?? "").trim();
    const url = String(entry?.url ?? "").trim();
    const repo = String(entry?.repo ?? "").trim();
    if (!name) throw new Error(`site ${index}: name is required`);
    const slug = slugify(name);
    if (seenSlugs.has(slug)) throw new Error(`site ${index}: duplicate site name "${name}"`);
    seenSlugs.add(slug);
    assertHttpUrl(url, `site ${index} (${name}) url`);
    const mode = parseMode(entry, index, name);
    const subdir = parseSubdir(entry, index, name);
    const maxPages = parseMaxPages(entry, index, name);
    const partialCopy = parsePartialCopy(entry, index, name);
    if (mode === "fix" && !repo) {
      throw new Error(`site ${index} (${name}): repo is required`);
    }
    const site = { name, slug, url, repo: repo || null, mode, subdir, partialCopy };
    if (maxPages !== null) site.maxPages = maxPages;
    return site;
  });
}

export function loadSites(filePath, rootDir = process.cwd()) {
  const root = resolve(rootDir);
  let raw;
  try {
    raw = JSON.parse(readRegularFile(root, filePath, "sites config"));
  } catch (err) {
    if (/escapes allowed directory/.test(err.message)) {
      throw new Error(`--sites must point to a file inside ${root}`, { cause: err });
    }
    throw new Error(`could not read sites config ${filePath}: ${err.message}`, { cause: err });
  }
  return parseSites(raw);
}
