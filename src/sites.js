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
    if (!repo) throw new Error(`site ${index} (${name}): repo is required`);
    return { name, slug, url, repo };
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
