// Keep the HTML and its assets in sync across browser caches and Worker releases.
import { createHash } from "node:crypto";
import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";

const site = new URL("../site/", import.meta.url);
const out = new URL("./build/", import.meta.url);
rmSync(out, { recursive: true, force: true });
cpSync(site, out, { recursive: true });

let html = readFileSync(new URL("index.html", site), "utf8");
const assets = new Set(html.match(/(?:styles\.css|app\.js|assets\/[\w-]+\.png)(?=")/g));
for (const path of assets) {
  const bytes = readFileSync(new URL(path, site));
  const version = createHash("sha256").update(bytes).digest("hex").slice(0, 16);
  html = html.replaceAll(`${path}"`, `${path}?v=${version}"`);
}
writeFileSync(new URL("index.html", out), html);
