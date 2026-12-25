import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const DEFAULT_MAX_SESSION_FILE_BYTES = 16 * 1024 * 1024;

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".pdf": "application/pdf",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
  ".svg": "image/svg+xml",
  ".md": "text/markdown; charset=utf-8",
  ".markdown": "text/markdown; charset=utf-8",
  ".txt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
  ".tsv": "text/tab-separated-values; charset=utf-8",
  ".xml": "application/xml; charset=utf-8",
  ".yaml": "text/yaml; charset=utf-8",
  ".yml": "text/yaml; charset=utf-8",
  ".toml": "text/plain; charset=utf-8",
  ".zip": "application/zip",
};

const INLINE_MIME_PREFIXES = [
  "text/html",
  "application/pdf",
  "image/png",
  "image/jpeg",
  "image/webp",
  "image/gif",
  "image/svg+xml",
  "text/markdown",
  "text/plain",
  "application/json",
  "text/csv",
  "text/tab-separated-values",
];

const SANDBOXED_INLINE_MIMES = new Set(["text/html", "image/svg+xml"]);

const BLOCKED_SEGMENTS = new Set([".ssh", ".aws", ".gnupg", ".kube"]);
const BLOCKED_BASENAMES = new Set([
  ".env",
  "auth.json",
  "antigravity-accounts.json",
  "pi-grants.json",
  "sync-bindings.json",
  "fnox.toml",
  "id_rsa",
  "id_ed25519",
  "id_ecdsa",
  "credentials",
]);

function baseMime(mimeType) {
  return String(mimeType || "application/octet-stream").split(";")[0].trim().toLowerCase();
}

export function fileMimeType(filePath) {
  return MIME_BY_EXT[path.extname(String(filePath || "")).toLowerCase()] || "application/octet-stream";
}

export function sanitizeFilename(name) {
  const clean = path.basename(String(name || "attachment")).replace(/[^A-Za-z0-9._-]/g, "_");
  return clean || "attachment";
}

export function sessionFileHeaders({ filename, mimeType, download = false } = {}) {
  const safeName = sanitizeFilename(filename);
  const type = mimeType || fileMimeType(safeName);
  const base = baseMime(type);
  const canInline = !download && INLINE_MIME_PREFIXES.includes(base);
  const headers = {
    "content-type": type,
    "content-disposition": `${canInline ? "inline" : "attachment"}; filename="${safeName}"`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  };
  // Isolate inline HTML/SVG on an opaque origin so rendered documents can run standalone JS
  // without ever touching pi-web's cookies, localStorage, or /api routes.
  if (canInline && SANDBOXED_INLINE_MIMES.has(base)) {
    headers["content-security-policy"] = "sandbox allow-scripts allow-downloads allow-popups allow-forms allow-modals";
  }
  return headers;
}

function isSensitivePath(resolvedPath) {
  const parts = resolvedPath.split(path.sep).filter(Boolean);
  for (const part of parts) {
    if (BLOCKED_SEGMENTS.has(part)) return true;
  }
  const base = path.basename(resolvedPath).toLowerCase();
  if (BLOCKED_BASENAMES.has(base)) return true;
  if (base.startsWith(".env.")) return true;
  if (base.endsWith(".pem") || base.endsWith(".key") || base.endsWith(".p12") || base.endsWith(".pfx")) return true;
  return false;
}

function safeRealpath(p) {
  try {
    return fs.realpathSync(p);
  } catch {
    return null;
  }
}

function isWithinRoot(target, root) {
  const rel = path.relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function readSessionFile(rawPath, { cwd = "", allowedRoots = null, symlinkRoots = null, homeDir = os.homedir(), maxBytes = DEFAULT_MAX_SESSION_FILE_BYTES } = {}) {
  if (typeof rawPath !== "string" || !rawPath.trim() || rawPath.includes("\0")) {
    throw Object.assign(new Error("A valid file path is required."), { code: "invalid_file_path", status: 400 });
  }
  const trimmed = rawPath.trim();
  const candidate = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(cwd || ".", trimmed);

  let realTarget;
  try {
    realTarget = fs.realpathSync(candidate);
  } catch (error) {
    if (error?.code === "ENOENT" || error?.code === "ENOTDIR") {
      throw Object.assign(new Error("File not found."), { code: "file_not_found", status: 404 });
    }
    throw Object.assign(new Error("File cannot be accessed."), { code: "file_forbidden", status: 403 });
  }

  const rawRoots = allowedRoots ?? [
    cwd,
    os.tmpdir(),
    "/tmp",
    path.join(homeDir, ".agents"),
    path.join(homeDir, ".pi", "agent", "pi-projects"),
  ];
  const lexicalRoots = rawRoots
    .filter(root => typeof root === "string" && root.trim().length > 0)
    .map(root => path.resolve(root));
  const realRoots = lexicalRoots.map(safeRealpath).filter(Boolean);

  const rawSymlinkRoots = symlinkRoots ?? (allowedRoots ? allowedRoots : [homeDir, os.tmpdir(), "/tmp", ...rawRoots]);
  const realSymlinkRoots = rawSymlinkRoots
    .filter(root => typeof root === "string" && root.trim().length > 0)
    .map(safeRealpath)
    .filter(Boolean);

  const inAllowedReal = realRoots.some(root => isWithinRoot(realTarget, root));
  const inAllowedSymlink =
    lexicalRoots.some(root => isWithinRoot(candidate, root))
    && realSymlinkRoots.some(root => isWithinRoot(realTarget, root));

  if ((!inAllowedReal && !inAllowedSymlink) || isSensitivePath(candidate) || isSensitivePath(realTarget)) {
    throw Object.assign(new Error("Access to this path is not allowed."), { code: "file_forbidden", status: 403 });
  }

  let stat;
  try {
    stat = fs.lstatSync(realTarget);
  } catch {
    throw Object.assign(new Error("File not found."), { code: "file_not_found", status: 404 });
  }
  if (stat.isDirectory()) {
    throw Object.assign(new Error("Path is a directory."), { code: "file_is_directory", status: 400 });
  }
  if (!stat.isFile()) {
    throw Object.assign(new Error("Only regular files can be downloaded."), { code: "file_unsupported", status: 400 });
  }
  if (stat.size > maxBytes) {
    throw Object.assign(new Error(`File exceeds the ${Math.round(maxBytes / (1024 * 1024))} MB limit.`), { code: "file_too_large", status: 413 });
  }

  const body = fs.readFileSync(realTarget);
  return {
    name: path.basename(realTarget),
    mimeType: fileMimeType(realTarget),
    size: body.byteLength,
    body,
  };
}
