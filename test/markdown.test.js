import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import { marked } from "marked";
import createDOMPurify from "dompurify";
import { extractFileAttachments, renderMarkdown } from "../public/js/markdown.js";

function withMarkdownDom(run) {
  const dom = new JSDOM("<!doctype html><html><body></body></html>");
  const previous = {
    DOMPurify: globalThis.DOMPurify,
    document: globalThis.document,
    marked: globalThis.marked,
    window: globalThis.window,
  };
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    marked,
    DOMPurify: createDOMPurify(dom.window),
  });
  try {
    return run(dom.window.document);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete globalThis[key];
      else globalThis[key] = value;
    }
    dom.window.close();
  }
}

test("assistant Markdown renders common GFM structures", () => withMarkdownDom(document => {
  const html = renderMarkdown(`# A pleasant response

A **strong** idea with _emphasis_, ~~a revision~~, and \`inline code\`.

- first point
- second point

> Helpful context lives here.

| Model | Status |
| --- | --- |
| Pi | Ready |

\`\`\`js
const answer = "rich";
\`\`\`

[Read the docs](https://example.com/docs).`);
  const root = document.createElement("div");
  root.innerHTML = html;

  assert.equal(root.querySelector("h1")?.textContent, "A pleasant response");
  assert.equal(root.querySelector("strong")?.textContent, "strong");
  assert.equal(root.querySelector("em")?.textContent, "emphasis");
  assert.equal(root.querySelector("del")?.textContent, "a revision");
  assert.equal(root.querySelector("ul")?.children.length, 2);
  assert.match(root.querySelector("blockquote")?.textContent || "", /Helpful context/);
  assert.equal(root.querySelectorAll("table th").length, 2);
  assert.equal(root.querySelector("pre code")?.textContent, 'const answer = "rich";\n');
  const link = root.querySelector("a[href='https://example.com/docs']");
  assert.ok(link);
  assert.equal(link.getAttribute("target"), "_blank");
  assert.equal(link.getAttribute("rel"), "noopener noreferrer");
}));

test("assistant Markdown drops raw HTML and sanitizes unsafe links", () => withMarkdownDom(document => {
  const html = renderMarkdown(`## Safety

<script>alert("no")</script>

![unsafe image](javascript:alert(1))

[unsafe link](javascript:alert(1))

<img src=x onerror="alert(1)">

[normal link](https://example.com/?q=one)`);
  const root = document.createElement("div");
  root.innerHTML = html;

  assert.equal(root.querySelector("script"), null);
  assert.equal(root.querySelector("[onerror]"), null);
  assert.equal(root.querySelector("a[href^='javascript:']"), null);
  assert.equal(root.querySelector("img[src^='javascript:']"), null);
  assert.equal(root.querySelector("a[href^='https://example.com']")?.textContent, "normal link");
}));

test("assistant Markdown opens plain paths to a machine's files, and only cards explicit attachments", () => withMarkdownDom(document => {
  const md = "See [mock](/home/brain/Desktop/a%20b.png?attach), [deck](</Users/brain/my deck.html>), [docs](/home), [api](/api/state) and [web](https://example.com/home/x).";
  assert.deepEqual(extractFileAttachments(md, { sessionId: "s1" }).map(file => file.path), ["/home/brain/Desktop/a b.png"]);
  document.body.innerHTML = renderMarkdown(md, { sessionId: "s1" });
  assert.deepEqual([...document.querySelectorAll("a")].map(link => link.getAttribute("href")), [
    "/api/sessions/s1/file?path=%2Fhome%2Fbrain%2FDesktop%2Fa+b.png",
    "/api/sessions/s1/file?path=%2FUsers%2Fbrain%2Fmy+deck.html",
    "/home", "/api/state", "https://example.com/home/x",
  ]);
}));

test("assistant Markdown rewrites file:// links for a session and only extracts opted-in file attachments", () => withMarkdownDom(document => {
  const md = `Review [plan.html](file:///Users/brain/dev/docs/plan.html?attach) and [notes.md](file:///Users/brain/dev/docs/notes.md?download=1#L10-L20), plus [plan again](file:///Users/brain/dev/docs/plan.html?attach) and [code.ts](file:///Users/brain/dev/code.ts).

\`\`\`markdown
[ignore-me.html](file:///tmp/in-code-block.html?attach)
\`\`\``;
  const html = renderMarkdown(md, { sessionId: "s-42", base: "/pi/" });
  const root = document.createElement("div");
  root.innerHTML = html;

  const links = [...root.querySelectorAll("a[href]")];
  assert.equal(links.length, 4);
  assert.equal(links[0].getAttribute("href"), "/pi/api/sessions/s-42/file?path=%2FUsers%2Fbrain%2Fdev%2Fdocs%2Fplan.html");
  assert.equal(links[1].getAttribute("href"), "/pi/api/sessions/s-42/file?path=%2FUsers%2Fbrain%2Fdev%2Fdocs%2Fnotes.md");

  const files = extractFileAttachments(md, { sessionId: "s-42", base: "/pi/" });
  assert.equal(files.length, 2);
  assert.equal(files[0].name, "plan.html");
  assert.equal(files[0].ext, "html");
  assert.equal(files[0].previewable, true);
  assert.equal(files[0].openUrl, "/pi/api/sessions/s-42/file?path=%2FUsers%2Fbrain%2Fdev%2Fdocs%2Fplan.html");
  assert.equal(files[0].downloadUrl, "/pi/api/sessions/s-42/file?path=%2FUsers%2Fbrain%2Fdev%2Fdocs%2Fplan.html&download=1");
  assert.equal(files[1].name, "notes.md");
}));
