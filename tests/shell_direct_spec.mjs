import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import worker from "../cf-shell/worker.js";

test("shell rejects unknown paths, business requests, upgrades and writes without egress", async (t) => {
  const calls = [];
  t.mock.method(globalThis, "fetch", async () => {
    calls.push("external");
    return new Response();
  });
  const env = {
    ASSETS: {
      fetch: async (req) => {
        calls.push(new URL(req.url).pathname);
        return new Response();
      },
    },
  };
  for (const path of [
    "/api",
    "/api/state?space=main",
    "/api/events",
    "/api/p2p/signal",
    "/api/uploads",
    "/__hmr",
    "/oops",
    "/constructor",
    "/foo.js",
  ]) {
    for (const method of ["GET", "POST", "HEAD", "OPTIONS"]) {
      const r = await worker.fetch(new Request("https://shell.invalid" + path, { method }), env);
      assert.ok([404, 405].includes(r.status), path);
    }
  }
  for (const init of [{ method: "POST" }, { headers: { Upgrade: "websocket" } }]) {
    assert.ok(
      [404, 405].includes((await worker.fetch(new Request("https://shell.invalid/", init), env)).status),
    );
  }
  assert.deepEqual(calls, []);
  for (const path of ["/", "/js_bridge.mjs", "/loom_ui.wasm", "/ui-version.json"]) {
    assert.equal((await worker.fetch(new Request("https://shell.invalid" + path), env)).status, 200);
  }
  assert.deepEqual(calls, ["/", "/js_bridge.mjs", "/loom_ui.wasm", "/ui-version.json"]);
  for (const legacy of ["/pair.mjs", "/nodes.mjs", "/p2p.js"]) {
    assert.equal((await worker.fetch(new Request("https://shell.invalid" + legacy), env)).status, 404);
  }
});

async function server(t, serve) {
  const s = createServer(serve);
  await new Promise((resolve) => s.listen(0, "127.0.0.1", resolve));
  const stop = () => {
    s.close();
    s.closeAllConnections();
  };
  t.after(stop);
  return { origin: "http://127.0.0.1:" + s.address().port, stop };
}

async function serveBundle(req, res, embedded = false) {
  const url = new URL(req.url, "http://" + req.headers.host);
  const response = await worker.fetch(new Request(url, { method: req.method }), {
    ASSETS: {
      fetch: async () => {
        const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
        const data = await readFile(new URL("../ui/build/web/" + file, import.meta.url));
        return new Response(
          embedded && file === "index.html"
            ? data
                .toString()
                .replace('name="loom-mode" content="standalone"', 'name="loom-mode" content="embedded"')
            : data,
        );
      },
    },
  });
  res.writeHead(response.status, Object.fromEntries(response.headers));
  res.end(Buffer.from(await response.arrayBuffer()));
}

async function fakeNode(t, name, shell) {
  const requests = [];
  const node = await server(t, async (req, res) => {
    if (!shell && !req.url.startsWith("/api/")) return serveBundle(req, res, true);
    if (shell) res.setHeader("Access-Control-Allow-Origin", shell);
    res.setHeader("Access-Control-Allow-Headers", "authorization,content-type,if-none-match");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PUT, DELETE");
    if (req.method === "OPTIONS") return res.writeHead(204).end();
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    const body = Buffer.concat(parts);
    requests.push({ path: req.url, token: req.headers.authorization, body, cookie: req.headers.cookie });
    const path = req.url.split("?")[0];
    if (path === "/api/capabilities") return res.writeHead(404).end();
    if (path === "/api/redirect") return res.writeHead(307, { location: shell + "/api/redirect" }).end();
    if (path === "/api/events")
      return res
        .writeHead(200, { "content-type": "text/event-stream" })
        .write("event: ping\ndata: " + name + "\n\n");
    if (path === "/api/artifacts/x")
      return res.writeHead(200, { "content-type": "image/png", etag: "same" }).end(name);
    res.setHeader("Content-Type", "application/json");
    if (path === "/api/auth/status")
      return res.end(
        JSON.stringify({
          required: !!name,
          authenticated: !name || req.headers.authorization === "Bearer " + name,
        }),
      );
    if (name && req.headers.authorization !== "Bearer " + name) return res.writeHead(401).end();
    res.end(
      JSON.stringify({ version: 1, activeSpaceId: "main", tasks: [{ id: "same", title: name }], name }),
    );
  });
  return { ...node, requests };
}

