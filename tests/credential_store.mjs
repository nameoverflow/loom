import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mkdtemp, rm, readFile } from "node:fs/promises";
import { once } from "node:events";
import { chromium, webkit } from "playwright";

for (const browser of [chromium, webkit])
  test(
    browser.name() +
      (browser === webkit
        ? " restores keys or blocks before pairing"
        : " IndexedDB private keys survive reload"),
    { timeout: 18000 },
    async (t) => {
      const assets = new Map([
        ...(await Promise.all(
          ["js_bridge.mjs"].map(async (name) => [
            "/" + name,
            { type: "text/javascript", body: await readFile(new URL("../ui/web/" + name, import.meta.url)) },
          ]),
        )),
        ...(await Promise.all(
          [["loom_ui.mjs", "text/javascript"], ["loom_ui.wasm", "application/wasm"]].map(async ([name, type]) => [
            "/" + name,
            { type, body: await readFile(new URL("../ui/build/web/" + name, import.meta.url)) },
          ]),
        )),
      ]);
      const server = createServer((req, res) => {
        const path = (req.url || "/").split("?")[0];
        if (assets.has(path)) {
          const item = assets.get(path);
          res.writeHead(200, { "Content-Type": item.type }).end(item.body);
        } else res.writeHead(200, { "Content-Type": "text/html" }).end("<title>Loom storage test</title>");
      }).listen(0, "127.0.0.1");
      await once(server, "listening");
      t.after(() => server.close());
      const dir = await mkdtemp(join(process.env.LOOM_WORKSPACE || tmpdir(), "credential-"));
      const b =
        browser === chromium
          ? await browser.launchPersistentContext(dir, { channel: process.env.CHROME_CHANNEL || "chrome" })
          : await browser.launch({ executablePath: process.env.WEBKIT_BIN });
      t.after(async () => {
        try {
          await b.close();
        } finally {
          await rm(dir, { recursive: true, force: true });
        }
      });
      const p = b.pages?.()[0] || (await b.newPage());
      p.on("pageerror", (e) => console.error(e.message));
      await p.goto("http://127.0.0.1:" + server.address().port);
      const outcome = await p.evaluate(async () => {
        const { loadLoomWeb } = await import("/js_bridge.mjs");
        const { storedKeys, persistableDeviceKeys, LocalStore } = await loadLoomWeb();
        const db = new LocalStore("probe");
        let writing = false;
        try {
          const keys = await storedKeys();
          writing = true;
          await db.write("device", persistableDeviceKeys(keys));
          return "stored";
        } catch (e) {
          if (e.code !== "PLATFORM" || writing) throw e;
          return "blocked";
        } finally {
          db.close();
        }
      });
      if (outcome === "blocked") {
        assert.equal(browser.name(), "webkit");
        t.diagnostic("Browser cannot persist these keys. Pairing blocked before signaling.");
        return;
      }
      await p.reload();
      const ok = await p.evaluate(async () => {
        const { loadLoomWeb } = await import("/js_bridge.mjs");
        const { sign, verify, sealBox, openBox, restoreDeviceKeys, LocalStore } = await loadLoomWeb();
        const db = new LocalStore("probe");
        const raw = await db.read("device");
        db.close();
        const keys = await restoreDeviceKeys(raw);
        await verify(keys.ed, "test", await sign(keys, "test", { v: 1 }));
        const { enc, ct } = await sealBox(keys.x, "test", "", new Uint8Array([1, 2]));
        const result = await openBox(keys, "test", "", enc, ct);
        return !keys.signing.extractable && !keys.decrypt.extractable && result.join() === "1,2";
      });
      assert.equal(ok, true);
    },
  );
