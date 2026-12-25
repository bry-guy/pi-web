import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { Hono } from "hono";
import { register as registerSessions } from "../server/routes/sessions.js";
import { readSessionFile, sessionFileHeaders } from "../server/session-files.js";

test("readSessionFile enforces allowed roots, blocks secrets, and builds sandboxed HTML headers", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-session-files-"));
  const cwd = path.join(root, "repo");
  const outside = path.join(root, "outside");
  fs.mkdirSync(path.join(cwd, "facts", "docs"), { recursive: true });
  fs.mkdirSync(path.join(cwd, ".ssh"), { recursive: true });
  fs.mkdirSync(outside, { recursive: true });

  const deckPath = path.join(cwd, "facts", "docs", "plan.html");
  const html = "<!doctype html><html><body><h1>Hello</h1></body></html>";
  fs.writeFileSync(deckPath, html, "utf8");
  fs.writeFileSync(path.join(cwd, ".env"), "KEY=secret\n", "utf8");
  fs.writeFileSync(path.join(cwd, "fnox.toml"), "[secrets]\n", "utf8");
  fs.writeFileSync(path.join(cwd, ".ssh", "id_rsa"), "PRIVATE\n", "utf8");
  fs.writeFileSync(path.join(outside, "nope.txt"), "outside\n", "utf8");
  fs.symlinkSync(path.join(outside, "nope.txt"), path.join(cwd, "link.txt"));

  try {
    const file = readSessionFile(deckPath, { cwd, allowedRoots: [cwd] });
    assert.equal(file.name, "plan.html");
    assert.equal(file.mimeType, "text/html; charset=utf-8");
    assert.equal(file.body.toString("utf8"), html);

    const inlineHeaders = sessionFileHeaders({ filename: file.name, mimeType: file.mimeType, download: false });
    assert.equal(inlineHeaders["content-type"], "text/html; charset=utf-8");
    assert.equal(inlineHeaders["content-disposition"], 'inline; filename="plan.html"');
    assert.equal(inlineHeaders["x-content-type-options"], "nosniff");
    assert.match(inlineHeaders["content-security-policy"] || "", /^sandbox allow-scripts/);

    const dlHeaders = sessionFileHeaders({ filename: file.name, mimeType: file.mimeType, download: true });
    assert.equal(dlHeaders["content-disposition"], 'attachment; filename="plan.html"');
    assert.equal(dlHeaders["content-security-policy"], undefined);

    assert.throws(() => readSessionFile(path.join(outside, "nope.txt"), { cwd, allowedRoots: [cwd] }), { code: "file_forbidden" });
    assert.throws(() => readSessionFile("link.txt", { cwd, allowedRoots: [cwd] }), { code: "file_forbidden" });
    assert.throws(() => readSessionFile(".env", { cwd, allowedRoots: [cwd] }), { code: "file_forbidden" });
    assert.throws(() => readSessionFile("fnox.toml", { cwd, allowedRoots: [cwd] }), { code: "file_forbidden" });
    assert.throws(() => readSessionFile(".ssh/id_rsa", { cwd, allowedRoots: [cwd] }), { code: "file_forbidden" });
    assert.throws(() => readSessionFile("missing.html", { cwd, allowedRoots: [cwd] }), { code: "file_not_found" });

    // Intentional symlink inside cwd targeting user's home is allowed; symlink to secret in home stays blocked.
    const fakeHome = path.join(root, "fakehome");
    fs.mkdirSync(path.join(fakeHome, ".local", "share", "facts"), { recursive: true });
    fs.mkdirSync(path.join(fakeHome, ".ssh"), { recursive: true });
    fs.writeFileSync(path.join(fakeHome, ".local", "share", "facts", "linked.html"), html, "utf8");
    fs.writeFileSync(path.join(fakeHome, ".ssh", "id_rsa"), "SECRET\n", "utf8");
    fs.symlinkSync(path.join(fakeHome, ".local", "share", "facts"), path.join(cwd, "linked-facts"));
    fs.symlinkSync(path.join(fakeHome, ".ssh", "id_rsa"), path.join(cwd, "linked-key.txt"));

    const linked = readSessionFile(path.join(cwd, "linked-facts", "linked.html"), { cwd, homeDir: fakeHome });
    assert.equal(linked.name, "linked.html");
    assert.throws(() => readSessionFile(path.join(cwd, "linked-key.txt"), { cwd, homeDir: fakeHome }), { code: "file_forbidden" });
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("GET /sessions/:id/file serves local session files inline (sandboxed) and as downloads", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "pi-web-route-file-"));
  const deckPath = path.join(root, "deck.html");
  const html = "<!doctype html><title>Deck</title>";
  fs.writeFileSync(deckPath, html, "utf8");
  fs.writeFileSync(path.join(root, ".env"), "SECRET=1\n", "utf8");

  const api = new Hono();
  const sup = {
    meta: async id => (id === "s1" ? { id: "s1", cwd: root } : null),
  };
  const err = (c, status, error, extra = {}) => c.json({ error, ...extra }, status);
  registerSessions(api, { hub: {}, err, sup, extensionUi: null });

  try {
    const inlineRes = await api.request(`/sessions/s1/file?path=${encodeURIComponent(deckPath)}`);
    assert.equal(inlineRes.status, 200);
    assert.equal(inlineRes.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(inlineRes.headers.get("content-disposition"), 'inline; filename="deck.html"');
    assert.match(inlineRes.headers.get("content-security-policy") || "", /sandbox allow-scripts/);
    assert.equal(await inlineRes.text(), html);

    const dlRes = await api.request(`/sessions/s1/file?path=${encodeURIComponent(deckPath)}&download=1`);
    assert.equal(dlRes.status, 200);
    assert.equal(dlRes.headers.get("content-disposition"), 'attachment; filename="deck.html"');

    const secretRes = await api.request(`/sessions/s1/file?path=${encodeURIComponent(path.join(root, ".env"))}`);
    assert.equal(secretRes.status, 403);
    assert.equal((await secretRes.json()).error, "file_forbidden");

    const unknownSession = await api.request(`/sessions/nope/file?path=${encodeURIComponent(deckPath)}`);
    assert.equal(unknownSession.status, 404);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
