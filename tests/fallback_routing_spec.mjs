import { test } from "node:test";
import assert from "node:assert/strict";
import { loadLoomWeb } from "../ui/web/js_bridge.mjs";
const {
  canonical,
  deviceKeys,
  encode,
  fallbackHttpsPeer,
  fallbackUrlValid,
  invitation,
  keyId,
  mac,
  normalizeFallbackUrl,
  normalizeRelayUrls,
  openBox,
  pairProofFresh,
  pairWithRelayFallback,
  relayPeer,
  routeThreeTierWeb,
  sealBox,
  sign,
  verify,
} = await loadLoomWeb();

const utf = (s) => new TextEncoder().encode(s);
const sha256B64Url = async (s) =>
  encode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf(s))));
const nowSec = () => Math.floor(Date.now() / 1000);

test("normalizeFallbackUrl and fallbackUrlValid validate HTTPS origins strictly", () => {
  assert.equal(normalizeFallbackUrl(" https://loom.example.com/ "), "https://loom.example.com");
  assert.equal(normalizeFallbackUrl("https://loom.example.com"), "https://loom.example.com");
  assert.equal(normalizeFallbackUrl(""), "");

  assert.equal(fallbackUrlValid("https://loom.example.com"), true);
  assert.equal(fallbackUrlValid("https://loom.example.com/"), true);
  assert.equal(fallbackUrlValid("https://loom.example.com:8443"), true);

  for (const bad of [
    "",
    "http://loom.example.com",
    "https://loom.example.com/api",
    "https://loom.example.com/?a=1",
    "https://user:pass@loom.example.com",
    "wss://loom.example.com/v1/ws",
    "not-a-url",
  ]) {
    assert.equal(fallbackUrlValid(bad), false, `expected invalid: ${bad}`);
  }
});

test("invitation parses optional qr.fb and preserves backward compatibility when omitted", async () => {
  const nodeKeys = await deviceKeys();
  const nodeId = await keyId("ln1_", nodeKeys.ed);
  const k = crypto.getRandomValues(new Uint8Array(16));
  const rid = encode(
    new Uint8Array(
      await crypto.subtle.digest(
        "SHA-256",
        new Uint8Array([...utf("loom/1/invite"), ...k]),
      ),
    ).slice(0, 16),
  );
  const baseQr = {
    v: 1,
    r: "wss://signal.loomd.dev/v1/ws",
    n: nodeId,
    ed: nodeKeys.ed,
    x: nodeKeys.x,
    rid,
    k: encode(k),
    exp: nowSec() + 120,
  };
  const uriPlain = "loom://pair/v1#" + encode(utf(canonical(baseQr)));
  const invPlain = await invitation(uriPlain);
  assert.equal(invPlain.fallback_url, "");

  const uriFb =
    "loom://pair/v1#" +
    encode(utf(canonical({ ...baseQr, fb: "https://loom.example.com/" })));
  const invFb = await invitation(uriFb);
  assert.equal(invFb.fallback_url, "https://loom.example.com");

  const uriBadFb =
    "loom://pair/v1#" +
    encode(utf(canonical({ ...baseQr, fb: "http://insecure.invalid" })));
  await assert.rejects(() => invitation(uriBadFb));
});