test("A → B → A binds streams, blobs, uploads and credentials to a single mount", async (t) => {
  const { loadLoomWeb } = await import("../ui/web/js_bridge.mjs");
  const { NodeRuntime, directProfile } = await loadLoomWeb();
  let leaks = 0;
  const shell = await server(t, (_, res) => {
    leaks++;
    res.writeHead(404).end();
  });
  const a = await fakeNode(t, "A", shell.origin),
    b = await fakeNode(t, "B", shell.origin);
  const profile = (node) => directProfile(node.origin, "same", shell.origin);
  for (const origin of [
    shell.origin,
    "https://a:b@example.org",
    "file:///tmp",
    a.origin + "/api",
    a.origin + "?token=x",
  ]) {
    assert.throws(() => profile({ origin }));
  }
  const pa = profile(a),
    pb = profile(b);
  assert.notEqual(pa.node_id, pb.node_id);
  const mount = (p, epoch) => new NodeRuntime(p, epoch, { shell: shell.origin });
  const first = mount(pa, 1);
  await assert.rejects(first.request("/api/chat", { method: "POST" }));
  await first.connect("A");
  const sse = (await first.subscribe("/api/events")).body.getReader();
  assert.match(new TextDecoder().decode((await sse.read()).value), /data: A/);
  const pending = sse.read();
  first.close();
  await assert.rejects(pending);
  for (const [p, name, i] of [
    [pb, "B", 2],
    [pa, "A", 3],
  ]) {
    const runtime = mount(p, i);
    await runtime.connect(name);
    const state = await (await runtime.request("/api/state")).json();
    assert.deepEqual(state.tasks, [{ id: "same", title: name }]);
    assert.equal(await (await runtime.resource("/api/artifacts/x")).text(), name);
    await runtime.request("/api/uploads/sessions/x/chunks/0", {
      method: "PUT",
      body: new TextEncoder().encode(name),
    });
    await assert.rejects(first.request("/api/chat", { method: "POST" }));
    for (const bad of [
      "//example.org/api/state",
      shell.origin + "/api/state",
      "/api/../evil",
      "/api/p2p/signal",
      "/api/redirect",
    ]) {
      await assert.rejects(runtime.request(bad));
    }
    if (name === "A") {
      a.stop();
      await assert.rejects(runtime.request("/api/chat", { method: "POST", body: "private" }));
      assert.equal(runtime.status, "connecting");
    }
    runtime.close();
  }
  for (const [node, name] of [
    [a, "A"],
    [b, "B"],
  ]) {
    assert.ok(node.requests.every((r) => !r.cookie && (!r.token || r.token === "Bearer " + name)));
    assert.deepEqual(
      node.requests.filter((r) => r.path.includes("/chunks/")).map((r) => r.body.toString()),
      [name],
    );
  }
  assert.equal(leaks, 0);
});

