import jsQR from "jsqr";
// Run from the source root with a built Loom binary, local Miniflare 4 and Chrome.
import test from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { createHash, X509Certificate } from "node:crypto";
import { resolve } from "node:path";
import { tmpdir } from "node:os";
import { chromium } from "playwright";
import shellWorker from "../cf-shell/worker.js";
const { Miniflare } = createRequire(new URL("../cf-signal/package.json", import.meta.url))("miniflare");
const exec = promisify(execFile);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
test("paired direct DC", { timeout: process.env.LOOM_SOAK ? 1050000 : 360000 }, async (t) => {
  const dir = await mkdtemp(resolve(process.env.LOOM_WORKSPACE || tmpdir(), "rtc-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const key = dir + "/key.pem",
    cert = dir + "/cert.pem";
  await exec(process.env.OPENSSL || "openssl", [
    "req",
    "-nodes",
    "-x509",
    "-newkey",
    "rsa:2048",
    "-keyout",
    key,
    "-out",
    cert,
    "-subj",
    "/CN=localhost",
    "-days",
    "1",
    "-addext",
    "subjectAltName=DNS:localhost",
  ]);
  const pin = createHash("sha256")
    .update(new X509Certificate(await readFile(cert)).publicKey.export({ type: "spki", format: "der" }))
    .digest("base64");
  const mf = new Miniflare({
    modules: true,
    modulesRules: [{ type: "ESModule", include: ["**/*.js"] }],
    scriptPath: resolve("cf-signal/worker.js"),
    durableObjects: { ROOM: "Room" },
    compatibilityDate: "2025-06-01",
    https: true,
    httpsKeyPath: key,
    httpsCertPath: cert,
    host: "127.0.0.1",
    verbose: false,
  });
  let stopped = false;
  t.after(() => (stopped ? undefined : mf.dispose()));
  const signal = "wss://localhost:" + (await mf.ready).port + "/v1/ws";
  const bin = resolve("build/loom");
  const env = { ...process.env, SSL_CERT_FILE: cert, LOOM_DISABLE_SHIM: "1" };
  for (const k of Object.keys(env)) if (k.startsWith("LOOM_") && k !== "LOOM_DISABLE_SHIM") delete env[k];
  const home = dir + "/a";
  const { mkdir } = await import("node:fs/promises");
  await mkdir(home);
  await writeFile(
    home + "/loom.toml",
    'provider = "mock"\n[remote]\nenabled = true\nsignal_url = "' + signal + '"\nstun_urls = []\n',
  );
  const portPicker = createServer().listen(0, "127.0.0.1");
  await once(portPicker, "listening");
  const port = String(portPicker.address().port);
  await new Promise((r) => portPicker.close(r));
  const proc = spawn(bin, ["--data", home, "serve", "--port", port, "--no-daemon"], { env });
  proc.on("exit", (code, signal) => console.log("node exit", code, signal));
  t.after(() => proc.kill());
  proc.stderr.on("data", (b) => console.error(b.toString().slice(0, 180)));
  const cli = async (...a) => (await exec(bin, ["--data", home, ...a], { env })).stdout;
  for (let i = 0; i < 80; i++) {
    try {
      await stat(home + "/runtime/pair.sock");
      break;
    } catch {
      await pause(100);
    }
  }
  const output = await cli("pair", "--owner");
  const code = output.trim().split("\n").at(-1);
  assert.ok(code.startsWith("L1-"));
  console.log("CLI ready");
  const leaks = [];
  const shell = createServer(async (req, res) => {
    const url = new URL(req.url, "http://" + req.headers.host);
    if (url.pathname.startsWith("/api")) leaks.push(url.pathname);
    const response = await shellWorker.fetch(new Request(url), {
      ASSETS: {
        fetch: async () => {
          const path = url.pathname === "/" ? "index.html" : url.pathname.slice(1);
          return new Response(await readFile(resolve("ui/build/web", path)));
        },
      },
    });
    res.writeHead(response.status, Object.fromEntries(response.headers));
    res.end(Buffer.from(await response.arrayBuffer()));
  });
  shell.listen(0, "127.0.0.1");
  await once(shell, "listening");
  t.after(() => shell.close());
  const browser = await chromium.launch({
    channel: process.env.CHROME_CHANNEL || "chrome",
    args: [
      ...(process.env.LOOM_NUMERIC_HOSTS
        ? ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"]
        : []),
      "--enable-unsafe-swiftshader",
      "--ignore-certificate-errors-spki-list=" + pin,
    ],
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.on("pageerror", (e) => console.error(e.message));
  page.on("console", (m) => {
    if (m.text().startsWith("stage ")) console.log(m.text());
  });
  await page.goto("http://127.0.0.1:" + shell.address().port + "/");
  const frames = [];
  const cdp = await page.context().newCDPSession(page);
  await cdp.send("Network.enable");
  cdp.on("Network.webSocketFrameSent", ({ response }) => {
    frames.push([JSON.parse(response.payloadData).t, response.payloadData.length]);
  });
  if (process.env.LOOM_NUMERIC_HOSTS)
    await page.evaluate(async () => {
      const stream = await navigator.mediaDevices.getUserMedia({ video: true });
      stream.getTracks().forEach((track) => track.stop());
    });
  const path = await page.evaluate(async (code) => {
    const { deviceKeys, invitation, connectPeer } = await import("/pair.mjs");
    const { createDataChannelTransport } = await import("/p2p.js");
    const keys = await deviceKeys();
    const peer = await connectPeer({
      keys,
      invite: await invitation(code),
      signal: new AbortController().signal,
      persist: async (profile) => {
        window.state = { profile, keys };
      },
      stage: (s) => console.log("stage " + s),
    });
    window.rpc = createDataChannelTransport(peer.dc);
    return peer.path;
  }, code);
  console.log(path);
  assert.equal(path.remote, "host");
  if (process.env.LOOM_NUMERIC_HOSTS) assert.equal(path.local, "host");
  assert.equal(path.type, "lan-webrtc");
  const result = await page.evaluate(async () => (await rpc.request("/api/state")).json());
  assert.ok(Array.isArray(result.tasks));
  assert.equal(JSON.parse(await cli("devices")).length, 1);
  const device = JSON.parse(await cli("devices"))[0].device_id;
  const auth = await page.evaluate(async () => {
    const { connectPeer } = await import("/pair.mjs");
    const { createDataChannelTransport } = await import("/p2p.js");
    window.redial = async () => {
      const peer = await connectPeer({ ...state, signal: new AbortController().signal });
      window.rpc = createDataChannelTransport(peer.dc);
      return peer.auth.role;
    };
    rpc.close();
    return redial();
  });
  assert.equal(auth, "owner");
  for (const path of [
    "/api/dev/status",
    "/api/worker/wait",
    "/api/router/tool",
    "/api/auth/status",
    "/api/p2p/signal",
  ]) {
    const status = await page.evaluate(
      async (path) =>
        rpc.request(path).then(
          (r) => r.status,
          (e) => {
            if (e.message === "bad path") return "blocked";
            throw e;
          },
        ),
      path,
    );
    assert.ok([403, 404, 405, "blocked"].includes(status));
  }
  if (!process.env.LOOM_SOAK) {
    const begin = frames.length;
    const total = Number(process.env.LOOM_BYTES || 1048576);
    const info = await page.evaluate(async (total) => {
      const check = (b, s) => {
        if (!b) throw Error(s);
      };
      const req = (path, init) => rpc.request(path, init);
      const json = async (path, body) => {
        const r = await req(path, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        });
        check(r.ok, "POST " + path + " " + r.status);
        return r.json();
      };
      const size = 524288,
        create = { filename: "random.bin", total_bytes: total, chunk_size: size, client_upload_id: "test1" };
      const tooLarge = await req("/api/uploads/sessions", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...create, total_bytes: 75497473 }),
      });
      check(tooLarge.status === 400, "size check");
      const u = await json("/api/uploads/sessions", create);
      const url = "/api/uploads/sessions/" + u.uploadId;
      const bytes = new Uint8Array(total);
      for (let i = 0; i < total; i += 65536) crypto.getRandomValues(bytes.subarray(i, i + 65536));
      const put = (index, body) =>
        req(url + "/chunks/" + index, {
          method: "PUT",
          body,
          headers: { "content-type": "application/octet-stream" },
        });
      for (let i = 0; i < Math.ceil(total / size); i++) {
        const chunk = bytes.slice(i * size, (i + 1) * size);
        const ack = await put(i, chunk);
        check(ack.ok, "upload " + i + " " + ack.status);
        await ack.json();
        if (i === 0) {
          chunk[0] ^= 1;
          const dup = await put(0, chunk);
          check(dup.status === 409, "digest conflict " + dup.status);
          await dup.text();
          rpc.close();
          await redial();
          const status = await (await req(url)).json();
          check(status.receivedChunks.length === 1 && status.receivedChunks[0] === 0, "resume");
          const sub = await req("/api/events");
          window.eventReader = sub.body.getReader();
          check(!(await eventReader.read()).done, "concurrent SSE");
        }
      }
      const { attachment } = await json(url + "/complete", {});
      const blob = await req(attachment.url);
      const dig = async (b) => Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", b))).join(":");
      const actual = await blob.arrayBuffer();
      check((await dig(bytes)) === (await dig(actual)), "SHA-256 mismatch");
      const part = await req(attachment.url, {
        headers: { range: "bytes=64-255", "if-range": blob.headers.get("etag") },
      });
      check(
        part.status === 206 && (await dig(await part.arrayBuffer())) === (await dig(bytes.slice(64, 256))),
        "range",
      );
      const invalid = await req(attachment.url, { headers: { range: "bytes=" + total + "-" } });
      check(invalid.status === 416, "invalid range");
      await eventReader.cancel();
      return actual.byteLength;
    }, total);
    assert.equal(info, total);
    assert.deepEqual(
      frames.slice(begin).map(([t]) => t),
      ["join", "offer"],
    ); // only explicit redial
    assert.ok(frames.every(([t, len]) => ["join", "offer", "pair.init"].includes(t) && len <= 32768));
    console.log("bytes resumed, concurrent SSE, duplicate conflict, range and SHA-256 verified", info);
  }
  // A second independent node uses the explicit HTTPS path without WSS.
  if (!process.env.LOOM_SOAK) {
    const directHome = dir + "/tls";
    await mkdir(directHome);
    async function freePort() {
      const picker = createServer().listen(0, "127.0.0.1");
      await once(picker, "listening");
      const port = picker.address().port;
      await new Promise((resolve) => picker.close(resolve));
      return port;
    }
    const endpoint = "https://localhost:" + (await freePort());
    const origin = new URL(page.url()).origin;
    await writeFile(
      directHome + "/loom.toml",
      [
        'provider = "mock"',
        "[remote]",
        "enabled = true",
        'direct_urls = ["' + endpoint + '"]',
        'allowed_web_origins = ["' + origin + '"]',
        'tls_cert = "' + cert + '"',
        'tls_key = "' + key + '"',
      ].join("\n"),
    );
    const b = spawn(bin, ["--data", directHome, "serve", "--port", String(await freePort()), "--no-daemon"], {
      env,
    });
    t.after(() => b.kill());
    for (let i = 0; i < 80; i++) {
      try {
        await stat(directHome + "/runtime/pair.sock");
        break;
      } catch {
        await pause(100);
      }
    }
    const ctl = async (...a) => (await exec(bin, ["--data", directHome, ...a], { env })).stdout;
    const ticket = (await ctl("pair")).trim().split("\n").at(-1);
    const out = await page.evaluate(async (ticket) => {
      const { connectPeer, invitation, deviceKeys } = await import("/pair.mjs");
      const keys = await deviceKeys();
      const signal = new AbortController().signal;
      const pair = await connectPeer({
        keys,
        signal,
        invite: await invitation(ticket),
        persist: async () => {},
      });
      const { profile } = pair;
      if (profile.node_id === state.profile.node_id) throw Error("duplicate node");
      const conn = await connectPeer({ keys, signal, profile });
      const original = window.fetch;
      let saved;
      window.fetch = (u, init) => {
        saved = [u, init];
        return original(u, init);
      };
      const res = await conn.send("/api/state?space=main", {}, signal);
      window.fetch = original;
      const replay = await original(...saved);
      const bare = await original(new URL("/api/state", profile.signal_url));
      const d = await conn.send("/api/devices", {}, signal);
      const draft = await conn.send(
        "/api/drafts",
        {
          method: "PUT",
          body: JSON.stringify({ target_key: "router:main", text: "direct" }),
          headers: { "content-type": "application/json" },
        },
        signal,
      );
      window.tlsConn = conn;
      return [pair.path.type, res.status, replay.status, bare.status, d.status, draft.status];
    }, ticket);
    assert.deepEqual(out, ["paired-https", 200, 401, 401, 404, 200]);
    await ctl("devices", "revoke", JSON.parse(await ctl("devices"))[0].device_id);
    assert.equal(
      await page.evaluate(
        async () => (await tlsConn.send("/api/version", {}, new AbortController().signal)).status,
      ),
      401,
    );
    console.log("isolated direct TLS node, request signatures, replay, role and revocation passed");
  }
  const invitation2 = await cli("pair");
  // Decode the real terminal QR independently from the printed manual code.
  const rows = invitation2.split("\n").filter((line) => /^[█▀▄ ]{89}$/.test(line));
  assert.equal(rows.length, 45);
  const side = 356,
    rgba = new Uint8ClampedArray(side * side * 4).fill(255);
  for (let y = 0; y < side; y++)
    for (let x = 0; x < side; x++) {
      const ch = rows[y >> 3][x >> 2];
      if (((y >> 2) % 2 ? " ▀" : " ▄").includes(ch)) rgba.fill(0, (y * side + x) * 4, (y * side + x) * 4 + 3);
    }
  const code2 = jsQR(rgba, side, side)?.data;
  assert.ok(code2?.startsWith("loom://pair/v1#"));
  const other = await browser.newPage();
  other.setDefaultTimeout(15000);
  other.on("dialog", (d) => d.accept());
  other.on("pageerror", (e) => console.error(e.message));
  await other.goto(page.url());
  if (process.env.LOOM_NUMERIC_HOSTS) {
    // Feed only the pixels of the CLI QR to the native BarcodeDetector.
    await other.evaluate(
      ({ image, side }) => {
        const canvas = document.createElement("canvas");
        canvas.width = canvas.height = side;
        const ctx = canvas.getContext("2d");
        const pixels = new Uint8ClampedArray(Uint8Array.from(atob(image), (c) => c.charCodeAt(0)));
        const frame = new ImageData(pixels, side, side);
        navigator.mediaDevices.getUserMedia = async () => {
          const stream = canvas.captureStream(10);
          const timer = setInterval(() => {
            if (!stream.active) clearInterval(timer);
            else ctx.putImageData(frame, 0, 0);
          }, 100);
          return stream;
        };
      },
      { image: Buffer.from(rgba).toString("base64"), side },
    );
    await other.locator("[data-scan]").click();
    await other.waitForFunction(() =>
      document.querySelector("[name=invitation]").value.startsWith("loom://pair/v1#"),
    );
    assert.ok((await other.locator("[name=invitation]").inputValue()) === code2);
    console.log("camera path decoded terminal QR");
  } else await other.locator("[name=invitation]").fill(code2);
  await other.locator("[name=pairAlias]").fill("paired");
  await other.locator("[data-pair]").click();
  const mounted = () =>
    other.waitForFunction(
      () =>
        window.__loomUi &&
        !document.querySelector("#nodes").open &&
        JSON.parse(window.__loomUi.saveState())["loom.nodeMode"] === "paired",
    );
  try {
    await mounted();
    await other.reload();
    await mounted();
  } catch (e) {
    console.error(await other.locator("[role=alert]").first().textContent());
    throw e;
  }
  assert.equal(JSON.parse(await cli("devices")).length, 2);
  console.log("Wasm pairing and non-exportable key reload passed");
  await page.evaluate(async () => {
    const sse = await rpc.request("/api/events");
    window.events = sse.body.getReader();
    const { value } = await events.read();
    if (!new TextDecoder().decode(value).includes("event:")) throw Error("missing event");
  });
  if (process.env.LOOM_SOAK) {
    stopped = true;
    await mf.dispose();
    await new Promise((resolve) => shell.close(resolve));
    console.log("signaling and shell stopped", Date.now());
    for (let i = 0; i < 16; i++) {
      for (let j = 0; j < 6; j++) {
        await pause(10000);
        const status = await page.evaluate(async () => ({
          ...rpc.getStatus(),
          error: rpc.state.lastError,
          ready: rpc.isReady(),
        }));
        if (i === 0 || !status.ready) console.log("DC", status);
        assert.ok(status.ready);
      }
      assert.ok(await page.evaluate(async () => rpc.isReady() && (await rpc.request("/api/version")).ok));
      console.log("minute", i + 1);
    }
    assert.ok(
      await page.evaluate(async () => {
        const write = await rpc.request("/api/drafts", {
          method: "PUT",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({
            target_key: "router:main",
            text: "offline test",
            attachments: [],
            quotes: [],
          }),
        });
        return write.ok && !(await events.read()).done;
      }),
    );
    assert.deepEqual(leaks, []);
    return;
  }
  if (!process.env.LOOM_SOAK) {
    // Test the actual browser DTLS verifier as well as the envelope checks.
    const result = await page.evaluate(async () => {
      const proto = RTCPeerConnection.prototype,
        original = proto.setRemoteDescription;
      let called = false;
      proto.setRemoteDescription = function (answer) {
        called = true;
        const sdp = answer.sdp.replace(
          /(a=fingerprint:sha-256 )([0-9A-Fa-f]{2})/,
          (_, label, byte) => label + (byte === "00" ? "01" : "00"),
        );
        return original.call(this, { ...answer, sdp });
      };
      try {
        await redial();
        return false;
      } catch {
        return called;
      } finally {
        proto.setRemoteDescription = original;
      }
    });
    assert.equal(result, true);
    console.log("browser refused altered DTLS fingerprint");
  }
  const refused = await page.evaluate(async () => {
    const { connectPeer } = await import("/pair.mjs");
    const { deviceKeys } = await import("/pair.mjs");
    const wrong = await deviceKeys();
    const proto = RTCPeerConnection.prototype,
      original = proto.setRemoteDescription;
    let applied = false;
    proto.setRemoteDescription = function (d) {
      applied = true;
      return original.call(this, d);
    };
    try {
      await connectPeer({
        ...state,
        profile: { ...state.profile, identity: { ...state.profile.identity, ed: wrong.ed } },
        signal: new AbortController().signal,
      });
      return false;
    } catch (e) {
      return !applied && e.code === "IDENTITY";
    } finally {
      proto.setRemoteDescription = original;
    }
  });
  assert.ok(refused, "identity mismatch must stop before installing a description");
  await cli("devices", "revoke", device);
  await page.waitForFunction(() => !rpc.isReady());
  await assert.rejects(
    page.evaluate(() => redial()),
    /撤销/,
  );
  assert.equal(JSON.parse(await cli("devices")).filter((d) => !d.revoked_at).length, 1);
  await other.reload();
  await mounted();
  console.log("live stream revoked and reconnect rejected, second device remains active");
  assert.deepEqual(leaks, []);
});
