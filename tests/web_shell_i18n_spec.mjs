import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { resolveWebLang, webTr, invitation, fallbackHttpsPeer } from "../ui/web/pair.mjs";
import {
  SHELL_I18N,
  applyNodesDialogLocale,
  formatNodeSubtitle,
  directProfile,
  NodeRuntime,
} from "../ui/web/nodes.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const INDEX_HTML = readFileSync(path.join(ROOT, "ui", "web", "index.html"), "utf8");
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

test("ui/web/index.html #boot-loader and #nodes default HTML contain zero CJK and cover all data-i18n keys", () => {
  const bootMatch = INDEX_HTML.match(/<div id="boot-loader"[\s\S]*?<\/div>\s*<\/div>/);
  assert(bootMatch, "Expected #boot-loader");
  assert.equal(CJK_RE.test(bootMatch[0]), false, "Default #boot-loader HTML must not contain CJK");

  const openBtnMatch = INDEX_HTML.match(/<button id="open-nodes"[\s\S]*?<\/button>/);
  assert(openBtnMatch, "Expected #open-nodes button");
  assert.equal(CJK_RE.test(openBtnMatch[0]), false, "Default #open-nodes HTML must not contain CJK");

  const dialogMatch = INDEX_HTML.match(/<dialog id="nodes"[\s\S]*?<\/dialog>/);
  assert(dialogMatch, "Expected #nodes dialog");
  const dialogHtml = dialogMatch[0];
  assert.equal(CJK_RE.test(dialogHtml), false, "Default #nodes dialog HTML must not contain CJK");

  // Every data-i18n and data-i18n-placeholder key in index.html must exist in both en and zh catalogs
  const keys = new Set();
  for (const m of dialogHtml.matchAll(/data-i18n(?:-placeholder)?="([^"]+)"/g)) {
    keys.add(m[1]);
  }
  assert(keys.size >= 25, `Expected >= 25 i18n keys in #nodes dialog, got ${keys.size}`);

  assert.deepEqual(Object.keys(SHELL_I18N.en).sort(), Object.keys(SHELL_I18N.zh).sort());
  for (const k of keys) {
    assert.equal(typeof SHELL_I18N.en[k], "string", `Missing SHELL_I18N.en.${k}`);
    assert.equal(typeof SHELL_I18N.zh[k], "string", `Missing SHELL_I18N.zh.${k}`);
  }
  for (const [k, v] of Object.entries(SHELL_I18N.en)) {
    assert.equal(CJK_RE.test(v), false, `SHELL_I18N.en.${k} leaked CJK: ${v}`);
  }
});

test("applyNodesDialogLocale updates dialog labels and placeholders cleanly for EN and ZH", () => {
  const makeEl = (attrs = {}, dataset = {}) => {
    const a = { ...attrs };
    return {
      textContent: "",
      dataset: { ...dataset },
      getAttribute: (k) => a[k] ?? null,
      setAttribute: (k, v) => {
        a[k] = v;
      },
      _attrs: a,
    };
  };
  const openBtn = makeEl({ id: "open-nodes" });
  const titleEl = makeEl({ "data-i18n": "titleManage" });
  const copyBtn = makeEl({ "data-i18n": "copy" }, { copied: "1" });
  const aliasInput = makeEl({ "data-i18n-placeholder": "aliasPlaceholder" });
  const addrInput = makeEl({ "data-i18n-placeholder": "addressPlaceholder" });
  const dialog = {
    dataset: { onboarding: "1" },
    querySelectorAll: (sel) =>
      sel === "[data-i18n]" ? [titleEl, copyBtn] : sel === "[data-i18n-placeholder]" ? [aliasInput, addrInput] : [],
  };
  const mockDoc = {
    getElementById: (id) => (id === "open-nodes" ? openBtn : id === "nodes" ? dialog : null),
  };

  applyNodesDialogLocale(mockDoc, "en");
  assert.equal(openBtn.textContent, "Manage Loom Nodes");
  assert.equal(titleEl.textContent, "Connect your machine");
  assert.equal(copyBtn.textContent, "Copied");
  assert.equal(aliasInput._attrs.placeholder, "Studio");
  assert.equal(addrInput._attrs.placeholder, "http://127.0.0.1:7420 or https://node.example.org");
  assert.equal(CJK_RE.test(openBtn.textContent + titleEl.textContent + copyBtn.textContent + aliasInput._attrs.placeholder + addrInput._attrs.placeholder), false);

  applyNodesDialogLocale(mockDoc, "zh");
  assert.equal(openBtn.textContent, "管理 Loom 节点");
  assert.equal(titleEl.textContent, "连接你的机器");
  assert.equal(copyBtn.textContent, "已复制");
  assert.equal(aliasInput._attrs.placeholder, "工作室");
  assert.equal(addrInput._attrs.placeholder, "http://127.0.0.1:7420 或 https://node.example.org");
});

test("resolveWebLang, formatNodeSubtitle, NodeRuntime, and pair.mjs errors obey EN/ZH with zero CJK leaks in EN", async () => {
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

    const subPaired = formatNodeSubtitle(pairedProfile, false, null);
    assert.equal(subPaired, "Encrypted direct · #mnopqrst · Fallback loom.example.com");
    assert.equal(CJK_RE.test(subPaired), false);

    const subActive = formatNodeSubtitle(pairedProfile, true, { status: "fallback-https", rtt: 42, reason: "" });
    assert.equal(subActive, "Fallback HTTPS · 42 ms · #mnopqrst");
    assert.equal(CJK_RE.test(subActive), false);

    const subLegacy = formatNodeSubtitle(legacyProfile, false, null);
    assert.equal(subLegacy, "HTTPS direct · node.example.org");
    assert.equal(CJK_RE.test(subLegacy), false);

    const rt = new NodeRuntime(legacyProfile, 1, { shell: "https://shell.invalid" });
    rt.connectOffline();
    assert.equal(rt.reason, "Viewing cached data offline");
    assert.equal(CJK_RE.test(rt.reason), false);
    const subOffline = formatNodeSubtitle(legacyProfile, true, rt);
    assert.equal(CJK_RE.test(subOffline), false);
    assert.match(subOffline, /^Offline · Viewing cached data offline/);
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
    assert.equal(formatNodeSubtitle(pairedProfile, false, null), "加密直连配对 · #mnopqrst · 备用 loom.example.com");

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