test("routeThreeTierWeb routes LAN -> tight P2P -> Fallback and preserves no-fallback behavior", async () => {
  const ac = new AbortController();

  // 1. Without fallback_url: unchanged behavior (tight === false, fallback never called)
  let sawTight = null;
  let fbCalls = 0;
  await assert.rejects(
    () =>
      routeThreeTierWeb({
        canLan: true,
        hasFallback: false,
        signal: ac.signal,
        tryLan: async () => {
          throw Object.assign(Error("lan miss"), { code: "OFFLINE" });
        },
        tryP2p: async (tight) => {
          sawTight = tight;
          throw Object.assign(Error("p2p failed"), { code: "OFFLINE" });
        },
        tryFallback: async () => {
          fbCalls++;
          return { path: { type: "fallback-https" } };
        },
      }),
    /p2p failed/,
  );
  assert.equal(sawTight, false);
  assert.equal(fbCalls, 0);

  // 2. With fallback_url: LAN fails -> tight P2P fails -> switches to fallback-https
  let lanCalls = 0;
  const peer = await routeThreeTierWeb({
    canLan: true,
    hasFallback: true,
    signal: ac.signal,
    tryLan: async () => {
      lanCalls++;
      throw Object.assign(Error("lan miss"), { code: "OFFLINE" });
    },
    tryP2p: async (tight) => {
      sawTight = tight;
      throw Object.assign(Error("sym nat"), { code: "OFFLINE" });
    },
    tryFallback: async () => {
      fbCalls++;
      return { path: { type: "fallback-https", rtt: 42 } };
    },
  });
  assert.equal(lanCalls, 1);
  assert.equal(sawTight, true);
  assert.equal(fbCalls, 1);
  assert.equal(peer.path.type, "fallback-https");

  // 3. REVOKED / IDENTITY must never fall back
  fbCalls = 0;
  await assert.rejects(
    () =>
      routeThreeTierWeb({
        canLan: false,
        hasFallback: true,
        signal: ac.signal,
        tryLan: async () => {
          throw Error("unexpected");
        },
        tryP2p: async () => {
          throw Object.assign(Error("revoked"), { code: "REVOKED" });
        },
        tryFallback: async () => {
          fbCalls++;
          return {};
        },
      }),
    (err) => err.code === "REVOKED",
  );
  assert.equal(fbCalls, 0);
});

