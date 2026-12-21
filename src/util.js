export function stripTrailingSlashes(value) {
  const text = String(value ?? "");
  let end = text.length;
  while (end > 0 && text[end - 1] === "/") end -= 1;
  return text.slice(0, end);
}

export function stripLeadingSlashes(value) {
  const text = String(value ?? "");
  let start = 0;
  while (start < text.length && text[start] === "/") start += 1;
  return text.slice(start);
}

export function collapseRepeatedSlashes(value) {
  const text = String(value ?? "");
  let result = "";
  let previousWasSlash = false;
  for (const character of text) {
    if (character === "/") {
      if (!previousWasSlash) result += character;
      previousWasSlash = true;
    } else {
      result += character;
      previousWasSlash = false;
    }
  }
  return result;
}

export function stripEdgeHyphens(value) {
  const text = String(value ?? "");
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "-") start += 1;
  while (end > start && text[end - 1] === "-") end -= 1;
  return text.slice(start, end);
}

export function slugify(value) {
  const slug = stripEdgeHyphens(
    String(value ?? "")
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
  ).slice(0, 60);
  return slug || "site";
}

export function truncate(value, max = 500) {
  const text = String(value ?? "");
  if (text.length <= max) return text;
  return `${text.slice(0, Math.max(0, max - 1))}…`;
}

export const ANSI_ESCAPE_PATTERN =
  // eslint-disable-next-line no-control-regex
  /[\u001B\u009B](?:\[[0-?]*[ -/]*[@-~]|\][^\u0007\u001B]*(?:\u0007|\u001B\\)|[@-_])/g;

export function cleanErrorText(value, max = 200) {
  const withoutAnsi = String(value ?? "").replace(ANSI_ESCAPE_PATTERN, "");
  const firstLine = withoutAnsi.split(/\r?\n|\r/, 1)[0].trim();
  return firstLine.length > max ? firstLine.slice(0, max) : firstLine;
}

export function cleanErrorMessage(value, max = 500) {
  const withoutAnsi = String(value ?? "").replace(ANSI_ESCAPE_PATTERN, "");
  const singleLine = withoutAnsi.replace(/\s+/g, " ").trim();
  return singleLine.length > max ? singleLine.slice(0, max) : singleLine;
}

const HTML_ENTITIES = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;"
};

export function escapeHtml(value) {
  return String(value ?? "").replace(/[&<>"']/g, (character) => HTML_ENTITIES[character]);
}