// LOOM_BROWSER_TEST=1 runs the real built Wasm app with Playwright + Chromium.
if (process.env.LOOM_BROWSER_TEST)
  test("Wasm mounts, independent windows, recovery, revocation and zero shell API traffic", async (t) => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({
      channel: process.env.CHROME_CHANNEL || undefined,
      args: ["--enable-unsafe-swiftshader"],
    });
    t.after(() => browser.close());
    const leaks = [],
      errors = [];
    const shell = await server(t, async (req, res) => {
      if (req.url.startsWith("/api")) leaks.push(req.url);
      return serveBundle(req, res);
    });
    const a = await fakeNode(t, "A", shell.origin),
      b = await fakeNode(t, "B", shell.origin);
    const context = await browser.newContext();
    const tab = async () => {
      const page = await context.newPage();
      page.setDefaultTimeout(6000);
      page.on("pageerror", (e) => {
        errors.push(e.message);
        console.error(e);
      });
      page.on("request", (r) => {
        if (r.url().startsWith(shell.origin + "/api")) leaks.push(r.url());
      });
      await page.addInitScript(() => {
        window.originalFetch = window.fetch;
        localStorage.setItem("loom.outbox", "legacy");
      });
      await page.goto(shell.origin);
      await page.waitForFunction(() => !!window.__loomNodes?.isOpen() && !!window.__loomUi?.api?.loom_nodes_is_open?.());
      return page;
    };
    const snap = (page) => page.evaluate(() => JSON.parse(window.__loomUi.saveState()));
    const manage = (page) => page.evaluate(() => window.__loomUi.api.loom_a11y_action("manage_nodes", ""));
    const ready = async (page, name) => {
      try {
        await page.waitForFunction(
          (n) =>
            !window.__loomNodes?.isOpen() &&
            window.__loomUi &&
            !window.__loomUi.api?.loom_nodes_is_open?.() &&
            JSON.parse(window.__loomUi.saveState())["loom.nodeAlias"] === n,
          name,
        );
      } catch (e) {
        console.error(await page.evaluate(() => JSON.stringify(window.__loomNodes?.getState?.() || {})));
        throw e;
      }
      assert.equal(await page.evaluate(() => window.fetch === window.originalFetch), true);
    };
    const add = async (page, node, name) => {
      await page.evaluate(
        ({ origin, alias, token }) =>
          window.__loomNodes.dispatch({ action: "connect_legacy", nodeId: "", alias, origin, token }),
        { origin: node.origin, alias: name, token: name },
      );
      await ready(page, name);
    };
    const page = await tab();
    await add(page, a, "A");
    await page.waitForFunction(() => !!window.__loomSync?.isLeader);
    await page.evaluate(() => window.__loomUi.api.loom_a11y_action("set_composer", "private A"));
    const idA = (await snap(page))["loom.nodeId"];
    await manage(page);
    await page.waitForFunction(() => !!window.__loomNodes?.isOpen());
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (String(key).startsWith("window:")) {
          IDBObjectStore.prototype.put = original;
          throw new DOMException("Full", "QuotaExceededError");
        }
        return original.call(this, value, key);
      };
    });
    await page.evaluate(() =>
      window.__loomNodes.dispatch({ action: "connect_legacy", nodeId: "", alias: "Fail", origin: "https://unreachable.invalid", token: "" }),
    );
    await page.waitForFunction(() =>
      /kept the current node|保留当前节点|Unable to connect|无法连接/i.test(window.__loomNodes?.getState?.()?.errorMsg || ""),
    );
    assert.equal((await snap(page))["loom.chatDraft"], "private A");
    await add(page, b, "B");
    assert.equal((await snap(page))["loom.chatDraft"], "");
    const second = await tab();
    const idB = await second.evaluate(() => window.__loomNodes.getState().rows.find((r) => r.alias === "B")?.nodeId || "");
    await second.evaluate(
      ({ nodeId }) => window.__loomNodes.dispatch({ action: "connect_legacy", nodeId, alias: "B", origin: "", token: "B" }),
      { nodeId: idB },
    );
    await ready(second, "B");
    assert.notEqual(
      await page.evaluate(() => window.__loomSync.isLeader),
      await second.evaluate(() => window.__loomSync.isLeader),
    );
    await manage(page);
    await page.evaluate(({ nodeId }) => window.__loomNodes.dispatch({ action: "select", nodeId }), { nodeId: idA });
    await ready(page, "A");
    const saved = await snap(page);
    assert.equal(saved["loom.chatDraft"], "private A");
    assert.equal(saved["loom.nodeId"], idA);
    assert.equal((await snap(second))["loom.nodeAlias"], "B");
    assert.equal(await page.evaluate(() => localStorage.getItem("loom.outbox")), "legacy");
    await manage(page);
    await page.evaluate(({ nodeId }) => window.__loomNodes.dispatch({ action: "remove", nodeId }), { nodeId: idB });
    await second.waitForFunction(() => !!window.__loomNodes?.isOpen());
    assert.equal((await snap(page))["loom.nodeId"], idA);
    await page.evaluate(() => window.__loomNodes.dispatch({ action: "logout" }));
    await page.waitForFunction(() => !!window.__loomNodes?.isOpen() && !window.__loomNodes?.getState?.()?.activeId);
    assert.deepEqual(leaks, []);
    assert.deepEqual(errors, []);
    for (const [n, name] of [
      [a, "A"],
      [b, "B"],
    ]) {
      assert(n.requests.some((r) => r.path.startsWith("/api/events")));
      assert(n.requests.every((r) => !r.token || r.token === "Bearer " + name));
    }
  });

