// Run with Node 22+, Playwright and a disposable local "loom serve --no-daemon".
// node tests/ui_reload.mjs http://127.0.0.1:17424
import assert from "node:assert/strict";
import { chromium } from "playwright";
import worker from "../cf-shell/worker.js";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const index = await (await fetch(origin)).text();
const initial = await (await fetch(origin + "/ui-version.json")).json();
assert(index.includes(JSON.stringify(initial)));
const target = n => ({ ...initial, version: String(n).padStart(24, "0") });
const shell = (path, body, status = 200) => worker.fetch(new Request(origin + path), {
  ASSETS: { fetch: () => new Response(body, { status }) },
});
for (const path of ["/__hmr", "/__hmr/status", "/__hmr/rebuild"]) {
  assert.equal((await shell(path, "")).status, 404);
}
const missing = await shell("/ui-version.json", "", 404);
assert.equal(missing.status, 404);
assert.equal(missing.headers.get("Cache-Control"), "no-store");
const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined,
  args: ["--enable-unsafe-swiftshader"] });
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", err => errors.push(err.message));
  let edge = initial, html = initial, loads = 0, checks = 0, streams = 0, generation = 1;
  page.on("request", req => {
    const path = new URL(req.url()).pathname;
    if (path === "/api/events") streams++;
    if (path.startsWith("/__hmr") || path === "/api/health") errors.push(path);
  });
  // Exercise the actual worker and Wasm app. Only the static deploy and
  // supervisor generation are synthetic. SSE uses a real server connection.
  const state = await (await fetch(origin + "/api/state")).json();
  await page.route(origin + "/api/drafts*", route => route.fulfill({ json: { ok: true } }));
  await page.route(origin + "/api/state*", async route => {
    state.devReload = { ...state.devReload, active: true, phase: "ready", generation };
    await route.fulfill({ json: state });
  });
  for (const path of ["/", "/ui-version.json"]) {
    await page.route(origin + path, async route => {
      const isIndex = path === "/";
      if (isIndex) loads++;
      else checks++;
      const body = isIndex ? index.replace(JSON.stringify(initial), JSON.stringify(html)) : JSON.stringify(edge);
      const res = await shell(path, body);
      assert.equal(res.headers.get("Cache-Control"), isIndex ? "no-store, no-transform" : "no-store");
      assert.equal(res.headers.get("X-Loom-Shell"), "cf-edge");
      await route.fulfill({ body: await res.text(), headers: Object.fromEntries(res.headers) });
    });
  }
  const ready = async () => {
    await page.waitForFunction(() => !!window.__loomUi, null, { timeout: 10000 });
    await page.waitForTimeout(350);
    assert.equal(await page.evaluate(() => location.hash), "#accounts");
    assert.equal(await page.evaluate(() => JSON.parse(window.__loomUi.saveState())["loom.activeView"]), "accounts");
  };
  const reconnect = () => page.evaluate(() => {
    window.__loomUi.api.loom_set_sse_role(false);
    window.__loomUi.api.loom_set_sse_role(true);
  });
  const expectReload = async (action, count) => {
    await Promise.all([page.waitForEvent("domcontentloaded", { timeout: 9000 }), action()]);
    await ready();
    assert.equal(loads, count);
  };
  await page.goto(origin + "/#accounts");
  await ready();
  const before = checks, firstStreams = streams;
  generation++;
  await page.evaluate(() => window.__loomUi.api.loom_a11y_action("retry_state", ""));
  await page.waitForTimeout(450);
  assert(checks > before, "new generation should trigger a static check");
  const afterGeneration = checks;
  await reconnect();
  await page.waitForTimeout(600);
  assert(streams > firstStreams && checks > afterGeneration);
  assert.equal(loads, 1);
  console.log("PASS unchanged CF shell, newer backend and real SSE reconnect");

  html = edge = target(2);
  await expectReload(() => page.evaluate(() => document.dispatchEvent(new Event("visibilitychange"))), 2);
  console.log("PASS foreground update with hash and view restored");

  html = edge = target(3);
  await expectReload(reconnect, 3);
  console.log("PASS SSE update");

  await page.evaluate(() => {
    const input = document.createElement("textarea");
    input.id = "editing";
    document.body.append(input);
    input.focus();
    input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
  });
  html = edge = target(4);
  await reconnect();
  await page.waitForTimeout(1500);
  assert.equal(loads, 3);
  await page.evaluate(() => {
    const input = document.getElementById("editing");
    input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
    input.value = "输入中";
    window.__loomUi.api.loom_a11y_action("set_composer", input.value);
    input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  });
  await page.waitForTimeout(1800);
  assert.equal(loads, 3);
  await expectReload(() => page.locator("#editing").blur(), 4);
  assert.equal(await page.evaluate(() => JSON.parse(window.__loomUi.saveState())["loom.chatDraft"]), "输入中");
  console.log("PASS composition and editing defer until blur, draft restored");

  edge = target(5); // Stale HTML still serves version 4 after navigation.
  await expectReload(reconnect, 5);
  const attempts = checks;
  for (let i = 0; i < 3; i++) {
    await reconnect();
    await page.waitForTimeout(450);
  }
  assert(checks > attempts);
  assert.equal(loads, 5);
  html = edge = target(6);
  await expectReload(reconnect, 6);
  assert.deepEqual(errors, []);
  console.log("PASS stale HTML reload guard, subsequent deployment still loads");
} finally {
  await browser.close();
}
