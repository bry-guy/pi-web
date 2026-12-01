#!/usr/bin/env bash
# Installs @bry-guy/pi-canonical-memory at the commit in PI_CANONICAL_MEMORY_COMMIT into
# node_modules/@bry-guy/pi-canonical-memory, with stripped JS dist/ files so Node ESM
# can import /store and /consolidate from node_modules while Pi loads src/extension.ts.
# PI_CANONICAL_MEMORY_SOURCE=<checkout> copies from a local checkout instead.
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
dest="$root/node_modules/@bry-guy/pi-canonical-memory"
mkdir -p "$(dirname "$dest")"
rm -rf "$dest"

if [ -n "${PI_CANONICAL_MEMORY_SOURCE:-}" ]; then
  src="$(cd "$PI_CANONICAL_MEMORY_SOURCE" && pwd)"
  sha="local"
else
  sha="$(tr -d '[:space:]' < "$root/PI_CANONICAL_MEMORY_COMMIT")"
  [[ "$sha" =~ ^[0-9a-f]{40}$ ]] || { echo "PI_CANONICAL_MEMORY_COMMIT must be a 40-character commit" >&2; exit 1; }
  src="$root/.cache/pi-canonical-memory/$sha"
  if [ ! -f "$src/.fetched" ]; then
    rm -rf "$src"; mkdir -p "$src"
    curl -fsSL --proto '=https' --tlsv1.2 --max-time 120 "https://codeload.github.com/bry-guy/pi-canonical-memory/tar.gz/$sha" \
      | tar -xz -C "$src" --strip-components=1 "pi-canonical-memory-$sha"
    touch "$src/.fetched"
  fi
fi

mkdir -p "$dest/dist"
cp -a "$src/package.json" "$src/src" "$src/README.md" "$src/LICENSE" "$dest/"
DEST="$dest" node --no-warnings -e '
  const fs = require("node:fs");
  const path = require("node:path");
  const { stripTypeScriptTypes } = require("node:module");
  const dest = process.env.DEST;
  const srcDir = path.join(dest, "src");
  const distDir = path.join(dest, "dist");
  for (const name of fs.readdirSync(srcDir)) {
    if (!name.endsWith(".ts") || name === "extension.ts") continue;
    const raw = fs.readFileSync(path.join(srcDir, name), "utf8");
    const stripped = stripTypeScriptTypes(raw, { mode: "strip" })
      .replace(/(from\s+["'\'']\.\/[^"'\'']+)\.ts(["'\''])/g, "$1.js$2");
    fs.writeFileSync(path.join(distDir, name.replace(/\.ts$/, ".js")), stripped);
  }
  const pkgPath = path.join(dest, "package.json");
  const pkg = JSON.parse(fs.readFileSync(pkgPath, "utf8"));
  pkg.exports = {
    ".": "./dist/index.js",
    "./store": "./dist/store.js",
    "./consolidate": "./dist/consolidate.js",
    "./extension": "./src/extension.ts",
  };
  fs.writeFileSync(pkgPath, JSON.stringify(pkg, null, 2) + "\n");
'
echo "$sha" > "$dest/PI_CANONICAL_MEMORY_COMMIT"
echo "pi-canonical-memory $sha installed"