test("version errors, HTML and missing authentication never unlock a bookmark", async () => {
  const { loadLoomWeb } = await import("../ui/web/js_bridge.mjs");
  const { NodeRuntime, directProfile } = await loadLoomWeb();
  const shell = "https://shell.invalid";
  const profile = directProfile("https://node.invalid", "node", shell);
  for (const [caps, auth, state] of [
    [200, null, null],
    [401, null, null],
    [404, "<html>", null],
    [404, { required: true, authenticated: false }, null],
    [404, { required: false, authenticated: true }, { tasks: "wrong", version: 1 }],
  ]) {
    const calls = [];
    const r = new NodeRuntime(profile, 1, {
      shell,
      fetchImpl: async (url, init) => {
        assert.equal(init.credentials, "omit");
        assert.equal(init.redirect, "error");
        calls.push(new URL(url).pathname);
        if (calls.length === 1) {
          assert.equal(init.headers.has("Authorization"), false);
          return new Response("", { status: caps });
        }
        if (typeof auth === "string") return new Response(auth, { headers: { "content-type": "text/html" } });
        return Response.json(calls.length === 2 ? auth : state);
      },
    });
    await assert.rejects(r.connect("node-secret"));
    await assert.rejects(r.request("/api/chat", { method: "POST" }));
    assert.equal(calls.length, state ? 3 : auth ? 2 : 1);
    r.close();
  }
  assert.throws(() => new NodeRuntime({ ...profile, mode: "paired" }, 1, { shell }));
  assert.throws(() => new NodeRuntime({ ...profile, origin: shell, mode: "embedded" }, 1, { shell }));
});

test("late upload acknowledgement cannot enter the next generation of A", async () => {
  const { loadLoomWeb } = await import("../ui/web/js_bridge.mjs");
  const { NodeRuntime, directProfile } = await loadLoomWeb();
  const shell = "https://shell.invalid";
  const p = directProfile("https://node.invalid", "A", shell);
  let respond;
  const fetchImpl = async (url) => {
    if (url.endsWith("/capabilities")) return new Response(null, { status: 404 });
    if (url.endsWith("/auth/status")) return Response.json({ required: false, authenticated: true });
    if (url.includes("/state?")) return Response.json({ tasks: [], version: 1 });
    return new Promise((resolve) => {
      respond = resolve;
    });
  };
  const old = new NodeRuntime(p, 1, { shell, fetchImpl });
  await old.connect();
  const stale = old.request("/api/uploads/sessions/x/chunks/0", { method: "PUT", body: "old" });
  old.close();
  const current = new NodeRuntime(p, 3, { shell, fetchImpl });
  await current.connect();
  respond(Response.json({ receivedChunks: [0] }));
  await assert.rejects(stale, { name: "AbortError" });
  assert.equal(current.status, "direct");
  current.close();
});

test("interrupted embedded requests recover without logout, a real 401 still locks the node", async () => {
  const { loadLoomWeb } = await import("../ui/web/js_bridge.mjs");
  const { NodeRuntime, directProfile } = await loadLoomWeb();
  const shell = "http://192.168.1.2:7420";
  let reply;
  const runtime = new NodeRuntime(directProfile(shell, "local", shell, true), 1, {
    shell,
    embedded: true,
    fetchImpl: async (url) => {
      if (url.endsWith("/capabilities")) return new Response(null, { status: 404 });
      if (url.endsWith("/auth/status")) return Response.json({ required: false, authenticated: true });
      if (url.includes("/state?")) return Response.json({ tasks: [], version: 1 });
      return reply();
    },
  });
  await runtime.connect();
  reply = () => {
    throw new TypeError("network interrupted");
  };
  await assert.rejects(runtime.subscribe("/api/events"), TypeError);
  assert.equal(runtime.status, "connecting");
  reply = () => Response.error();
  assert.equal((await runtime.request("/api/state")).status, 0);
  reply = () => Response.json({ version: 2 });
  await runtime.request("/api/version");
  assert.equal(runtime.status, "direct");
  reply = () => Response.json({ auth_required: true }, { status: 401 });
  await assert.rejects(runtime.subscribe("/api/events"), { code: "AUTH" });
  assert.equal(runtime.status, "auth");
  await assert.rejects(runtime.request("/api/state"), { code: "OFFLINE" });
  runtime.close();
});