test("fallbackHttpsPeer completes Ed25519 handshake, RFC 9421 signing, 401 lease recovery & CF Access anti-loop", async () => {
  const nodeKeys = await deviceKeys();
  const devKeys = await deviceKeys();
  const nodeId = await keyId("ln1_", nodeKeys.ed);
  const devId = await keyId("ld1_", devKeys.ed);
  const origin = "https://loom.example.com";
  const profile = {
    schema: 2,
    mode: "paired",
    node_id: nodeId,
    device_id: devId,
    identity: { ed: nodeKeys.ed, x: nodeKeys.x, key_epoch: 1 },
    grant_epoch: 1,
    alias: "Studio",
    signal_url: "wss://signal.loomd.dev/v1/ws",
    stun_urls: [],
    policy: "direct_only",
    fallback_url: origin,
  };

  let mode = "ok"; // "ok" | "expire_once" | "cf_html" | "revoked"
  let handshakes = 0;
  let activeSid = "";
  let pendingChallenge = "";
  const seenCredentials = [];

  const mockFetch = async (urlObj, init) => {
    const url = typeof urlObj === "string" ? new URL(urlObj) : urlObj;
    seenCredentials.push(init.credentials);
    if (mode === "cf_html") {
      return new Response("<html>Cloudflare Access Login</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      });
    }
    if (url.pathname === "/api/session/challenge") {
      if (mode === "revoked") {
        return new Response('{"error":"REVOKED"}', {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      const m = JSON.parse(init.body);
      await verify(devKeys.ed, "loom/https/1/hello", m);
      assert.equal(m.origin, origin);
      pendingChallenge = encode(crypto.getRandomValues(new Uint8Array(16)));
      const welcome = await sign(nodeKeys, "loom/https/1/welcome", {
        id: 0,
        path: "https",
        node: nodeId,
        device: devId,
        sid: m.sid,
        t: "welcome",
        prev: await sha256B64Url(canonical(m)),
        api: 1,
        rpc: 1,
        max_frame: 16384,
        caps: ["device_auth"],
        challenge: pendingChallenge,
        boot_id: encode(new Uint8Array(16).fill(7)),
        origin,
        exp: nowSec() + 60,
      });
      return new Response(canonical(welcome), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/api/session/open") {
      const m = JSON.parse(init.body);
      await verify(devKeys.ed, "loom/https/1/finish", m);
      assert.equal(m.challenge, pendingChallenge);
      activeSid = m.sid;
      handshakes++;
      const grant = await sign(nodeKeys, "loom/https/1/grant", {
        id: 0,
        path: "https",
        node: nodeId,
        device: devId,
        sid: m.sid,
        t: "grant",
        prev: await sha256B64Url(canonical(m)),
        grant_epoch: 1,
        lease: 900,
      });
      return new Response(canonical(grant), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/api/version") {
      const hdrs = new Headers(init.headers);
      assert.equal(hdrs.get("loom-session"), activeSid);
      assert.ok(hdrs.get("signature")?.startsWith("loom=:"));
      assert.ok(hdrs.get("signature-input")?.startsWith("loom=("));
      if (mode === "expire_once") {
        mode = "ok";
        return new Response('{"error":"expired_session"}', {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response('{"version":42}', {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  };

  const ac = new AbortController();
  const peer = await fallbackHttpsPeer(profile, devKeys, origin, ac.signal, mockFetch);
  assert.equal(peer.path.type, "fallback-https");
  assert.equal(handshakes, 1);

  // Signed GET succeeds and uses credentials: "include" for Cloudflare Access cookies
  const r1 = await peer.send("/api/version", { method: "GET" }, ac.signal);
  assert.equal(r1.status, 200);
  assert.deepEqual(await r1.json(), { version: 42 });
  assert.ok(seenCredentials.every((c) => c === "include"));

  // Expired session 401 transparently re-handshakes once and succeeds
  mode = "expire_once";
  const r2 = await peer.send("/api/version", { method: "GET" }, ac.signal);
  assert.equal(r2.status, 200);
  assert.equal(handshakes, 2);

  // Cloudflare Access HTML wall fails cleanly with CF_AUTH (no loop)
  mode = "cf_html";
  await assert.rejects(
    () => peer.send("/api/version", { method: "GET" }, ac.signal),
    (err) => err.code === "CF_AUTH",
  );
  peer.close();

  // Revoked device fails immediately with REVOKED
  mode = "revoked";
  await assert.rejects(
    () => fallbackHttpsPeer(profile, devKeys, origin, ac.signal, mockFetch),
    (err) => err.code === "REVOKED",
  );
});

test("routeThreeTierWeb escalates LAN -> tight P2P -> Encrypted Relay -> optional Fallback HTTPS", async () => {
  const ac = new AbortController();
  const order = [];
  const relayPeerRes = await routeThreeTierWeb({
    canLan: true,
    hasRelay: true,
    hasFallback: true,
    signal: ac.signal,
    tryLan: async () => {
      order.push("lan");
      throw Object.assign(Error("lan miss"), { code: "OFFLINE" });
    },
    tryP2p: async (tight) => {
      order.push("p2p:" + tight);
      throw Object.assign(Error("p2p timeout"), { code: "OFFLINE" });
    },
    tryRelay: async () => {
      order.push("relay");
      return { path: { type: "relay", publicRelay: true } };
    },
    tryFallback: async () => {
      order.push("fallback");
      return { path: { type: "fallback-https" } };
    },
  });
  assert.equal(relayPeerRes.path.type, "relay");
  assert.deepEqual(order, ["lan", "p2p:true", "relay"]);

  // When public relay returns RELAY_NOT_WHITELISTED, falls back to optional fallback-https
  const order2 = [];
  const fbRes = await routeThreeTierWeb({
    canLan: false,
    hasRelay: true,
    hasFallback: true,
    signal: ac.signal,
    tryLan: async () => { order2.push("lan"); },
    tryP2p: async () => {
      order2.push("p2p");
      throw Object.assign(Error("p2p timeout"), { code: "OFFLINE" });
    },
    tryRelay: async () => {
      order2.push("relay");
      throw Object.assign(Error("not whitelisted"), { code: "RELAY_NOT_WHITELISTED" });
    },
    tryFallback: async () => {
      order2.push("fallback");
      return { path: { type: "fallback-https" } };
    },
  });
  assert.equal(fbRes.path.type, "fallback-https");
  assert.deepEqual(order2, ["p2p", "relay", "fallback"]);
});

test("routeThreeTierWeb Happy Eyeballs parallel racing launches Relay without waiting for stalling LAN/P2P", async () => {
  const ac = new AbortController();
  let lanAborted = false;
  let p2pAborted = false;
  const startedAt = Date.now();
  const winner = await routeThreeTierWeb({
    canLan: true,
    hasRelay: true,
    hasFallback: true,
    lanHeadStartMs: 40,
    p2pRelayStaggerMs: 40,
    relayFallbackStaggerMs: 500,
    signal: ac.signal,
    tryLan: async (sig) => {
      await new Promise((_, reject) => {
        const t = setTimeout(() => reject(Object.assign(Error("lan stall"), { code: "OFFLINE" })), 3000);
        sig.addEventListener("abort", () => {
          lanAborted = true;
          clearTimeout(t);
          reject(Object.assign(Error("aborted"), { code: "OFFLINE" }));
        });
      });
    },
    tryP2p: async (_tight, sig) => {
      await new Promise((_, reject) => {
        const t = setTimeout(() => reject(Object.assign(Error("p2p stall"), { code: "OFFLINE" })), 3000);
        sig.addEventListener("abort", () => {
          p2pAborted = true;
          clearTimeout(t);
          reject(Object.assign(Error("aborted"), { code: "OFFLINE" }));
        });
      });
    },
    tryRelay: async () => {
      await new Promise((r) => setTimeout(r, 25));
      return { path: { type: "relay", rtt: 18 }, close() {} };
    },
    tryFallback: async () => ({ path: { type: "fallback-https", rtt: 80 }, close() {} }),
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(winner.path.type, "relay");
  assert.ok(elapsed < 600, `expected parallel Happy Eyeballs < 600ms, got ${elapsed}ms`);
  assert.equal(lanAborted, true);
  assert.equal(p2pAborted, true);

  // Verify normalizeRelayUrls & pairProofFresh
  assert.deepEqual(
    normalizeRelayUrls([
      "wss://relay-us.loomd.dev/v1/relay/",
      "http://bad.invalid/v1/relay",
      "wss://relay-sg.loomd.dev/v1/relay",
      "wss://relay-us.loomd.dev/v1/relay",
    ]),
    ["wss://relay-us.loomd.dev/v1/relay", "wss://relay-sg.loomd.dev/v1/relay"],
  );
  const validProof = JSON.stringify({
    v: 1,
    node_id: "ln1_node",
    device_id: "ld1_dev",
    exp: nowSec() + 3600,
  });
  assert.equal(pairProofFresh(validProof, "ln1_node", "ld1_dev"), true);
  assert.equal(pairProofFresh(validProof, "ln1_other", "ld1_dev"), false);
  const expiredProof = JSON.stringify({
    v: 1,
    node_id: "ln1_node",
    device_id: "ld1_dev",
    exp: nowSec() - 10,
  });
  assert.equal(pairProofFresh(expiredProof, "ln1_node", "ld1_dev"), false);
});

test("pairWithRelayFallback falls back on direct failure and gives accurate errors", async () => {
  const ac = new AbortController();
  const stages = [];

  // 1. Direct succeeds -> relay never called
  let relayCalls = 0;
  const directRes = await pairWithRelayFallback({
    hasRelay: true,
    signal: ac.signal,
    stage: (s) => stages.push(s),
    tryDirect: async () => ({ path: { type: "lan-webrtc" } }),
    tryRelay: async () => {
      relayCalls++;
      return { path: { type: "relay" } };
    },
  });
  assert.equal(directRes.path.type, "lan-webrtc");
  assert.equal(relayCalls, 0);

  // 2. Direct fails after pair.init -> automatically switches to encrypted relay and succeeds
  const relayRes = await pairWithRelayFallback({
    hasRelay: true,
    signal: ac.signal,
    stage: (s) => stages.push(s),
    tryDirect: async () => {
      throw Object.assign(Error("dc timeout"), { code: "OFFLINE", pairIntroduced: true });
    },
    tryRelay: async () => {
      relayCalls++;
      return { path: { type: "relay", publicRelay: true } };
    },
  });
  assert.equal(relayRes.path.type, "relay");
  assert.equal(relayCalls, 1);
  assert.ok(stages.some((s) => /relay|中继/i.test(s)));

  // 3. Direct fails BEFORE pair.init (e.g. invalid code / signaling offline) -> never retries relay
  relayCalls = 0;
  await assert.rejects(
    () =>
      pairWithRelayFallback({
        hasRelay: true,
        signal: ac.signal,
        tryDirect: async () => {
          throw Object.assign(Error("bad invite"), { code: "OFFLINE", pairIntroduced: false });
        },
        tryRelay: async () => {
          relayCalls++;
          return {};
        },
      }),
    /bad invite/,
  );
  assert.equal(relayCalls, 0);

  // 4. Direct fails after persist or REVOKED/IDENTITY -> never retries relay
  for (const err of [
    Object.assign(Error("revoked"), { code: "REVOKED", pairIntroduced: true }),
    Object.assign(Error("identity"), { code: "IDENTITY", pairIntroduced: true }),
    Object.assign(Error("after save"), { code: "OFFLINE", pairIntroduced: true, persisted: true }),
  ]) {
    await assert.rejects(
      () =>
        pairWithRelayFallback({
          hasRelay: true,
          signal: ac.signal,
          tryDirect: async () => {
            throw err;
          },
          tryRelay: async () => {
            relayCalls++;
            return {};
          },
        }),
      (got) => got === err,
    );
  }
  assert.equal(relayCalls, 0);

  // 5. Direct fails and relay not configured -> clear message (plus fallback note if user filled fallback_url)
  await assert.rejects(
    () =>
      pairWithRelayFallback({
        hasRelay: false,
        hasFallbackUrl: true,
        signal: ac.signal,
        tryDirect: async () => {
          throw Object.assign(Error("udp blocked"), { code: "OFFLINE", pairIntroduced: true });
        },
        tryRelay: async () => {
          throw Error("should not run");
        },
      }),
    (err) =>
      err.code === "OFFLINE" &&
      /relay is not configured|未配置加密中继/.test(err.message) &&
      /Fallback HTTPS|备用 HTTPS/.test(err.message),
  );

  // 6. Both direct and relay fail -> distinguishes RELAY_DISABLED / RELAY_NOT_WHITELISTED / generic failure
  await assert.rejects(
    () =>
      pairWithRelayFallback({
        hasRelay: true,
        signal: ac.signal,
        tryDirect: async () => {
          throw Object.assign(Error("udp blocked"), { code: "OFFLINE", pairIntroduced: true });
        },
        tryRelay: async () => {
          throw Object.assign(Error("RELAY_DISABLED"), { code: "RELAY_DISABLED" });
        },
      }),
    (err) => err.code === "RELAY_DISABLED" && /disabled|未开启加密中继/.test(err.message),
  );
  await assert.rejects(
    () =>
      pairWithRelayFallback({
        hasRelay: true,
        signal: ac.signal,
        tryDirect: async () => {
          throw Object.assign(Error("udp blocked"), { code: "OFFLINE", pairIntroduced: true });
        },
        tryRelay: async () => {
          throw Object.assign(Error("RELAY_NOT_WHITELISTED"), { code: "RELAY_NOT_WHITELISTED" });
        },
      }),
    (err) => err.code === "RELAY_NOT_WHITELISTED" && /allowlisted|白名单/.test(err.message),
  );
  await assert.rejects(
    () =>
      pairWithRelayFallback({
        hasRelay: true,
        hasFallbackUrl: true,
        signal: ac.signal,
        tryDirect: async () => {
          throw Object.assign(Error("udp blocked"), { code: "OFFLINE", pairIntroduced: true });
        },
        tryRelay: async () => {
          throw Object.assign(Error("relay timeout"), { code: "OFFLINE" });
        },
      }),
    (err) =>
      err.code === "OFFLINE" &&
      /Both direct and encrypted relay failed|直连与加密中继均失败/.test(err.message) &&
      /relay timeout/.test(err.message) &&
      /Fallback HTTPS|备用 HTTPS/.test(err.message),
  );
});

test("relayPeer supports first-time invite pairing with PAIR_FINISH and persists before consuming ticket", async () => {
  const nodeKeys = await deviceKeys();
  const devKeys = await deviceKeys();
  const nodeId = await keyId("ln1_", nodeKeys.ed);
  const devId = await keyId("ld1_", devKeys.ed);
  const k = crypto.getRandomValues(new Uint8Array(16));
  const rid = encode(
    new Uint8Array(
      await crypto.subtle.digest("SHA-256", new Uint8Array([...utf("loom/1/invite"), ...k])),
    ).slice(0, 16),
  );
  const exp = nowSec() + 180;
  const qr = {
    v: 1,
    r: "wss://signal.loomd.dev/v1/ws",
    n: nodeId,
    ed: nodeKeys.ed,
    x: nodeKeys.x,
    rid,
    k: encode(k),
    exp,
  };
  const inv = await invitation("loom://pair/v1#" + encode(utf(canonical(qr))));

  const events = [];
  const nodeRelayEph = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const nodeRelayPub = new Uint8Array(await crypto.subtle.exportKey("raw", nodeRelayEph.publicKey));
  const dec = new TextDecoder();

  const deriveNodeCipher = async (peerPubRaw, sid, c, s) => {
    const peerKey = await crypto.subtle.importKey("raw", peerPubRaw, { name: "X25519" }, false, []);
    const shared = new Uint8Array(
      await crypto.subtle.deriveBits({ name: "X25519", public: peerKey }, nodeRelayEph.privateKey, 256),
    );
    const hmac = async (key, data) => {
      const mk = await crypto.subtle.importKey("raw", key, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
      return new Uint8Array(await crypto.subtle.sign("HMAC", mk, data));
    };
    const join = (...parts) => {
      const out = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
      let off = 0;
      for (const p of parts) {
        out.set(p, off);
        off += p.byteLength;
      }
      return out;
    };
    const prk = await hmac(join(utf("loom/relay/1/e2ee"), new Uint8Array([0]), utf(sid)), shared);
    const ctx = join(utf(nodeId), new Uint8Array([0]), utf(devId), new Uint8Array([0]), utf(c), new Uint8Array([0]), utf(s));
    const c2nKey = await crypto.subtle.importKey(
      "raw",
      (await hmac(prk, join(utf("c2n-key"), new Uint8Array([0]), ctx, new Uint8Array([1])))).subarray(0, 16),
      { name: "AES-GCM" },
      false,
      ["decrypt"],
    );
    const c2nIv = (await hmac(prk, join(utf("c2n-iv"), new Uint8Array([0]), ctx, new Uint8Array([1])))).subarray(0, 12);
    const n2cKey = await crypto.subtle.importKey(
      "raw",
      (await hmac(prk, join(utf("n2c-key"), new Uint8Array([0]), ctx, new Uint8Array([1])))).subarray(0, 16),
      { name: "AES-GCM" },
      false,
      ["encrypt"],
    );
    const n2cIv = (await hmac(prk, join(utf("n2c-iv"), new Uint8Array([0]), ctx, new Uint8Array([1])))).subarray(0, 12);
    const seqBytes = (seq) => {
      const b = new Uint8Array(8);
      new DataView(b.buffer).setBigUint64(0, BigInt(seq), false);
      return b;
    };
    const xorIv = (base, sb) => base.map((v, i) => v ^ (i < 4 ? 0 : sb[i - 4]));
    let sendSeq = 0;
    return {
      async open(raw) {
        const sb = raw.subarray(2, 10);
        const aad = join(utf("loom/relay/1/frame"), new Uint8Array([0]), utf(sid), new Uint8Array([0]), sb);
        const pt = new Uint8Array(
          await crypto.subtle.decrypt({ name: "AES-GCM", iv: xorIv(c2nIv, sb), additionalData: aad }, c2nKey, raw.subarray(10)),
        );
        return pt;
      },
      async seal(pt) {
        const sb = seqBytes(sendSeq++);
        const aad = join(utf("loom/relay/1/frame"), new Uint8Array([0]), utf(sid), new Uint8Array([1]), sb);
        const ct = new Uint8Array(
          await crypto.subtle.encrypt({ name: "AES-GCM", iv: xorIv(n2cIv, sb), additionalData: aad }, n2cKey, pt),
        );
        return join(new Uint8Array([1, 1]), sb, ct);
      },
    };
  };

  let shared = { sid: "", c: "", s: "", prevDigest: "", cipher: null, challenge: "" };

  class MockSignalWs extends EventTarget {
    static OPEN = 1;
    constructor() {
      super();
      this.readyState = 1;
      queueMicrotask(() => {
        this.dispatchEvent(
          new MessageEvent("message", {
            data: canonical({ t: "challenge", v: 1, ws: "w".repeat(22), nonce: "n".repeat(22), ttl: 10 }),
          }),
        );
      });
    }
    send(raw) {
      const m = JSON.parse(raw);
      (async () => {
        await Promise.resolve();
        if (m.t === "join") {
          this.dispatchEvent(new MessageEvent("message", { data: canonical({ t: "joined", sid: m.sid }) }));
        } else if (m.t === "pair.init") {
          // Wire-compatible with deployed cf-signal: sends paths: ["dc"]
          assert.deepEqual(m.paths, ["dc"]);
          shared.sid = m.sid;
          shared.c = m.c;
          shared.s = encode(crypto.getRandomValues(new Uint8Array(16)));
          const unsigned = await sign(nodeKeys, "loom/pair/1/accept", {
            t: "pair.accept",
            v: 1,
            sid: m.sid,
            rid,
            prev: await sha256B64Url(raw),
            c: m.c,
            s: shared.s,
            node: nodeId,
            ed: nodeKeys.ed,
            x: nodeKeys.x,
            exp,
          });
          const accept = { ...unsigned, mac: await mac(inv, "loom/pair/1/accept", unsigned) };
          shared.prevDigest = await sha256B64Url(canonical(accept));
          events.push("pair.accept");
          this.dispatchEvent(new MessageEvent("message", { data: canonical(accept) }));
        } else if (m.t === "offer") {
          assert.equal(m.prev, shared.prevDigest);
          const aad = canonical(Object.fromEntries(Object.entries(m).filter(([k]) => !["sig", "enc", "ct"].includes(k))));
          const innerBytes = await openBox(nodeKeys, "loom/signal/1/offer", aad, m.enc, m.ct);
          const inner = JSON.parse(dec.decode(innerBytes));
          assert.equal(inner.path, "relay");
          assert.equal(inner.c, shared.c);
          const peerX = Uint8Array.from(atob(inner.relay_x.replace(/-/g, "+").replace(/_/g, "/")), (ch) => ch.charCodeAt(0));
          shared.cipher = await deriveNodeCipher(peerX, m.sid, shared.c, shared.s);
          const outer = { t: "answer", v: 1, sid: m.sid, from: nodeId, to: devId, exp: nowSec() + 60, prev: await sha256B64Url(raw) };
          const ansBody = {
            path: "relay",
            c: shared.c,
            s: shared.s,
            version: 1,
            end: true,
            relay_url: "wss://relay.loomd.dev/v1/relay",
            relay_x: encode(nodeRelayPub),
            ticket: "lrt1.test.sig",
            public_relay: true,
            max_transfer_bytes: 5242880,
          };
          const encBox = await sealBox(devKeys.x, "loom/signal/1/answer", canonical(outer), utf(canonical(ansBody)));
          const reply = await sign(nodeKeys, "loom/signal/1/answer", { ...outer, ...encBox });
          events.push("answer:relay");
          this.dispatchEvent(new MessageEvent("message", { data: canonical(reply) }));
        }
      })().catch((e) => {
        console.error("MockSignalWs error:", e);
        this.dispatchEvent(new Event("error"));
      });
    }
    close() {
      this.readyState = 3;
    }
  }

  const encodeFrame = (obj) => {
    const meta = utf(canonical(obj));
    const buf = new Uint8Array(4 + meta.length);
    new DataView(buf.buffer).setUint32(0, meta.length);
    buf.set(meta, 4);
    return buf;
  };
  const decodeFrame = (u8) => {
    const len = new DataView(u8.buffer, u8.byteOffset, u8.byteLength).getUint32(0);
    return JSON.parse(dec.decode(u8.subarray(4, 4 + len)));
  };

  class MockRelayWs extends EventTarget {
    constructor() {
      super();
      this.readyState = 1;
    }
    send(data) {
      if (typeof data === "string") {
        const msg = JSON.parse(data);
        assert.equal(msg.t, "auth");
        queueMicrotask(() => {
          this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify({ t: "ready" }) }));
        });
        return;
      }
      (async () => {
        const pt = await shared.cipher.open(data);
        const ctrl = decodeFrame(pt);
        events.push("ctrl:" + ctrl.t);
        if (ctrl.t === "hello") {
          shared.challenge = encode(crypto.getRandomValues(new Uint8Array(16)));
          const welcome = await sign(nodeKeys, "loom/relay/1/welcome", {
            id: 0,
            path: "relay",
            node: nodeId,
            device: devId,
            sid: shared.sid,
            t: "welcome",
            prev: await sha256B64Url(canonical(ctrl)),
            challenge: shared.challenge,
            rpc: 1,
            api: 1,
            boot_id: encode(new Uint8Array(16).fill(3)),
            max_frame: 16384,
            max_chunk: 524288,
            replay: 128,
            caps: ["device_auth", "events.resume", "chunks", "range"],
          });
          const enc = await shared.cipher.seal(encodeFrame(welcome));
          this.dispatchEvent(new MessageEvent("message", { data: enc.buffer }));
        } else if (ctrl.t === "PAIR_FINISH") {
          assert.equal(ctrl.challenge, shared.challenge);
          const grant = await sign(nodeKeys, "loom/relay/1/grant", {
            id: 0,
            path: "relay",
            node: nodeId,
            device: devId,
            sid: shared.sid,
            t: "grant",
            prev: await sha256B64Url(canonical(ctrl)),
            grant_epoch: 1,
            lease: 900,
          });
          const enc = await shared.cipher.seal(encodeFrame(grant));
          this.dispatchEvent(new MessageEvent("message", { data: enc.buffer }));
        }
      })().catch((e) => {
        console.error("MockSignalWs error:", e);
        this.dispatchEvent(new Event("error"));
      });
    }
    close() {
      this.readyState = 3;
    }
  }

  const origWs = globalThis.WebSocket;
  globalThis.WebSocket = MockSignalWs;
  globalThis.location ??= { host: "app.loomd.dev", origin: "https://app.loomd.dev" };
  let persistedProfile = null;
  try {
    const peer = await relayPeer({
      keys: devKeys,
      invite: inv,
      alias: "HomeMac",
      fallback_url: "https://loom.example.com/",
      signal: new AbortController().signal,
      wsFactory: () => new MockRelayWs(),
      persist: async (p) => {
        events.push("persist");
        persistedProfile = p;
      },
    });
    assert.equal(peer.path.type, "relay");
    assert.equal(peer.profile.node_id, nodeId);
    assert.equal(peer.profile.alias, "HomeMac");
    assert.equal(peer.profile.fallback_url, "https://loom.example.com");
    assert.deepEqual(persistedProfile, peer.profile);
    assert.deepEqual(events, ["pair.accept", "answer:relay", "ctrl:hello", "persist", "ctrl:PAIR_FINISH"]);
    peer.close();
  } finally {
    globalThis.WebSocket = origWs;
  }
});
