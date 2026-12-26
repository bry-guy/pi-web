// Assistant output is parsed with marked and sanitized with DOMPurify. Both
// libraries are served locally from the application's locked dependencies (see
// index.html and server/index.js), never from a third-party CDN.

const ALLOWED_TAGS = [
  "a", "blockquote", "br", "code", "del", "em", "h1", "h2", "h3", "h4", "h5", "h6",
  "hr", "img", "input", "li", "ol", "p", "pre", "strong", "table", "tbody", "td", "th",
  "thead", "tr", "ul",
];
const ALLOWED_ATTR = ["alt", "checked", "class", "disabled", "href", "src", "start", "title", "type"];

const PREVIEWABLE_EXTS = new Set([
  "html", "htm", "pdf", "svg", "png", "jpg", "jpeg", "webp", "gif", "md", "markdown", "txt", "json", "csv",
]);

function escapeText(value) {
  return String(value ?? "").replace(/[&<>"']/g, character => ({
    "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;",
  }[character]));
}

// Agents also link files by plain path. pi-web serves nothing under these folders, so such a link can only mean a file.
const PLAIN_PATH = /^\/(?:home|Users|tmp|private\/tmp)\/[^/]/;
const MAY_LINK_FILES = /file:\/\/|\]\(\s*<?\/(?:home|Users|tmp|private\/tmp)\//i;

function parseFileUrl(href) {
  let raw = String(href || "").trim();
  if (PLAIN_PATH.test(raw)) raw = `file://${raw}`;
  if (!/^file:\/\//i.test(raw)) return null;
  try {
    const parsed = new URL(raw);
    if (parsed.protocol !== "file:") return null;
    if (parsed.hostname && parsed.hostname !== "localhost") return null;
    const decoded = decodeURIComponent(parsed.pathname || "");
    if (!decoded || decoded.includes("\0") || !decoded.startsWith("/")) return null;
    return { path: decoded, parsed };
  } catch {
    return null;
  }
}

export function parseFileHref(href) {
  return parseFileUrl(href)?.path || null;
}

export function isExplicitAttachmentHref(href) {
  const info = parseFileUrl(href);
  if (!info) return false;
  const { searchParams, hash } = info.parsed;
  const flag = name => searchParams.has(name) && !["0", "false", "no"].includes((searchParams.get(name) || "").toLowerCase());
  if (flag("attach") || flag("download")) return true;
  const cleanHash = String(hash || "").replace(/^#/, "").toLowerCase();
  return cleanHash === "attach" || cleanHash === "download";
}

export function sessionFileUrl(sessionId, filePath, { base = "/", download = false } = {}) {
  const prefix = String(base || "/").endsWith("/") ? String(base || "/") : `${base}/`;
  const params = new URLSearchParams({ path: filePath });
  if (download) params.set("download", "1");
  return `${prefix}api/sessions/${encodeURIComponent(sessionId)}/file?${params.toString()}`;
}

function compactDir(filePath) {
  const idx = filePath.lastIndexOf("/");
  if (idx <= 0) return "";
  const dir = filePath.slice(0, idx).replace(/^\/(?:Users|home)\/[^/]+(?=$|\/)/, "~");
  return dir.length > 48 ? `…${dir.slice(-47)}` : dir;
}

function fileAttachmentFromPath(filePath, label, { sessionId, base = "/" }) {
  const name = filePath.split("/").pop() || "attachment";
  const dot = name.lastIndexOf(".");
  const ext = dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
  return {
    path: filePath,
    name,
    ext,
    label: label && label !== filePath ? label : name,
    dir: compactDir(filePath),
    previewable: PREVIEWABLE_EXTS.has(ext),
    openUrl: sessionFileUrl(sessionId, filePath, { base, download: false }),
    downloadUrl: sessionFileUrl(sessionId, filePath, { base, download: true }),
  };
}

export function extractFileAttachments(value, { sessionId = null, base = "/" } = {}) {
  if (!sessionId) return [];
  const source = String(value ?? "");
  if (!MAY_LINK_FILES.test(source)) return [];
  const parser = globalThis.marked;
  const seen = new Set();
  const out = [];
  const add = (href, text) => {
    if (!isExplicitAttachmentHref(href)) return;
    const filePath = parseFileHref(href);
    if (!filePath || seen.has(filePath)) return;
    seen.add(filePath);
    out.push(fileAttachmentFromPath(filePath, String(text || "").trim(), { sessionId, base }));
  };
  if (typeof parser?.lexer === "function" && typeof parser?.walkTokens === "function") {
    const tokens = parser.lexer(source, { breaks: true, gfm: true });
    parser.walkTokens(tokens, token => {
      if (token?.type === "link" && typeof token.href === "string") {
        add(token.href, token.text || "");
      }
    });
    return out;
  }
  const re = /\[([^\]]+)\]\(((?:file:\/)?\/[^)\s]+)\)/gi;
  let m;
  while ((m = re.exec(source))) add(m[2], m[1]);
  return out;
}

function decorateLinks(html) {
  if (typeof document === "undefined") return html;
  const template = document.createElement("template");
  template.innerHTML = html;
  for (const anchor of template.content.querySelectorAll("a[href]")) {
    anchor.setAttribute("target", "_blank");
    anchor.setAttribute("rel", "noopener noreferrer");
  }
  for (const table of template.content.querySelectorAll("table")) {
    const wrapper = document.createElement("div");
    wrapper.className = "markdown-table-wrap";
    table.replaceWith(wrapper);
    wrapper.append(table);
  }
  return template.innerHTML;
}

export function renderMarkdown(value, { sessionId = null, base = "/" } = {}) {
  const source = String(value ?? "");
  const parser = globalThis.marked;
  const purifier = globalThis.DOMPurify;
  // The libraries are loaded before the app module. Keep a safe, readable
  // fallback for a partially cached or otherwise broken asset load.
  if (typeof parser?.parse !== "function" || typeof purifier?.sanitize !== "function") {
    return source ? `<p>${escapeText(source).replace(/\n/g, "<br>")}</p>` : "";
  }

  const renderer = new parser.Renderer();
  // Raw HTML from a model response is not Markdown presentation and is never
  // passed through. DOMPurify remains the second line of defense for generated
  // markup and unsafe URLs.
  renderer.html = () => "";
  let parsed;
  if (sessionId && MAY_LINK_FILES.test(source) && typeof parser.lexer === "function" && typeof parser.walkTokens === "function" && typeof parser.parser === "function") {
    const tokens = parser.lexer(source, { breaks: true, gfm: true });
    parser.walkTokens(tokens, token => {
      if (token?.type === "link" && typeof token.href === "string") {
        const filePath = parseFileHref(token.href);
        if (filePath) token.href = sessionFileUrl(sessionId, filePath, { base });
      }
    });
    parsed = parser.parser(tokens, { breaks: true, gfm: true, renderer });
  } else {
    parsed = parser.parse(source, { breaks: true, gfm: true, renderer });
  }
  const sanitized = purifier.sanitize(parsed, {
    ALLOWED_ATTR,
    ALLOWED_TAGS,
    ALLOW_DATA_ATTR: false,
  });
  return decorateLinks(sanitized);
}
