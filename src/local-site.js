import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, join, resolve, sep } from "node:path";
import {
  collapseRepeatedSlashes,
  stripLeadingSlashes,
  stripTrailingSlashes
} from "./util.js";

const MIME_TYPES = Object.freeze({
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".txt": "text/plain; charset=utf-8"
});

export function localPathForPage(siteUrl, pageUrl) {
  const site = new URL(siteUrl);
  const page = new URL(pageUrl);
  const basePath = site.pathname.endsWith("/") ? site.pathname : `${site.pathname}/`;
  let relative = page.pathname;
  if (relative === basePath.slice(0, -1)) {
    relative = "";
  } else if (relative.startsWith(basePath)) {
    relative = relative.slice(basePath.length);
  }
  relative = stripLeadingSlashes(relative);
  return relative ? `/${relative}` : "/";
}

export function localUrlForPage(serverUrl, siteUrl, pageUrl) {
  return `${serverUrl}${localPathForPage(siteUrl, pageUrl)}`;
}

export function liveUrlForLocalPage(serverUrl, siteUrl, pageUrl) {
  let server;
  let site;
  let page;
  try {
    server = new URL(serverUrl);
    site = new URL(siteUrl);
    page = new URL(pageUrl);
  } catch {
    return pageUrl;
  }
  if (page.origin !== server.origin) return pageUrl;
  const basePath = site.pathname.endsWith("/") ? site.pathname : `${site.pathname}/`;
  const prefix = stripTrailingSlashes(stripLeadingSlashes(basePath));
  let relative = stripLeadingSlashes(page.pathname);
  if (prefix) {
    if (relative === prefix) relative = "";
    else if (relative.startsWith(`${prefix}/`)) relative = relative.slice(prefix.length + 1);
  }
  const live = new URL(site.href);
  live.pathname = collapseRepeatedSlashes(`${basePath}${relative}`);
  live.search = page.search;
  live.hash = "";
  return live.href;
}

function stripBasePath(pathname, basePath) {
  if (!basePath || basePath === "/") return pathname;
  const prefix = stripTrailingSlashes(basePath);
  if (pathname === prefix) return "/";
  if (pathname.startsWith(`${prefix}/`)) return pathname.slice(prefix.length);
  return pathname;
}

function resolveRequestFile(rootDir, requestUrl, basePath) {
  let pathname;
  try {
    pathname = decodeURIComponent(new URL(requestUrl, "http://localhost").pathname);
  } catch {
    return null;
  }
  pathname = stripBasePath(pathname, basePath);
  if (pathname.includes("\0")) return null;
  const relative = stripLeadingSlashes(pathname);
  const candidate = resolve(rootDir, relative || "index.html");
  if (candidate !== rootDir && !candidate.startsWith(`${rootDir}${sep}`)) return null;
  if (!existsSync(candidate)) return null;
  if (statSync(candidate).isDirectory()) {
    const indexFile = join(candidate, "index.html");
    return existsSync(indexFile) ? indexFile : null;
  }
  return candidate;
}

export function startStaticServer({ root = null, basePath = null } = {}) {
  let currentRoot = root;
  const server = createServer((request, response) => {
    if (!currentRoot || (request.method !== "GET" && request.method !== "HEAD")) {
      response.writeHead(!currentRoot ? 404 : 405, { "content-type": "text/plain; charset=utf-8" });
      response.end(!currentRoot ? "not found" : "method not allowed");
      return;
    }
    const filePath = resolveRequestFile(resolve(currentRoot), request.url ?? "/", basePath);
    if (!filePath) {
      response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
      response.end("not found");
      return;
    }
    const headers = {
      "content-type": MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream",
      "cache-control": "no-store"
    };
    response.writeHead(200, headers);
    if (request.method === "HEAD") {
      response.end();
      return;
    }
    createReadStream(filePath).on("error", () => response.destroy()).pipe(response);
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolveListen({
        port: address.port,
        url: `http://127.0.0.1:${address.port}`,
        setRoot(nextRoot) {
          currentRoot = nextRoot;
        },
        close() {
          return new Promise((resolveClose) => {
            server.closeAllConnections?.();
            server.close(() => resolveClose());
          });
        }
      });
    });
  });
}