test("connectOffline enables cache-only offline mount and connectSignal cancels pending dial", async () => {
  const { loadLoomWeb } = await import("../ui/web/js_bridge.mjs");
  const { NodeRuntime, directProfile } = await loadLoomWeb();
  const shell = "https://shell.invalid";
  const profile = directProfile("https://node.invalid", "Offline Node", shell);
  const offlineRt = new NodeRuntime(profile, 1, { shell });
  offlineRt.connectOffline();
  assert.equal(offlineRt.status, "offline");
  assert.equal(offlineRt.reason, "Viewing cached data offline");
  await assert.rejects(offlineRt.request("/api/chat", { method: "POST" }), { code: "OFFLINE" });
  offlineRt.close();

  const abortCtrl = new AbortController();
  const slowRt = new NodeRuntime(profile, 2, {
    shell,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      }),
  });
  const pending = slowRt.connect("tok", undefined, abortCtrl.signal);
  abortCtrl.abort(Object.assign(new Error(""), { code: "CANCELLED" }));
  await assert.rejects(pending, { code: "CANCELLED" });
  slowRt.close();
});

if (process.env.LOOM_BROWSER_TEST)
  test("embedded HTTP resume recovers interrupted IndexedDB writes and reconnects SSE after a frozen lease", async (t) => {
    const { chromium, webkit } = await import("playwright");
    const browser = process.env.WEBKIT_EXECUTABLE
      ? await webkit.launch({ executablePath: process.env.WEBKIT_EXECUTABLE })
      : await chromium.launch({
          channel: process.env.CHROME_CHANNEL || undefined,
          args: ["--enable-unsafe-swiftshader"],
        });
    t.after(() => browser.close());
    const node = await fakeNode(t, "", null);
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
      // LAN HTTP lacks Web Locks. Use real IDB, including the null-error abort
      // a suspended page can observe before or after visibility is restored.
      Object.defineProperty(navigator, "locks", { value: undefined });
      window.hide = (hidden) => {
        Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      window.writes = [];
      window.dbs = new Map();
      const open = IDBFactory.prototype.open;
      IDBFactory.prototype.open = function (...args) {
        const req = open.apply(this, args);
        req.addEventListener("success", () => dbs.set(args[0], req.result));
        return req;
      };
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        if (window.full && String(key).startsWith("window:")) {
          throw new DOMException("Full", "QuotaExceededError");
        }
        const request = put.call(this, value, key);
        if (String(key).startsWith("window:")) {
          const tx = this.transaction;
          const draft = value["loom.chatDraft"];
          tx.addEventListener("complete", () => writes.push(draft));
          if (document.hidden && !window.interrupted) {
            tx.addEventListener("abort", () => (window.interrupted = true));
            queueMicrotask(() => tx.abort());
          }
        }
        return request;
      };
    });
    const stream = () => page.waitForResponse((r) => r.url().startsWith(node.origin + "/api/events"));
    const connected = stream();
    await page.goto(node.origin);
    await page.waitForFunction(() => !!window.__loomUi && window.__loomSync?.isLeader);
    await connected;
    await page.evaluate(() => {
      __loomUi.api.loom_a11y_action("set_composer", "before freeze");
      hide(true);
    });
    await page.waitForFunction(() => window.interrupted);
    const resumed = stream();
    await page.evaluate(() => {
      const now = Date.now;
      Date.now = () => now() + 60000;
      hide(false);
      window.dispatchEvent(new Event("focus"));
      window.dispatchEvent(new Event("pageshow"));
    });
    assert.equal(await page.evaluate(() => window.__loomNodes.isOpen()), false);
    await page.waitForFunction(() => writes.includes("before freeze"));
    await resumed;
    assert.equal(await page.locator("#storage-warning").textContent(), "");
    // close() itself emits no close event. Detect a stale handle on use too.
    await page.evaluate(() => {
      for (const db of dbs.values()) db.close();
      __loomUi.api.loom_a11y_action("set_composer", "after close");
      hide(true);
      hide(false);
    });
    await page.waitForFunction(() => writes.includes("after close"));
    assert.equal(await page.evaluate(() => window.__loomNodes.isOpen()), false);
    await page.evaluate(() => __loomUi.api.loom_a11y_action("manage_nodes", ""));
    await page.waitForFunction(() => window.__loomNodes.isOpen() && window.__loomNodes.getState().rows.length > 0);
    assert.equal(await page.evaluate(() => window.__loomNodes.getState().errorMsg), "");
    await page.evaluate(() => window.__loomNodes.dispatch({ action: "close" }));

    // Simulate a forced close event and a persistent failure. Distinguish
    // background durability warnings from the explicit switch guard above.
    await page.evaluate(() => {
      for (const db of dbs.values()) {
        db.close();
        db.dispatchEvent(new Event("close"));
      }
      window.full = true;
      __loomUi.api.loom_a11y_action("set_composer", "after quota");
      hide(true);
      hide(false);
    });
    await page.locator("#storage-warning").waitFor();
    assert.equal(await page.evaluate(() => window.__loomNodes.isOpen()), false);
    await page.evaluate(() => {
      window.full = false;
      window.dispatchEvent(new Event("pagehide"));
    });
    await page.waitForFunction(() => writes.includes("after quota"));
    await page.locator("#storage-warning").waitFor({ state: "hidden" });
    assert.deepEqual(errors, []);
  });

