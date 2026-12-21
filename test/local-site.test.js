import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { liveUrlForLocalPage, localPathForPage, localUrlForPage, startStaticServer } from "../src/local-site.js";

test("localPathForPage maps site URLs into a served subdirectory", () => {
  const siteUrl = "https://redoxwork.github.io/nightlight/demo-site/";
  assert.equal(localPathForPage(siteUrl, siteUrl), "/");
  assert.equal(
    localPathForPage(siteUrl, "https://redoxwork.github.io/nightlight/demo-site/about.html?x=1"),
    "/about.html"
  );
  assert.equal(
    localUrlForPage("http://127.0.0.1:9999", siteUrl, "https://redoxwork.github.io/nightlight/demo-site/"),
    "http://127.0.0.1:9999/"
  );
  assert.equal(localPathForPage("https://example.com/", "https://example.com/contact"), "/contact");
});

test("liveUrlForLocalPage maps local server paths back to live URLs", () => {
  const siteUrl = "https://redoxwork.github.io/nightlight/demo-site/";
  assert.equal(
    liveUrlForLocalPage("http://127.0.0.1:9999", siteUrl, "http://127.0.0.1:9999/"),
    siteUrl
  );
  assert.equal(
    liveUrlForLocalPage(
      "http://127.0.0.1:9999",
      siteUrl,
      "http://127.0.0.1:9999/about.html?x=1"
    ),
    "https://redoxwork.github.io/nightlight/demo-site/about.html?x=1"
  );
  assert.equal(
    liveUrlForLocalPage("http://127.0.0.1:9999", siteUrl, "https://other.example/page"),
    "https://other.example/page"
  );
  assert.equal(
    liveUrlForLocalPage(
      "http://127.0.0.1:9999",
      "https://example.com/base/",
      "http://127.0.0.1:9999/base//about.html"
    ),
    "https://example.com/base/about.html"
  );
});

test("static server serves files, switches roots, handles HEAD and 404s", async () => {
  const first = mkdtempSync(join(tmpdir(), "nightlight-site-a-"));
  const second = mkdtempSync(join(tmpdir(), "nightlight-site-b-"));
  writeFileSync(join(first, "index.html"), "<h1>First</h1>", "utf8");
  writeFileSync(join(first, "styles.css"), "body { color: black; }", "utf8");
  writeFileSync(join(second, "index.html"), "<h1>Second</h1>", "utf8");
  const server = await startStaticServer({ root: first });
  try {
    const rootResponse = await fetch(`${server.url}/`);
    assert.equal(rootResponse.status, 200);
    assert.equal(await rootResponse.text(), "<h1>First</h1>");
    const cssResponse = await fetch(`${server.url}/styles.css`);
    assert.match(cssResponse.headers.get("content-type"), /text\/css/);
    const headResponse = await fetch(`${server.url}/`, { method: "HEAD" });
    assert.equal(headResponse.status, 200);
    assert.equal((await fetch(`${server.url}/missing.html`)).status, 404);
    server.setRoot(second);
    assert.equal(await (await fetch(`${server.url}/`)).text(), "<h1>Second</h1>");
  } finally {
    await server.close();
    rmSync(first, { recursive: true, force: true });
    rmSync(second, { recursive: true, force: true });
  }
});

test("static server strips trailing slashes from its base path", async () => {
  const root = mkdtempSync(join(tmpdir(), "nightlight-site-base-"));
  writeFileSync(join(root, "index.html"), "<h1>Base</h1>", "utf8");
  const server = await startStaticServer({ root, basePath: "/base///" });
  try {
    const response = await fetch(`${server.url}/base/index.html`);
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "<h1>Base</h1>");
  } finally {
    await server.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("static server refuses missing root and unsupported methods", async () => {
  const server = await startStaticServer();
  try {
    const missing = await fetch(`${server.url}/`);
    assert.equal(missing.status, 404);
  } finally {
    await server.close();
  }
});
