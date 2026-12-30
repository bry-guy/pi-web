import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { BUILD_ID } from "../server/version.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

let base;
let server;

before(async () => {
  const { startServer } = await import("../server/index.js");
  ({ server } = startServer(0, { uiOnly: true }));
  const address = server.address();
  base = `http://127.0.0.1:${address.port}`;
});

after(() => {
  server?.closeAllConnections?.();
  server?.close();
});

test("ui-only mode serves an independent health endpoint and preview config", async () => {
  const healthResponse = await fetch(`${base}/ui-health`);
  assert.equal(healthResponse.status, 200);
  assert.equal(healthResponse.headers.get("cache-control"), "no-store");
  assert.deepEqual(await healthResponse.json(), { ok: true, mode: "ui-only", buildId: BUILD_ID });

  const configResponse = await fetch(`${base}/ui-config.json`);
  assert.equal(configResponse.status, 200);
  assert.equal(configResponse.headers.get("cache-control"), "no-store");
  assert.deepEqual(await configResponse.json(), {
    preview: true,
    productionData: true,
    apiBasePath: "/api",
    label: "Preview UI · production data",
  });
});

test("ui-only mode serves the shell without constructing the application API", async () => {
  const shell = await fetch(`${base}/`);
  assert.equal(shell.status, 200);
  const html = await shell.text();
  assert.match(html, /<pi-app>/);
  assert.ok(html.includes(`<meta name="pi-build" content="${BUILD_ID}">`), "the page names its build, so it can tell when a deploy replaced it");
  const safeBuild = BUILD_ID.replace(/[^\w.-]/g, "") || "dev";
  assert.ok(html.includes(`href="./v/${safeBuild}/app.css"`), "stylesheet URL is scoped to the build");
  assert.ok(html.includes(`src="./v/${safeBuild}/js/main.js"`), "module entrypoint URL is scoped to the build");
  assert.ok(html.includes(`href="./v/${safeBuild}/js/shell.js"`), "modulepreload URLs are scoped to the build");

  const swRes = await fetch(`${base}/sw.js`);
  assert.equal(swRes.status, 200);
  const swText = await swRes.text();
  assert.ok(swText.includes(`const CACHE_NAME = "pi-web-shell-${safeBuild}";`), "service worker cache name is scoped to the build");
  assert.ok(swText.includes(`"./v/${safeBuild}/js/main.js"`), "service worker precaches build-scoped assets");

  for (const asset of [`/v/${safeBuild}/app.css`, `/v/${safeBuild}/js/main.js`, `/v/${safeBuild}/js/shell.js`]) {
    const res = await fetch(`${base}${asset}`);
    assert.equal(res.status, 200, asset);
    await res.text();
  }

  const api = await fetch(`${base}/api/health`);
  assert.equal(api.status, 404);
});

test("static assets return weak ETags and honor If-None-Match with 304", async () => {
  for (const asset of ["/app.css", "/js/main.js", "/vendor/marked.umd.js"]) {
    const first = await fetch(`${base}${asset}`);
    assert.equal(first.status, 200, asset);
    assert.equal(first.headers.get("cache-control"), "no-cache", asset);
    const tag = first.headers.get("etag");
    assert.match(tag || "", /^W\/".+"$/, `weak ETag expected for ${asset}`);
    await first.text();

    const second = await fetch(`${base}${asset}`, { headers: { "if-none-match": tag } });
    assert.equal(second.status, 304, `304 expected for ${asset}`);
    assert.equal(await second.text(), "");
  }
});

test("index.html modulepreload links and sw.js shell cache stay in sync with public/js", () => {
  const jsFiles = readdirSync(path.join(root, "public/js")).filter(f => f.endsWith(".js")).sort();
  const indexHtml = readFileSync(path.join(root, "public/index.html"), "utf8");
  const preloaded = [...indexHtml.matchAll(/<link\s+rel="modulepreload"\s+href="\.\/js\/([^"]+)">/g)]
    .map(m => m[1])
    .sort();
  assert.deepEqual(preloaded, jsFiles);

  const swJs = readFileSync(path.join(root, "public/sw.js"), "utf8");
  for (const file of jsFiles) {
    assert.ok(swJs.includes(`"./js/${file}"`), `sw.js SHELL missing ./js/${file}`);
  }
});