if (process.env.LOOM_BROWSER_TEST)
  test("sent composer stays empty across interrupted save, resume and remount", async (t) => {
    const { chromium, webkit } = await import("playwright");
    const browser = process.env.WEBKIT_EXECUTABLE
      ? await webkit.launch({ executablePath: process.env.WEBKIT_EXECUTABLE })
      : await chromium.launch({
          channel: process.env.CHROME_CHANNEL || undefined,
          args: ["--enable-unsafe-swiftshader"],
        });
    t.after(() => browser.close());
    const node = await fakeNode(t, "", null);
    const page = await browser.newPage();
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
      window.hide = (hidden) => {
        Object.defineProperty(document, "hidden", { value: hidden, configurable: true });
        document.dispatchEvent(new Event("visibilitychange"));
      };
      window.writes = [];
      const put = IDBObjectStore.prototype.put;
      IDBObjectStore.prototype.put = function (value, key) {
        const request = put.call(this, value, key);
        if (String(key).startsWith("window:")) {
          const tx = this.transaction;
          const copy = structuredClone(value);
          window.slotKey = key;
          tx.addEventListener("complete", () => writes.push(copy));
          if (window.interrupt) {
            window.interrupt = false;
            tx.addEventListener("abort", () => (window.interrupted = true));
            queueMicrotask(() => tx.abort());
          }
        }
        return request;
      };
    });
    const ready = () => page.waitForFunction(() => !!window.__loomUi && !!window.__loomSync);
    await page.goto(node.origin);
    await ready();
    await page.evaluate(() => {
      __loomUi.api.loom_a11y_action("set_composer", "send once");
      window.dispatchEvent(new Event("input"));
    });
    await page.waitForFunction(() => writes.at(-1)?.["loom.chatDraft"] === "send once");
    await page.evaluate(() => {
      window.interrupt = true;
      hide(true);
    });
    await page.waitForFunction(() => window.interrupted);
    const sent = page.waitForResponse(node.origin + "/api/chat");
    await page.evaluate(() => {
      __loomUi.api.loom_a11y_action("submit_composer", "");
      hide(false);
      window.dispatchEvent(new Event("pageshow"));
    });
    assert.ok((await sent).ok());
    await page.waitForFunction(() => writes.at(-1)?.["loom.outbox"] === "[]");
    const slot = await page.evaluate(() => writes.filter((s) => s["loom.outbox"]?.includes("send once")));
    assert.ok(slot.length);
    for (const s of slot) {
      assert.equal(s["loom.chatDraft"], "", "outbox must commit with the cleared composer");
      assert.ok(!s["loom.localDrafts"].includes("send once"));
    }
    // Simulate a discard without a final successful lifecycle save.
    const [slotKey, previous] = await page.evaluate(() => {
      for (const event of ["pagehide", "visibilitychange"])
        window.addEventListener(event, (e) => e.stopImmediatePropagation(), true);
      return [window.slotKey, writes.at(-1)];
    });
    assert.equal(previous["loom.chatDraft"], "");
    assert.ok(!previous["loom.localDrafts"].includes("send once"));
    await page.reload();
    await ready();
    assert.equal(await page.evaluate(() => window.slotKey), slotKey);
    assert.equal(await page.evaluate(() => JSON.parse(__loomUi.saveState())["loom.chatDraft"]), "");
    assert.equal(node.requests.filter((r) => r.path === "/api/chat").length, 1);
    assert.deepEqual(errors, []);
  });

