import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveWebLang, webTr, invitation, fallbackHttpsPeer } from "../ui/web/pair.mjs";
import * as nodesMod from "../ui/web/nodes.mjs";

const { serializeNodeProfileRow, directProfile, NodeRuntime } = nodesMod;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEX_HTML = readFileSync(path.join(ROOT, "ui", "web", "index.html"), "utf8");
const NODES_MJS = readFileSync(path.join(ROOT, "ui", "web", "nodes.mjs"), "utf8");
const CJK_RE = /[\u4e00-\u9fff]/;

function withLangEnv(env, fn) {
  const prevChrome = globalThis.__loomResolveLangChrome;
  const prevDoc = globalThis.document;
  const prevStorage = globalThis.localStorage;
  try {
    if ("chrome" in env) globalThis.__loomResolveLangChrome = env.chrome;
    else delete globalThis.__loomResolveLangChrome;
    if ("doc" in env) globalThis.document = env.doc;
    else delete globalThis.document;
    if ("storage" in env) globalThis.localStorage = env.storage;
    else delete globalThis.localStorage;
    return fn();
  } finally {
    if (prevChrome === undefined) delete globalThis.__loomResolveLangChrome;
    else globalThis.__loomResolveLangChrome = prevChrome;
    if (prevDoc === undefined) delete globalThis.document;
    else globalThis.document = prevDoc;
    if (prevStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = prevStorage;
  }
}

test("ui/web/index.html and nodes.mjs contain zero legacy DOM node dialog or duplicate SHELL_I18N", () => {
  const bootMatch = INDEX_HTML.match(/<div id="boot-loader"[\s\S]*?<\/div>\s*<\/div>/);
  assert(bootMatch, "Expected #boot-loader");
  assert.equal(CJK_RE.test(bootMatch[0]), false, "Default #boot-loader HTML must not contain CJK");

  assert.equal(INDEX_HTML.includes('<dialog id="nodes"'), false, "Legacy <dialog id=nodes> must be removed");
  assert.equal(INDEX_HTML.includes('id="open-nodes"'), false, "Legacy #open-nodes button must be removed");
  assert.equal(INDEX_HTML.includes("#nodes {"), false, "Legacy #nodes CSS must be removed");
  assert.equal(INDEX_HTML.includes("mountStandalone"), true, "Expected Carafe standalone node manager mount");
  assert.equal(INDEX_HTML.includes("loom://node-action:"), true, "Expected Carafe node-action bridge");

  assert.equal("SHELL_I18N" in nodesMod, false, "Duplicate SHELL_I18N must be removed from nodes.mjs");
  assert.equal("applyNodesDialogLocale" in nodesMod, false, "Legacy applyNodesDialogLocale must be removed");
  assert.equal("formatNodeSubtitle" in nodesMod, false, "Duplicate formatNodeSubtitle must be removed");
  assert.equal(NODES_MJS.includes("PATH_LABELS"), false, "Duplicate PATH_LABELS must be removed from nodes.mjs");
  assert.equal(NODES_MJS.includes("showModal"), false, "Legacy dialog.showModal must be removed from nodes.mjs");
});

test("serializeNodeProfileRow preserves paired fallback opt-out vs discovery semantics", () => {
  const pairedDiscover = {
    schema: 2,
    mode: "paired",
    node_id: "ln1_abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst",
    device_id: "ld1_abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst",
    alias: "Studio",
    signal_url: "wss://sig.example.org/v1/ws",
    stun_urls: ["stun:a.example:3478", "stun:b.example:3478"],
    policy: "direct_only",
    last_ok_at: 1700000000000,
  };
  const row1 = serializeNodeProfileRow(pairedDiscover);
  assert.equal(row1.nodeId, pairedDiscover.node_id);
  assert.equal(row1.mode, "paired");
  assert.equal(row1.signalUrl, "wss://sig.example.org/v1/ws");
  assert.equal(row1.stunUrls, "stun:a.example:3478, stun:b.example:3478");
  assert.equal("fallbackUrl" in row1, false, "Undefined fallback_url must be omitted to allow discovery");

  const row2 = serializeNodeProfileRow({ ...pairedDiscover, fallback_url: "" });
  assert.equal(row2.fallbackUrl, "", "Explicit empty fallback_url must serialize as empty string opt-out");

  const row3 = serializeNodeProfileRow({ ...pairedDiscover, fallback_url: "https://loom.example.com" });
  assert.equal(row3.fallbackUrl, "https://loom.example.com");
});

test("resolveWebLang, NodeRuntime, and pair.mjs errors obey EN/ZH with zero CJK leaks in EN", async () => {
  const pairedProfile = {
    schema: 2,
    mode: "paired",
    node_id: "ln1_abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst",
    device_id: "ld1_abcdefghijklmnopqrstuvwxyz234567abcdefghijklmnopqrst",
    alias: "Studio",
    signal_url: "wss://sig.example.org/v1/ws",
    fallback_url: "https://loom.example.com",
    policy: "direct_only",
  };
  const legacyProfile = directProfile("https://node.example.org", "LAN", "https://shell.invalid");

  // 1. English mode via __loomResolveLangChrome
  await withLangEnv({ chrome: () => ({ eff: "en" }) }, async () => {
    assert.equal(resolveWebLang(), "en");
    assert.equal(webTr("Back", "返回"), "Back");

    const rt = new NodeRuntime(legacyProfile, 1, { shell: "https://shell.invalid" });
    rt.connectOffline();
    assert.equal(rt.reason, "Viewing cached data offline");
    assert.equal(CJK_RE.test(rt.reason), false);
    rt.close();

    assert.throws(
      () => directProfile("ftp://bad.example", "Bad", "https://shell.invalid"),
      (err) => !CJK_RE.test(err.message) && /HTTP\(S\)/.test(err.message),
    );
    await assert.rejects(
      invitation("L1-000G4-0R40M-30E20-9185G-R38E1W-QS@wss://a.example/v1/ws@extra"),
      (err) => !CJK_RE.test(err.message) && /Invalid pairing code format/.test(err.message),
    );
    await assert.rejects(
      fallbackHttpsPeer(pairedProfile, {}, "http://not-https.example", new AbortController().signal),
      (err) => !CJK_RE.test(err.message) && /Invalid fallback HTTPS URL/.test(err.message),
    );
  });

  // 2. Chinese mode via localStorage["loom.langPref"] = "zh"
  await withLangEnv({ storage: { getItem: (k) => (k === "loom.langPref" ? "zh" : null) } }, async () => {
    assert.equal(resolveWebLang(), "zh");

    const rt = new NodeRuntime(legacyProfile, 2, { shell: "https://shell.invalid" });
    rt.connectOffline();
    assert.equal(rt.reason, "离线查看缓存");
    rt.close();

    await assert.rejects(
      invitation("L1-000G4-0R40M-30E20-9185G-R38E1W-QS@wss://a.example/v1/ws@extra"),
      /配对码格式错误/,
    );
  });
});
