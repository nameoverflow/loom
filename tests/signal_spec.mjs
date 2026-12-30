import test from "node:test";
import assert from "node:assert/strict";
import { loadLoomWeb } from "../ui/web/js_bridge.mjs";
const {
  canonical,
  invitation,
  fingerprint,
  trimOfferSdp,
  openBox,
  sealBox,
  deviceKeys,
  sign,
  verify,
  mac,
  encode,
  keyId,
  installAnswer,
} = await loadLoomWeb();
const bytes = (h) => new Uint8Array(Buffer.from(h, "hex"));
const utf = (s) => new TextEncoder().encode(s);
test("JCS, CRLF, roles, versions and public-key binding", async () => {
  assert.equal(canonical({ z: "a\r\n", a: 1 }), '{"a":1,"z":"a\\r\\n"}');
  assert.throws(() => canonical({ z: 2 ** 53 }));
  const keys = await deviceKeys();
  assert.equal(keys.signing.extractable, false);
  assert.equal(keys.decrypt.extractable, false);
  const m = await sign(keys, "loom/signal/1/offer", { t: "offer", v: 1 });
  await verify(keys.ed, "loom/signal/1/offer", m);
  await assert.rejects(verify(keys.ed, "loom/signal/1/answer", m));
  await assert.rejects(verify(keys.ed, "loom/signal/1/offer", { ...m, v: 2 }));
  assert.match(await keyId("ld1_", keys.ed), /^ld1_[a-z2-7]{52}$/);
  const { enc, ct } = await sealBox(keys.x, "test", "bound", utf("a\r\n"));
  await assert.rejects(openBox(keys, "test", "tampered", enc, ct));
  assert.deepEqual(await openBox(keys, "test", "bound", enc, ct), utf("a\r\n"));
});
test("RFC 9180 Appendix A.1 Base", async () => {
  const raw = bytes("4612c550263fc8ad58375df3f557aac531d26850903e55a9f23f21d8534e8ac8");
  const x = encode(bytes("3948cfe0ad1ddb695d780e59077195da6c56506b027329794ab02bca80815c4d"));
  const decrypt = await crypto.subtle.importKey(
    "jwk",
    { kty: "OKP", crv: "X25519", x, d: encode(raw) },
    "X25519",
    false,
    ["deriveBits"],
  );
  const enc = encode(bytes("37fda3567bdbd628e88668c3c8d7e97d1d1253b6d4ea6d44c150f741f1bf4431"));
  const ct = encode(
    bytes("f938558b5d72f1a23810b4be2ab4f84331acc02fc97babc53a52ae8218a355a96d8770ac83d07bea87e13c512a"),
  );
  assert.deepEqual(
    await openBox({ x, decrypt }, "Ode on a Grecian Urn", "Count-0", enc, ct),
    utf("Beauty is truth, truth beauty"),
  );
});
test("refuse non-WSS, relay, duplicate or missing DTLS identities", async () => {
  await assert.rejects(invitation("L1-00000-00000-00000-00000-000000-00@http://example.com"));
  const fp = "sha-256 " + "11:".repeat(31) + "11";
  const s = "v=0\r\nm=application 9 UDP/DTLS/SCTP webrtc-datachannel\r\na=fingerprint:" + fp + "\r\n";
  assert.equal(fingerprint(s), fp);
  for (const bad of [
    s + s,
    s.replace("sha-256", "sha-1"),
    s + "a=candidate:1 1 udp 1 192.0.2.1 9 typ relay\r\n",
  ])
    assert.throws(() => fingerprint(bad));
});
test("Crockford code, checksum, invite ID and domain-separated MAC match Sidra", async () => {
  const code = "L1-000G4-0R40M-30E20-9185G-R38E1W-QS";
  const r = "wss://private.example:8443/prefix/v1/ws";
  const t = await invitation(code + "@" + r);
  assert.equal(t.rid, "Mfaew3ugrzXtexyPMXGx4w");
  assert.equal(
    await mac(t, "loom/pair/1/init", { v: 1, t: "pair.init" }),
    "td9wegMzlQzdjTYxnzA2kSeorAsTxgiC4ZUvjDqd9t4",
  );
  for (const bad of [
    "ws://a/v1/ws",
    "wss://user@example.com/v1/ws",
    "wss://a/v1/ws?q=x",
    "turn:abc.com",
    "https://host/api/tasks",
  ]) {
    await assert.rejects(invitation(code + "@" + bad));
  }
  await assert.rejects(invitation(code.replace("QS", "Q0") + "@" + r));
});
test("stage LAN, global IPv6 and STUN in that order from one authenticated answer", async () => {
  // installAnswer loaded from shared loadLoomWeb()
  const lines = [
    "v=0",
    "m=application 9 UDP/DTLS/SCTP webrtc-datachannel",
    "a=fingerprint:sha-256 " + "00:".repeat(31) + "00",
    "a=candidate:3 1 udp 1686052607 203.0.113.2 40000 typ srflx",
    "a=candidate:2 1 udp 2122194687 2001:db8::a 40000 typ host",
    "a=candidate:1 1 udp 2122260223 192.168.1.3 40000 typ host",
    "a=end-of-candidates",
    "",
  ];
  const remote = new EventTarget(),
    seen = [];
  remote.setRemoteDescription = async (answer) => {
    assert.equal(answer.sdp, lines.slice(0, 3).join("\r\n") + "\r\n");
  };
  remote.addIceCandidate = async (c) => {
    if (c) seen.push(c.candidate.split(" ")[4]);
  };
  await installAnswer(remote, lines.join("\r\n"), new AbortController().signal);
  assert.deepEqual(seen, ["192.168.1.3", "2001:db8::a", "203.0.113.2"]);
});
test("trimOfferSdp drops relay and caps excess desktop candidates prioritizing UDP", async () => {
  const fp = "sha-256 " + "22:".repeat(31) + "22";
  const header = ["v=0", "m=application 9 UDP/DTLS/SCTP webrtc-datachannel", "a=fingerprint:" + fp];
  const tcpCands = Array.from({ length: 12 }, (_, i) => `a=candidate:t${i} 1 tcp 1000 10.0.0.${i + 1} 9 typ host tcptype active`);
  const udpCands = Array.from({ length: 10 }, (_, i) => `a=candidate:u${i} 1 udp 2000 192.168.2.${i + 1} 50000 typ host`);
  const relay = "a=candidate:r0 1 udp 100 198.51.100.1 3478 typ relay";
  const bloated = [...header, ...tcpCands, relay, ...udpCands, "a=end-of-candidates", ""].join("\r\n");
  assert.throws(() => fingerprint(bloated));
  const trimmed = trimOfferSdp(bloated);
  assert.equal(fingerprint(trimmed), fp);
  const kept = trimmed.split("\r\n").filter((l) => l.startsWith("a=candidate:"));
  assert.equal(kept.length, 16);
  assert.ok(kept.every((l) => !l.includes("typ relay")));
  assert.equal(kept.filter((l) => l.includes(" udp ")).length, 10);
  await assert.rejects(
    invitation("L1-000G4-0R40M-30E20-9185G-R38E1W-QS@wss://a.example/v1/ws@extra"),
    /Invalid pairing code format|配对码格式错误/,
  );
});