if (process.env.LOOM_BROWSER_TEST)
  test("paired fallback edit survives a stale rename, reload and another node advertisement", async t => {
    const { chromium } = await import("playwright");
    const browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || undefined });
    t.after(() => browser.close());
    const shell = await server(t, serveBundle);
    const context = await browser.newContext({ locale: "en-US" });
    const page = await context.newPage();
    page.setDefaultTimeout(6000);
    await page.goto(shell.origin);
    await page.waitForFunction(() => !!window.__loomNodes?.isOpen());
    const row = {
      mode: "paired", alias: "Saved", node_id: "ln1_" + "a".repeat(52),
      device_id: "ld1_" + "b".repeat(52), signal_url: "wss://signal.example",
      policy: "direct_only", stun_urls: [],
    };
    await page.evaluate(async p => {
      const { loadLoomWeb } = await import("/js_bridge.mjs");
      const { LocalStore } = await loadLoomWeb();
      const db = new LocalStore("loom_profiles_v2");
      await db.write(p.node_id, p);
      db.close();
    }, row);
    await page.reload();
    await page.waitForFunction(() => window.__loomNodes?.getState?.()?.rows?.length === 1);
    const edit = async (value, expected) => {
      const old = await page.evaluate((id) => window.__loomNodes.getState().rows.find((r) => r.nodeId === id)?.fallbackUrl || "", row.node_id);
      assert.equal(old, expected);
      if (value !== null) {
        await page.evaluate(
          ({ nodeId, fallbackUrl }) => window.__loomNodes.dispatch({ action: "update_fallback", reqId: 1, nodeId, fallbackUrl }),
          { nodeId: row.node_id, fallbackUrl: value },
        );
      }
    };
    const url = "https://old.example";
    await edit(url + "/", "");
    // Another window still has a row captured before the clear.
    const stale = await context.newPage();
    await stale.goto(shell.origin);
    await stale.waitForFunction(() => window.__loomNodes?.getState?.()?.rows?.length === 1);
    await edit("", url);
    await stale.evaluate(
      ({ nodeId }) => window.__loomNodes.dispatch({ action: "rename", reqId: 2, nodeId, alias: "Updated" }),
      { nodeId: row.node_id },
    );
    await page.reload();
    await page.waitForFunction(() => window.__loomNodes?.getState?.()?.rows?.length === 1);
    await edit(null, "");
    const saved = await page.evaluate(async ({ id, url }) => {
      const { loadLoomWeb } = await import("/js_bridge.mjs");
      const { LocalStore, effectiveFallbackUrl } = await loadLoomWeb();
      const db = new LocalStore("loom_profiles_v2");
      const profile = await db.read(id);
      db.close();
      return [profile.alias, profile.fallback_url, effectiveFallbackUrl(profile, { fallback_url: url })];
    }, { id: row.node_id, url });
    assert.deepEqual(saved, ["Updated", "", ""]);
  });
