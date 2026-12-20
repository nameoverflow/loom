import { test } from "node:test";
import assert from "node:assert/strict";
import {
  canonical,
  deviceKeys,
  encode,
  fallbackHttpsPeer,
  fallbackUrlValid,
  invitation,
  keyId,
  normalizeFallbackUrl,
  normalizeRelayUrls,
  pairProofFresh,
  routeThreeTierWeb,
  sign,
  verify,
} from "../ui/web/pair.mjs";

const utf = (s) => new TextEncoder().encode(s);
const sha256B64Url = async (s) =>
  encode(new Uint8Array(await crypto.subtle.digest("SHA-256", utf(s))));
const nowSec = () => Math.floor(Date.now() / 1000);

test("normalizeFallbackUrl and fallbackUrlValid validate HTTPS origins strictly", () => {
  assert.equal(normalizeFallbackUrl(" https://loom.hcyue.me/ "), "https://loom.hcyue.me");
  assert.equal(normalizeFallbackUrl("https://loom.hcyue.me"), "https://loom.hcyue.me");
  assert.equal(normalizeFallbackUrl(""), "");

  assert.equal(fallbackUrlValid("https://loom.hcyue.me"), true);
  assert.equal(fallbackUrlValid("https://loom.hcyue.me/"), true);
  assert.equal(fallbackUrlValid("https://loom.hcyue.me:8443"), true);

  for (const bad of [
    "",
    "http://loom.hcyue.me",
    "https://loom.hcyue.me/api",
    "https://loom.hcyue.me/?a=1",
    "https://user:pass@loom.hcyue.me",
    "wss://loom.hcyue.me/v1/ws",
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
    encode(utf(canonical({ ...baseQr, fb: "https://loom.hcyue.me/" })));
  const invFb = await invitation(uriFb);
  assert.equal(invFb.fallback_url, "https://loom.hcyue.me");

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
  const origin = "https://loom.hcyue.me";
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
