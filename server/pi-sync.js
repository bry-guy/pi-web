// Locates the installed pi-sync package so workers can load its pure remote-control Pi extension.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { loadConfig, syncConfig } from "./config.js";

const DEFAULT_MODULE = "@bry-guy/pi-sync";
const modulePromises = new Map();
const extensionPromises = new Map();

export function syncClientModuleName() {
  return process.env.PI_WEB_SYNC_CLIENT_MODULE || DEFAULT_MODULE;
}

export async function loadPiSyncModule() {
  const specifier = importSpecifier();
  if (!modulePromises.has(specifier)) {
    modulePromises.set(specifier, import(specifier).catch(error => {
      modulePromises.delete(specifier);
      throw Object.assign(new Error("The pi-sync package is not installed."), { code: "sync_client_unavailable", cause: error });
    }));
  }
  return modulePromises.get(specifier);
}

async function resolveExtensionPath() {
  const resolved = await import.meta.resolve(importSpecifier());
  const root = path.resolve(path.dirname(fileURLToPath(resolved)), "../..");
  const extension = [
    path.join(root, "dist", "extensions", "sync.js"),
    path.join(root, "extensions", "sync.js"),
    path.join(root, "extensions", "sync.ts"),
  ].find(candidate => fs.existsSync(candidate));
  if (!extension) throw Object.assign(new Error("The installed pi-sync package does not expose its Pi extension."), { code: "sync_client_unavailable" });
  return extension;
}

/** The pi-sync extension file, but only when a remote relay server is configured; null otherwise or if unavailable. */
export async function activePiSyncExtensionPath(cfg = loadConfig()) {
  if (!syncConfig(cfg).serverUrl) return null;
  const key = syncClientModuleName();
  if (!extensionPromises.has(key)) {
    extensionPromises.set(key, resolveExtensionPath().catch(error => {
      extensionPromises.delete(key);
      console.error("pi-web: pi-sync extension unavailable", error?.message || error);
      return null;
    }));
  }
  return extensionPromises.get(key);
}

export function piSyncState(cfg = loadConfig()) {
  const effective = syncConfig(cfg);
  return { configured: !!effective.serverUrl, serverUrl: effective.serverUrl, allConversations: effective.allConversations };
}

function importSpecifier() {
  const raw = syncClientModuleName();
  let filePath = raw;
  try {
    if (raw.startsWith("file:")) filePath = fileURLToPath(raw);
    if (path.isAbsolute(filePath) && fs.existsSync(path.join(filePath, "package.json"))) {
      return pathToFileURL(path.join(filePath, "dist/src/index.js")).href;
    }
  } catch {
    // Let the normal dynamic import produce the stable unavailable error.
  }
  return raw;
}
