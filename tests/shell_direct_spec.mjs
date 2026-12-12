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
  for (const path of ["/", "/nodes.mjs", "/loom_ui.wasm", "/ui-version.json"]) {
    assert.equal((await worker.fetch(new Request("https://shell.invalid" + path), env)).status, 200);
  }
  assert.deepEqual(calls, ["/", "/nodes.mjs", "/loom_ui.wasm", "/ui-version.json"]);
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

async function fakeNode(t, name, shell) {
  const requests = [];
  const node = await server(t, async (req, res) => {
    res.setHeader("Access-Control-Allow-Origin", shell);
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
        JSON.stringify({ required: true, authenticated: req.headers.authorization === "Bearer " + name }),
      );
    if (req.headers.authorization !== "Bearer " + name) return res.writeHead(401).end();
    res.end(
      JSON.stringify({ version: 1, activeSpaceId: "main", tasks: [{ id: "same", title: name }], name }),
    );
  });
  return { ...node, requests };
}

test("A → B → A binds streams, blobs, uploads and credentials to a single mount", async (t) => {
  const { NodeRuntime, directProfile } = await import("../ui/web/nodes.mjs");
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
      assert.equal(runtime.status, "offline");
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
      const url = new URL(req.url, "http://" + req.headers.host);
      if (url.pathname.startsWith("/api")) leaks.push(req.url);
      const response = await worker.fetch(new Request(url, { method: req.method }), {
        ASSETS: {
          fetch: async () => {
            const file = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
            return new Response(await readFile(new URL("../ui/build/web/" + file, import.meta.url)));
          },
        },
      });
      res.writeHead(response.status, Object.fromEntries(response.headers));
      res.end(Buffer.from(await response.arrayBuffer()));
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
      await page.locator("#nodes[open]").waitFor();
      return page;
    };
    const snap = (page) => page.evaluate(() => JSON.parse(window.__loomUi.saveState()));
    const manage = (page) => page.evaluate(() => window.__loomUi.api.loom_a11y_action("manage_nodes", ""));
    const ready = async (page, name) => {
      try {
        await page.waitForFunction(
          (n) =>
            !document.querySelector("#nodes").open &&
            window.__loomUi &&
            JSON.parse(window.__loomUi.saveState())["loom.nodeAlias"] === n,
          name,
        );
      } catch (e) {
        console.error(await page.locator("#nodes").innerText());
        throw e;
      }
      assert.equal(await page.evaluate(() => window.fetch === window.originalFetch), true);
    };
    const add = async (page, node, name) => {
      if (!(await page.locator("#nodes form").isVisible())) await page.getByText("＋ 添加节点").click();
      await page.locator("#nodes [name=alias]").fill(name);
      await page.locator("#nodes [name=address]").fill(node.origin);
      await page.locator("#nodes [name=token]").fill(name);
      await page.locator("#nodes form button").click();
      await ready(page, name);
    };
    const page = await tab();
    await add(page, a, "A");
    await page.waitForFunction(() => !!window.__loomSync?.isLeader);
    await page.evaluate(() => window.__loomUi.api.loom_a11y_action("set_composer", "private A"));
    const idA = (await snap(page))["loom.nodeId"];
    await manage(page);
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
    await page.locator("#nodes section div button:first-child").first().click();
    await page.waitForFunction(() =>
      document.querySelector("#nodes [role=alert]").textContent.includes("保留当前节点"),
    );
    assert.equal((await snap(page))["loom.chatDraft"], "private A");
    await page.getByText("＋ 添加节点").click();
    await add(page, b, "B");
    assert.equal((await snap(page))["loom.chatDraft"], "");
    const second = await tab();
    await second.locator("#nodes section div").filter({ hasText: /^B/ }).getByText("编辑").click();
    await second.locator("#nodes [name=token]").fill("B");
    await second.locator("#nodes form button").click();
    await ready(second, "B");
    assert.notEqual(
      await page.evaluate(() => window.__loomSync.isLeader),
      await second.evaluate(() => window.__loomSync.isLeader),
    );
    await manage(page);
    await page.locator("#nodes section div button:first-child").filter({ hasText: /^A/ }).click();
    await ready(page, "A");
    const saved = await snap(page);
    assert.equal(saved["loom.chatDraft"], "private A");
    assert.equal(saved["loom.nodeId"], idA);
    assert.equal((await snap(second))["loom.nodeAlias"], "B");
    assert.equal(await page.evaluate(() => localStorage.getItem("loom.outbox")), "legacy");
    await manage(page);
    page.on("dialog", (d) => d.accept());
    await page.locator("#nodes section div").filter({ hasText: /^B/ }).getByText("删除").click();
    await second.waitForFunction(() => !window.__loomUi);
    assert.equal((await snap(page))["loom.nodeId"], idA);
    await page.getByText("退出节点").click();
    await page.waitForFunction(() => !window.__loomUi);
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
  const { NodeRuntime, directProfile } = await import("../ui/web/nodes.mjs");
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
  const { NodeRuntime, directProfile } = await import("../ui/web/nodes.mjs");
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
