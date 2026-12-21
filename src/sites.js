import { readFileSync } from "node:fs";
import { slugify } from "./util.js";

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

function parseSubdir(entry, index, name) {
  if (entry?.subdir === undefined || entry?.subdir === null) return null;
  const raw = String(entry.subdir).trim().replace(/\\/g, "/").replace(/^\.\/+|\/+$/g, "");
  if (!raw) throw new Error(`site ${index} (${name}): subdir must not be empty`);
  if (raw.startsWith("/") || raw.split("/").includes("..") || raw === ".") {
    throw new Error(`site ${index} (${name}): subdir must be a relative path inside the repo`);
  }
  return raw;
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
    if (mode === "fix" && !repo) {
      throw new Error(`site ${index} (${name}): repo is required`);
    }
    return { name, slug, url, repo: repo || null, mode, subdir };
  });
}

export function loadSites(filePath) {
  let raw;
  try {
    raw = JSON.parse(readFileSync(filePath, "utf8"));
  } catch (err) {
    throw new Error(`could not read sites config ${filePath}: ${err.message}`, { cause: err });
  }
  return parseSites(raw);
}
