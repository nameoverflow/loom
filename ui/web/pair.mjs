// Signed transcripts use the same restricted JCS profile as loom_wire.node_protocol.
export function resolveWebLang() {
  try {
    if (typeof globalThis.__loomResolveLangChrome === "function") {
      return globalThis.__loomResolveLangChrome().eff === "zh" ? "zh" : "en";
    }
  } catch {}
  try {
    const docLang = globalThis.document?.documentElement?.dataset?.lang;
    if (docLang === "zh" || docLang === "en") return docLang;
  } catch {}
  try {
    const saved = globalThis.localStorage?.getItem?.("loom.langPref");
    if (saved === "zh" || saved === "en") return saved;
  } catch {}
  try {
    const sys = String(globalThis.navigator?.languages?.[0] || globalThis.navigator?.language || "en")
      .trim()
      .toLowerCase();
    if (sys === "zh" || sys.startsWith("zh-") || sys.startsWith("zh_")) return "zh";
  } catch {}
  return "en";
}
export function webTr(en, zh) {
  return resolveWebLang() === "zh" ? zh : en;
}
const utf = (s) => new TextEncoder().encode(s);
const string = (b) => new TextDecoder("utf-8", { fatal: true }).decode(b);
const join = (...parts) =>
  new Uint8Array(parts.flatMap((p) => Array.from(typeof p === "string" ? utf(p) : p)));
const now = () => Math.floor(Date.now() / 1000);
const fail = (why, code = "IDENTITY") => {
  throw Object.assign(Error(why), { code });
};
function check(ok, why) {
  if (!ok) fail(why ?? webTr("Node identity verification failed; check the original machine's key", "节点身份验证失败，请核对原机器的密钥"));
}
export const encode = (b) =>
  btoa(String.fromCharCode(...new Uint8Array(b)))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
function decode(s, n) {
  check(typeof s === "string" && s.length <= 32768 && /^[A-Za-z0-9_-]+$/.test(s));
  const b = Uint8Array.from(atob(s.replace(/-/g, "+").replace(/_/g, "/")), (c) => c.charCodeAt(0));
  check(encode(b) === s && (!n || b.length === n));
  return b;
}
export function canonical(v) {
  if (Array.isArray(v)) return "[" + v.map(canonical).join(",") + "]";
  if (v !== null && typeof v === "object")
    return (
      "{" +
      Object.keys(v)
        .sort()
        .map((k) => {
          check(/^[\x20-\x7e]{1,64}$/.test(k));
          return JSON.stringify(k) + ":" + canonical(v[k]);
        })
        .join(",") +
      "}"
    );
  check(v === null || typeof v === "boolean" || typeof v === "string" || Number.isSafeInteger(v));
  return JSON.stringify(v);
}
function parse(raw) {
  check(typeof raw === "string" && raw.length <= 32768);
  const m = JSON.parse(raw);
  check(canonical(m) === raw);
  return m;
}
const random = () => encode(crypto.getRandomValues(new Uint8Array(16)));
const hash = async (b) => new Uint8Array(await crypto.subtle.digest("SHA-256", b));
const digest = async (m) => encode(await hash(utf(canonical(m))));
const crock = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
function base32(b, abc = crock) {
  let result = "";
  for (let i = 0; i < b.length * 8; i += 5)
    result += abc[(((b[i >> 3] << 8) | (b[(i >> 3) + 1] || 0)) >> (11 - (i % 8))) & 31];
  return result;
}
export async function keyId(prefix, ed) {
  return prefix + base32(await hash(decode(ed, 32)), "abcdefghijklmnopqrstuvwxyz234567");
}
function address(r) {
  if (typeof r === "string" && r.startsWith("https://")) {
    const u = new URL(r);
    check(u.href === u.origin + "/v1/handshake" && u.href === r, webTr("Invalid HTTPS pairing endpoint", "无效的 HTTPS 配对入口"));
    return r;
  }
  check(
    typeof r === "string" &&
      /^wss:\/\/[a-z0-9.-]+(:\d+)?\/[a-zA-Z0-9_./-]+$/.test(r) &&
      new URL(r).href === r,
    webTr("Enter a complete WSS signaling URL", "请使用完整的 WSS 信令地址"),
  );
  return r;
}
export function normalizeFallbackUrl(raw) {
  const t = typeof raw === "string" ? raw.trim() : "";
  return t.length > 8 && t.endsWith("/") ? t.slice(0, -1) : t;
}
export function normalizeRelayUrl(raw) {
  const t = typeof raw === "string" ? raw.trim() : "";
  return t.length > 6 && t.endsWith("/") ? t.slice(0, -1) : t;
}
export function relayUrlValid(raw) {
  const u = normalizeRelayUrl(raw);
  if (!u || u.length > 240) return false;
  try {
    const parsed = new URL(u);
    if (parsed.username || parsed.password) return false;
    if (parsed.protocol === "wss:") return true;
    if (parsed.protocol === "ws:" && (parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]")) {
      return true;
    }
    return false;
  } catch {
    return false;
  }
}
export function normalizeRelayUrls(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    const u = normalizeRelayUrl(item);
    if (relayUrlValid(u) && !out.includes(u)) out.push(u);
    if (out.length >= 4) break;
  }
  return out;
}
export function pairProofFresh(proofRaw, nodeId, deviceId) {
  if (typeof proofRaw !== "string" || proofRaw.length < 32 || proofRaw.length > 2048) return false;
  try {
    const obj = JSON.parse(proofRaw);
    if (!obj || typeof obj !== "object") return false;
    if (obj.v !== 1 || obj.node_id !== nodeId || obj.device_id !== deviceId) return false;
    return Number.isSafeInteger(obj.exp) && obj.exp > now() + 30;
  } catch {
    return false;
  }
}
export function fallbackUrlValid(raw) {
  const u = normalizeFallbackUrl(raw);
  if (!u || !u.startsWith("https://") || u.length > 200) return false;
  try {
    const parsed = new URL(u);
    if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
    if (parsed.href !== parsed.origin + "/") return false;
    if (typeof location !== "undefined" && location?.origin && parsed.origin === location.origin) return false;
    return true;
  } catch {
    return false;
  }
}
export async function invitation(input) {
  const text = input.trim();
  let qr, k, r, fallback_url = "";
  if (text.startsWith("loom://pair/v1#")) {
    qr = parse(string(decode(text.slice("loom://pair/v1#".length))));
    check(qr.v === 1 && qr.exp > now() && qr.exp <= now() + 330, webTr("QR code is invalid or expired", "二维码已过期或格式错误"));
    k = decode(qr.k, 16);
    r = qr.r;
    check((await keyId("ln1_", qr.ed)) === qr.n);
    decode(qr.x, 32);
    if (qr.fb !== undefined) {
      fallback_url = normalizeFallbackUrl(qr.fb);
      check(!fallback_url || fallbackUrlValid(fallback_url), webTr("Invalid fallback HTTPS URL in QR code", "二维码中的备用 HTTPS 地址无效"));
    }
  } else {
    const [code, signal, ...rest] = text.split("@");
    check(!rest.length, webTr("Invalid pairing code format; paste the full code once", "配对码格式错误，请确认只粘贴了一次完整配对码"));
    r = signal || globalThis.document?.querySelector("meta[name=loom-signal]")?.content;
    const s = code.replace(/[-\s]/g, "").toUpperCase();
    check(s.length === 30 && s.startsWith("L1"), webTr("Paste the full pairing code", "请粘贴完整配对码"));
    k = new Uint8Array(16);
    for (let i = 0; i < 128; i++)
      k[i >> 3] |= ((crock.indexOf(s[2 + Math.floor(i / 5)]) >> (4 - (i % 5))) & 1) << (7 - (i % 8));
    check(s.slice(2) === base32(k) + base32(await hash(k)).slice(0, 2), webTr("Pairing code checksum mismatch", "配对码校验失败"));
  }
  const rid = encode((await hash(join("loom/1/invite", k))).slice(0, 16));
  check(!qr || qr.rid === rid);
  return { rid, r: address(r), k, qr, fallback_url };
}
const publicBytes = async (pair) => new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
export async function deviceKeys() {
  const ed = await crypto.subtle.generateKey("Ed25519", false, ["sign", "verify"]);
  const x = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  return {
    ed: encode(await publicBytes(ed)),
    x: encode(await publicBytes(x)),
    signing: ed.privateKey,
    decrypt: x.privateKey,
  };
}
const signed = (domain, m) => join(domain, [0], canonical(m));
export async function sign(keys, domain, m) {
  return { ...m, sig: encode(await crypto.subtle.sign("Ed25519", keys.signing, signed(domain, m))) };
}
export async function verify(ed, domain, { sig, ...m }) {
  const pk = await crypto.subtle.importKey("raw", decode(ed, 32), "Ed25519", false, ["verify"]);
  check(await crypto.subtle.verify("Ed25519", pk, decode(sig, 64), signed(domain, m)));
}
async function hmac(key, data) {
  const k = await crypto.subtle.importKey(
    "raw",
    key.length ? key : new Uint8Array(32),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, data));
}
export async function mac({ rid, k }, domain, m) {
  const prk = await hmac(decode(rid, 16), k);
  return encode(await hmac(await hmac(prk, join(domain, [1])), utf(canonical(m))));
}
// RFC 9180 Base, X25519/HKDF-SHA256/AES-128-GCM. One message per context.
async function box(sk, other, enc, x, info, aad, input, op) {
  const pk = await crypto.subtle.importKey("raw", decode(other, 32), "X25519", false, []);
  const dh = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: pk }, sk, 256));
  const kem = join("HPKE-v1KEM", [0, 32]),
    suite = join("HPKE-v1HPKE", [0, 32, 0, 1, 0, 1]);
  const extract = (...p) => hmac([], join(...p));
  const expand = async (prk, s, label, context, n) =>
    (await hmac(prk, join([0, n], s, label, context, [1]))).slice(0, n);
  const shared = await expand(
    await extract(kem, "eae_prk", dh),
    kem,
    "shared_secret",
    join(decode(enc, 32), decode(x, 32)),
    32,
  );
  const context = join([0], await extract(suite, "psk_id_hash"), await extract(suite, "info_hash", info));
  const secret = await hmac(shared, join(suite, "secret"));
  const key = await crypto.subtle.importKey(
    "raw",
    await expand(secret, suite, "key", context, 16),
    "AES-GCM",
    false,
    [op],
  );
  const iv = await expand(secret, suite, "base_nonce", context, 12);
  return new Uint8Array(
    await crypto.subtle[op]({ name: "AES-GCM", iv, additionalData: utf(aad) }, key, input),
  );
}
export async function sealBox(x, info, aad, input) {
  const pair = await crypto.subtle.generateKey("X25519", false, ["deriveBits"]);
  const enc = encode(await publicBytes(pair));
  return { enc, ct: encode(await box(pair.privateKey, x, enc, x, info, aad, input, "encrypt")) };
}
export function openBox(keys, info, aad, enc, ct) {
  return box(keys.decrypt, enc, enc, keys.x, info, aad, decode(ct), "decrypt");
}
export function fingerprint(sdp) {
  check(typeof sdp === "string" && utf(sdp).length <= 20480 && !/[\0]|(?:^|[^\r])\n|\r(?!\n)/.test(sdp));
  const lines = sdp.split("\r\n"),
    fps = lines.filter((l) => /^\s*a=fingerprint:/i.test(l));
  check(fps.length === 1 && /^a=fingerprint:sha-256 ([0-9A-Fa-f]{2}:){31}[0-9A-Fa-f]{2}$/.test(fps[0]));
  check(
    lines.filter((l) => l.startsWith("m=")).length === 1 && lines.some((l) => l.startsWith("m=application ")),
  );
  const candidates = lines.filter((l) => /^a=candidate:/i.test(l));
  check(candidates.every((l) => !/\btyp\s+relay\b/i.test(l)), webTr("Relay candidates are not allowed", "禁止中继候选地址"));
  check(candidates.length <= 16, webTr("Too many direct candidates", "直连候选地址数量超限"));
  return fps[0].slice(14);
}
export function trimOfferSdp(sdp) {
  if (typeof sdp !== "string") return sdp;
  const lines = sdp.split("\r\n");
  const cands = [];
  const kept = [];
  let insertAt = -1;
  for (const line of lines) {
    if (/^a=candidate:/i.test(line)) {
      if (insertAt < 0) insertAt = kept.length;
      cands.push(line);
    } else {
      kept.push(line);
    }
  }
  const direct = cands.filter((l) => !/\btyp\s+relay\b/i.test(l));
  if (direct.length === cands.length && direct.length <= 16) return sdp;
  const rank = (line) => {
    const parts = line.split(/ +/);
    const proto = (parts[2] || "").toLowerCase();
    const ip = parts[4] || "";
    const kind = (parts[7] || "").toLowerCase();
    const protoScore = proto === "udp" ? 0 : 10;
    const kindScore =
      kind === "host" && privateHost(ip) ? 0 : kind === "srflx" ? 1 : kind === "host" ? 2 : kind === "prflx" ? 3 : 4;
    return protoScore + kindScore;
  };
  const selected = direct
    .map((line, index) => ({ line, index, score: rank(line) }))
    .sort((a, b) => a.score - b.score || a.index - b.index)
    .slice(0, 16)
    .map((x) => x.line);
  const pos = insertAt >= 0 ? insertAt : Math.max(0, kept.length - 1);
  kept.splice(pos, 0, ...selected);
  return kept.join("\r\n");
}

function wait(target, event, signal) {
  return new Promise((resolve, reject) => {
    const clean = () => {
      target.removeEventListener(event, ok);
      target.removeEventListener("close", bad);
      target.removeEventListener("error", bad);
      signal.removeEventListener("abort", bad);
    };
    function ok(e) {
      clean();
      resolve(e);
    }
    function bad() {
      clean();
      reject(Object.assign(Error(webTr("Connection interrupted", "连接中断")), { code: "OFFLINE" }));
    }
    target.addEventListener(event, ok);
    target.addEventListener("close", bad);
    target.addEventListener("error", bad);
    signal.addEventListener("abort", bad);
    if (signal.aborted) bad();
  });
}
async function mailbox(r, room, sid, signal) {
  const endpoint = address(r);
  check(endpoint.startsWith("wss://") && new URL(endpoint).host !== location.host, webTr("Use an independent signaling URL", "请使用独立信令地址"));
  const ws = new WebSocket(endpoint + "?room=" + room);
  signal.addEventListener("abort", () => ws.close(), { once: true });
  const read = async () => parse((await wait(ws, "message", signal)).data);
  const exchange = async (message) => {
    const raw = canonical(message);
    check(utf(raw).length <= (message.t.startsWith("pair.") ? 2048 : 32768));
    ws.send(raw);
    const reply = await read();
    if (reply.t === "error") fail(webTr("Node is unreachable; check the node and invitation expiry", "节点暂不可达，请检查节点和邀请有效期"), "OFFLINE");
    check(reply.sid === sid);
    return reply;
  };
  try {
    const challenge = await read();
    check(challenge.t === "challenge" && challenge.v === 1);
    const joined = await exchange({ t: "join", room, sid, v: 1, ws: challenge.ws, nonce: challenge.nonce });
    check(joined.t === "joined");
    return { exchange, close: () => ws.close() };
  } catch (e) {
    ws.close();
    throw e;
  }
}
async function introduce(invite, keys, sid, c, signal, alias, stun_urls, manualFallback = "") {
  const { rid, r, qr } = invite;
  const normManualFb = normalizeFallbackUrl(manualFallback);
  check(!normManualFb || fallbackUrlValid(normManualFb), webTr("Fallback HTTPS URL must be an https:// origin without a path", "备用 HTTPS 地址需为不含路径的 https:// 域名"));
  const effFallback = normManualFb || normalizeFallbackUrl(invite.fallback_url || "");
  const direct = r.startsWith("https:");
  const ws = direct ? httpsMailbox(r, signal) : await mailbox(r, "i_" + rid, sid, signal);
  try {
    const domain = "loom/pair/1/init";
    const init = await sign(keys, domain, {
      t: "pair.init",
      v: 1,
      sid,
      c,
      ed: keys.ed,
      x: keys.x,
      rid,
      r,
      versions: [1],
      paths: [direct ? "https" : "dc"],
    });
    init.mac = await mac(invite, domain, init);
    const reply = await ws.exchange(init);
    const { mac: tag, ...m } = reply;
    const accept = "loom/pair/1/accept";
    check(
      m.t === "pair.accept" &&
        m.v === 1 &&
        m.rid === rid &&
        m.c === c &&
        m.prev === (await digest(init)) &&
        tag === (await mac(invite, accept, m)),
    );
    check(m.exp > now() && m.exp <= now() + 330, webTr("Pairing invitation expired or system clock is skewed; generate a new pairing code", "配对邀请已过期或本机时钟偏差过大，请重新生成配对码"));
    await verify(m.ed, accept, m);
    check(
      m.node === (await keyId("ln1_", m.ed)) &&
        (!qr || (m.node === qr.n && m.ed === qr.ed && m.x === qr.x && m.exp === qr.exp)),
    );
    decode(m.x, 32);
    decode(m.s, 16);
    const device_id = await keyId("ld1_", keys.ed);
    const profile = {
      schema: 2,
      mode: "paired",
      node_id: m.node,
      device_id,
      identity: { ed: m.ed, x: m.x, key_epoch: 1 },
      grant_epoch: 1,
      alias: alias.trim().slice(0, 48) || m.node.slice(-8),
      signal_url: r,
      stun_urls,
      policy: "direct_only",
      ...(effFallback ? { fallback_url: effFallback } : {}),
    };
    return { profile, ws, rid, prev: await digest(reply), s: m.s };
  } catch (e) {
    ws.close();
    throw e;
  }
}
async function gather(pc, signal) {
  await pc.setLocalDescription(await pc.createOffer());
  if (pc.iceGatheringState !== "complete") {
    await new Promise((resolve) => {
      const onstate = () => {
        if (pc.iceGatheringState === "complete") done();
      };
      const timer = setTimeout(() => done(), 1500);
      function done() {
        clearTimeout(timer);
        pc.removeEventListener("icegatheringstatechange", onstate);
        signal.removeEventListener("abort", done);
        resolve();
      }
      pc.addEventListener("icegatheringstatechange", onstate);
      signal.addEventListener("abort", done, { once: true });
      if (signal.aborted) done();
    });
  }
  signal.throwIfAborted();
  return pc.localDescription.sdp;
}
async function acceptAnswer(m, profile, keys, offer, c, pair) {
  const { identity, node_id, device_id } = profile;
  const domain = "loom/signal/1/answer";
  check(
    m.t === "answer" &&
      m.v === 1 &&
      m.from === node_id &&
      m.to === device_id &&
      m.sid === offer.sid &&
      m.prev === (await digest(offer)),
  );
  check(m.exp > now() && m.exp <= now() + 90, webTr("Signaling reply expired or system clock is skewed; check your system clock and retry", "信令回复已过期或本机时钟偏差过大，请检查系统时间后重试"));
  await verify(identity.ed, domain, m);
  const { enc, ct, sig, ...aad } = m;
  const data = parse(string(await openBox(keys, domain, canonical(aad), enc, ct)));
  check(data.c === c);
  if (data.error === "REVOKED") fail(webTr("This device was revoked; please pair again", "此设备已被撤销，请重新配对"), "REVOKED");
  check(data.path === "dc" && data.version === 1 && data.end === true && (!pair || pair.s === data.s));
  decode(data.s, 16);
  check(fingerprint(data.sdp) === data.fp, webTr("DTLS certificate fingerprint does not match signature", "DTLS 证书指纹与签名不一致"));
  return data;
}
function controlFrame(m) {
  const meta = utf(canonical(m));
  check(meta.length <= 4096);
  const frame = new Uint8Array(4 + meta.length);
  new DataView(frame.buffer).setUint32(0, meta.length);
  frame.set(meta, 4);
  return frame;
}
function readControl(data) {
  check(data.byteLength <= 4100 && new DataView(data).getUint32(0) === data.byteLength - 4);
  return parse(string(new Uint8Array(data, 4)));
}
async function authorize(dc, keys, profile, sid, c, s, prev, pairing, signal, path = "dc", onWelcome = null) {
  const base = { id: 0, path, node: profile.node_id, device: profile.device_id, sid };
  const domainPrefix = "loom/" + path + "/1/";
  const exchange = async (tag, extra, expected) => {
    const m = await sign(keys, domainPrefix + tag, { ...base, t: tag, ...extra });
    signal.throwIfAborted();
    dc.send(controlFrame(m));
    let result;
    for (;;) {
      const ev = await wait(dc, "message", signal);
      const view = new DataView(ev.data);
      if (view.getUint32(0) > 4096) fail(webTr("Control frame size limit exceeded", "控制帧超限"));
      const meta = JSON.parse(string(new Uint8Array(ev.data, 4, view.getUint32(0))));
      if (meta.id === 0 && meta.t === expected) {
        result = readControl(ev.data);
        break;
      }
      check(!pairing);
    }
    check(result.prev === (await digest(m)) && Object.keys(base).every((k) => base[k] === result[k]));
    await verify(profile.identity.ed, domainPrefix + expected, result);
    return result;
  };
  const caps = await exchange(
    "hello",
    {
      prev,
      c,
      s,
      api: [1],
      rpc: [1],
      max_frame: 16384,
      require: ["device_auth"],
      want: ["events.resume", "chunks", "range"],
    },
    "welcome",
  );
  check(
    caps.api === 1 && caps.rpc === 1 && caps.max_frame === 16384 && caps.caps.includes("device_auth"),
    webTr("Please upgrade Loom", "需要升级 Loom"),
  );
  decode(caps.challenge, 16);
  if (onWelcome) await onWelcome(caps);
  const grant = await exchange(
    pairing ? "PAIR_FINISH" : "finish",
    { prev: await digest(caps), challenge: caps.challenge, label: "Web" },
    "grant",
  );
  check(grant.grant_epoch === profile.grant_epoch && grant.lease === 900);
  return { caps, prev: await digest(grant) };
}
const privateHost = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][\da-f]{2}:)/i.test(ip);
// One signed answer, no trickle over signaling. Keep the exact bytes for the
// transcript, locally release only its authenticated candidates to ICE.
export async function installAnswer(pc, sdp, signal) {
  const lines = sdp.split("\r\n");
  const groups = [[], [], []];
  for (const line of lines.filter((l) => l.startsWith("a=candidate:"))) {
    const [, component, transport, , ip, , typ, kind] = line.split(/ +/);
    check(
      transport.toLowerCase() === "udp" &&
        component === "1" &&
        typ === "typ" &&
        ["host", "srflx", "prflx"].includes(kind),
    );
    check(!/^(0\.|127\.|22[4-9]\.|23\d\.|::1$|::$|ff)/i.test(ip));
    groups[kind === "host" && privateHost(ip) ? 0 : ip.includes(":") ? 1 : 2].push(line.slice(2));
  }
  const base = lines.filter((l) => !l.startsWith("a=candidate:") && l !== "a=end-of-candidates").join("\r\n");
  check(fingerprint(base) === fingerprint(sdp));
  await pc.setRemoteDescription({ type: "answer", sdp: base });
  const started = performance.now();
  const first = groups.findIndex((g) => g.length);
  check(first >= 0, webTr("No usable direct ICE candidates gathered", "未收集到可用的直连候选地址"));
  for (let i = first; i < 3; i++) {
    if (!groups[i].length) continue;
    const delay = [0, 150, 350][i] - [0, 150, 350][first] - (performance.now() - started);
    if (delay > 0)
      await new Promise((r) => {
        const done = () => {
          clearTimeout(timer);
          pc.removeEventListener("iceconnectionstatechange", changed);
          r();
        };
        const changed = () => {
          if (["connected", "completed"].includes(pc.iceConnectionState)) done();
        };
        const timer = setTimeout(done, delay);
        pc.addEventListener("iceconnectionstatechange", changed);
        changed();
      });
    signal.throwIfAborted();
    if (["connected", "completed"].includes(pc.iceConnectionState)) break;
    for (const candidate of groups[i]) await pc.addIceCandidate({ candidate, sdpMLineIndex: 0 });
  }
  await pc.addIceCandidate(null);
}
export async function selectedPath(pc) {
  const stats = await pc.getStats();
  for (const t of stats.values()) {
    if (t.type !== "transport" || !t.selectedCandidatePairId) continue;
    const pair = stats.get(t.selectedCandidatePairId);
    if (!pair || pair.state !== "succeeded") continue;
    const local = stats.get(pair.localCandidateId),
      remote = stats.get(pair.remoteCandidateId);
    check(local?.candidateType !== "relay" && remote?.candidateType !== "relay", webTr("Relay is not allowed", "禁止中继"));
    const host = ["host", "prflx"].includes(local?.candidateType) && remote?.candidateType === "host";
    const ip = remote?.address || remote?.ip || "";
    const lan = host && /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|f[cd][\da-f]{2}:)/i.test(ip);
    return {
      type: lan ? "lan-webrtc" : ip.includes(":") ? "ipv6-webrtc" : "p2p-webrtc",
      rtt: Math.round((pair.currentRoundTripTime ?? -0.001) * 1000),
      local: local?.candidateType,
      remote: remote?.candidateType,
    };
  }
  return { type: "p2p-webrtc", rtt: -1 };
}
// A cached ICE address cannot recreate an expired signed SDP. Probe only
// the node's authenticated HTTPS offer endpoint, with a fresh transcript.
// The response still goes through the same identity and DTLS checks.
function directMailbox(origin, signal) {
  const u = new URL(origin);
  check(u.protocol === "https:" && u.origin === origin && origin !== location.origin);
  return {
    close() {},
    async exchange(message) {
      const res = await fetch(origin + "/v1/offer", {
        method: "POST", body: canonical(message), headers: { "Content-Type": "application/json" },
        signal, credentials: "omit", redirect: "error", referrerPolicy: "no-referrer", cache: "no-store",
      });
      if (!res.ok) fail(webTr("Direct endpoint unavailable", "直连入口不可用"), "OFFLINE");
      return parse(await res.text());
    },
  };
}
// Pure multi-tier Happy Eyeballs router shared by Web standalone shell and deterministic tests:
//   1. LAN direct (`canLan`) leads at t=0 with `lanHeadStartMs` (150ms) before P2P starts
//      (or P2P starts immediately if LAN fails early).
//   2. P2P WebRTC runs with tight timeout when relay or fallback is available; unchanged 18s when direct-only.
//   3. Encrypted Relay (`tryRelay`) launches `p2pRelayStaggerMs` after P2P starts (or 0ms when
//      cached `pair_proof` + `relay_urls` enables zero-signaling multi-relay, or immediately if P2P fails early).
//   4. Optional `fallback_url` HTTPS + SSE launches `relayFallbackStaggerMs` after Relay starts
//      (or immediately if Relay/P2P fails early).
// First winner aborts all other branches and closes any late losers; `REVOKED`/`IDENTITY` aborts all immediately.
export async function routeThreeTierWeb({
  canLan,
  hasRelay = false,
  hasFallback,
  signal,
  tryLan,
  tryP2p,
  tryRelay,
  tryFallback,
  lanHeadStartMs = 150,
  p2pRelayStaggerMs = 400,
  relayFallbackStaggerMs = 1200,
}) {
  signal?.throwIfAborted();
  const useRelay = Boolean(hasRelay && typeof tryRelay === "function");
  const useFallback = Boolean(hasFallback);
  const tightP2p = Boolean(useRelay || useFallback);
  const raceAbort = new AbortController();
  const branchSignal = signal ? AbortSignal.any([signal, raceAbort.signal]) : raceAbort.signal;

  const createGate = () => {
    let resolved = false;
    let resolveFn;
    const promise = new Promise((r) => {
      resolveFn = r;
    });
    return {
      promise,
      get done() {
        return resolved;
      },
      fire() {
        if (!resolved) {
          resolved = true;
          resolveFn();
        }
      },
    };
  };

  const waitDelayOrGate = (ms, gate) => {
    if (ms <= 0 || gate.done || branchSignal.aborted) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(timer);
        branchSignal.removeEventListener("abort", done);
        resolve();
      };
      const timer = setTimeout(done, ms);
      branchSignal.addEventListener("abort", done, { once: true });
      gate.promise.then(done);
    });
  };

  const lanDone = createGate();
  const p2pStarted = createGate();
  const p2pDone = createGate();
  const relayStarted = createGate();
  const relayDone = createGate();

  let settled = false;
  let winner = null;
  let terminalErr = null;
  let lanErr = null;
  let p2pErr = null;
  let relayErr = null;
  let fbErr = null;

  let resolveRace;
  let rejectRace;
  const raceDone = new Promise((res, rej) => {
    resolveRace = res;
    rejectRace = rej;
  });

  const expected = (canLan ? 1 : 0) + 1 + (useRelay ? 1 : 0) + (useFallback ? 1 : 0);
  let finished = 0;

  const finishSuccess = (peer) => {
    if (settled) {
      try {
        peer?.close?.();
      } catch {}
      return;
    }
    settled = true;
    winner = peer;
    raceAbort.abort();
    resolveRace(peer);
  };

  const finishError = (slot, err) => {
    finished++;
    if (!settled) {
      if (signal?.aborted) {
        settled = true;
        raceAbort.abort();
        rejectRace(signal.reason || err);
        return;
      }
      if (err?.code === "REVOKED" || err?.code === "IDENTITY") {
        settled = true;
        terminalErr = err;
        raceAbort.abort();
        rejectRace(err);
        return;
      }
      if (slot === "lan") lanErr = err;
      else if (slot === "p2p") p2pErr = err;
      else if (slot === "relay") relayErr = err;
      else if (slot === "fallback") fbErr = err;
      if (finished >= expected) {
        settled = true;
        rejectRace(fbErr || relayErr || p2pErr || lanErr || Object.assign(Error("connection failed"), { code: "OFFLINE" }));
      }
    }
  };

  if (canLan) {
    (async () => {
      try {
        const res = await tryLan(branchSignal);
        lanDone.fire();
        finishSuccess(res);
      } catch (err) {
        lanDone.fire();
        finishError("lan", err);
      }
    })();
  } else {
    lanDone.fire();
  }

  (async () => {
    try {
      if (canLan) await waitDelayOrGate(lanHeadStartMs, lanDone);
      if (settled || branchSignal.aborted) {
        p2pStarted.fire();
        p2pDone.fire();
        finishError("p2p", Object.assign(Error("skipped"), { code: "SKIPPED" }));
        return;
      }
      p2pStarted.fire();
      const res = await tryP2p(tightP2p, branchSignal);
      p2pDone.fire();
      finishSuccess(res);
    } catch (err) {
      p2pStarted.fire();
      p2pDone.fire();
      finishError("p2p", err);
    }
  })();

  if (useRelay) {
    (async () => {
      try {
        await p2pStarted.promise;
        await waitDelayOrGate(p2pRelayStaggerMs, p2pDone);
        if (settled || branchSignal.aborted) {
          relayStarted.fire();
          relayDone.fire();
          finishError("relay", Object.assign(Error("skipped"), { code: "SKIPPED" }));
          return;
        }
        relayStarted.fire();
        const res = await tryRelay(branchSignal);
        relayDone.fire();
        finishSuccess(res);
      } catch (err) {
        relayStarted.fire();
        relayDone.fire();
        finishError("relay", err);
      }
    })();
  } else {
    relayStarted.fire();
    relayDone.fire();
  }

  if (useFallback) {
    (async () => {
      try {
        if (useRelay) {
          await relayStarted.promise;
          await waitDelayOrGate(relayFallbackStaggerMs, relayDone);
        } else {
          await p2pStarted.promise;
          await waitDelayOrGate(relayFallbackStaggerMs, p2pDone);
        }
        if (settled || branchSignal.aborted) {
          finishError("fallback", Object.assign(Error("skipped"), { code: "SKIPPED" }));
          return;
        }
        const res = await tryFallback(branchSignal);
        finishSuccess(res);
      } catch (err) {
        finishError("fallback", err);
      }
    })();
  }

  try {
    return await raceDone;
  } finally {
    if (!winner && !terminalErr) raceAbort.abort();
  }
}

export async function probeDirectPeer(options) {
  const { profile, signal } = options;
  if (!profile?.signal_url?.startsWith("wss:")) fail(webTr("Direct probe is only supported for WSS nodes", "仅支持直连探测"), "OFFLINE");
  return routeThreeTierWeb({
    canLan: Boolean(profile.direct_url),
    hasRelay: false,
    hasFallback: false,
    signal,
    tryLan: (s) => attemptPeer({ ...options, signal: s }, profile.direct_url, 2000),
    tryP2p: (_tight, s) => attemptPeer({ ...options, signal: s }, undefined, options.p2pProbeTimeoutMs ?? 4500),
    tryFallback: () => fail("no fallback", "OFFLINE"),
  });
}

// Sequential direct -> encrypted relay fallback for first-time WSS pairing.
// Unlike resume (which races branches in parallel), pairing shares a single
// server-side invitation reservation slot (`t.pending`) and calls `persist` once,
// so running direct first and falling back to relay only after `pair.init` succeeded
// avoids overwriting `t.pending` while staying wire-compatible with deployed signaling.
export async function pairWithRelayFallback({
  tryDirect,
  tryRelay,
  hasRelay = true,
  hasFallbackUrl = false,
  signal,
  stage = () => {},
}) {
  const fbNote = hasFallbackUrl
    ? webTr(
        " Fallback HTTPS applies to post-pairing reconnects only and is not used for first-time pairing.",
        " 备用 HTTPS 仅用于配对完成后的重连兜底，不参与首次配对。",
      )
    : "";
  const formatRelayReason = (err) => {
    const code = err?.code || "";
    if (code === "RELAY_DISABLED") {
      return webTr("encrypted relay is disabled on the node", "节点未开启加密中继");
    }
    if (code === "RELAY_NOT_WHITELISTED") {
      return webTr(
        "node is not allowlisted for public relay (configure a custom relay_url or pair on the same LAN)",
        "节点未在公共中继白名单中（可自建 relay_url 或在局域网配对）",
      );
    }
    if (code === "RELAY_UNCONFIGURED" || code === "RELAY_SIGNER_UNCONFIGURED") {
      return webTr("relay service is not configured", "中继服务未配置");
    }
    if (code === "RELAY_TICKET_FAILED") {
      return webTr("failed to obtain relay ticket", "获取中继票据失败");
    }
    const raw = typeof err?.message === "string" ? err.message.trim() : "";
    return raw || code || webTr("relay connection failed", "中继连接失败");
  };
  try {
    return await tryDirect();
  } catch (directErr) {
    if (
      signal?.aborted ||
      directErr?.code === "REVOKED" ||
      directErr?.code === "IDENTITY" ||
      directErr?.code === "PLATFORM" ||
      directErr?.persisted ||
      !directErr?.pairIntroduced
    ) {
      throw directErr;
    }
    if (!hasRelay || typeof tryRelay !== "function") {
      fail(
        webTr(
          "Direct connection failed (UDP or NAT may be restricted); encrypted relay is not configured.",
          "未能直连（可能是 UDP 或 NAT 受限），且未配置加密中继。",
        ) + fbNote,
        "OFFLINE",
      );
    }
    stage(webTr("Direct failed; switching to encrypted relay", "直连失败，切换加密中继"));
    try {
      return await tryRelay();
    } catch (relayErr) {
      if (
        signal?.aborted ||
        relayErr?.code === "REVOKED" ||
        relayErr?.code === "IDENTITY" ||
        relayErr?.persisted
      ) {
        throw relayErr;
      }
      const code = relayErr?.code || "";
      if (code === "RELAY_DISABLED") {
        fail(
          webTr(
            "Direct connection failed (UDP or NAT may be restricted) and encrypted relay is disabled on the node.",
            "未能直连（可能是 UDP 或 NAT 受限），且节点未开启加密中继。",
          ) + fbNote,
          "RELAY_DISABLED",
        );
      }
      if (code === "RELAY_NOT_WHITELISTED") {
        fail(
          webTr(
            "Direct connection failed (UDP or NAT may be restricted) and this node is not allowlisted for public relay (configure a custom relay_url or pair on the same LAN).",
            "未能直连（可能是 UDP 或 NAT 受限），且当前节点未在公共中继白名单中（可自建 relay_url 或在局域网配对）。",
          ) + fbNote,
          "RELAY_NOT_WHITELISTED",
        );
      }
      fail(
        webTr(
          "Both direct and encrypted relay failed (direct: UDP/NAT may be restricted; relay: " +
            formatRelayReason(relayErr) +
            ").",
          "直连与加密中继均失败（直连：UDP/NAT 可能受限；中继：" +
            formatRelayReason(relayErr) +
            "）。",
        ) + fbNote,
        "OFFLINE",
      );
    }
  }
}

export async function connectPeer(options) {
  const { profile, invite, signal } = options;
  if (invite && invite.r?.startsWith("wss:")) {
    const hasRelay = options.relayEnabled !== false;
    const hasFallbackUrl = fallbackUrlValid(
      normalizeFallbackUrl(options.fallback_url || invite.fallback_url || ""),
    );
    return pairWithRelayFallback({
      hasRelay,
      hasFallbackUrl,
      signal,
      stage: options.stage,
      tryDirect: () =>
        attemptPeer(
          options,
          undefined,
          hasRelay ? (options.p2pPairDirectTimeoutMs ?? 6000) : 18000,
        ),
      tryRelay: () => relayPeer(options, options.relayPairTimeoutMs ?? 12000),
    });
  }
  const isWssResume = !invite && profile?.signal_url?.startsWith("wss:");
  if (!isWssResume) {
    return attemptPeer(options, undefined, 18000);
  }
  const fbOrigin = isWssResume ? normalizeFallbackUrl(profile.fallback_url || "") : "";
  const hasFallback = isWssResume && fallbackUrlValid(fbOrigin);
  const hasRelay = isWssResume && profile.relay_enabled !== false;
  const cachedRelayUrls = isWssResume ? normalizeRelayUrls(profile.relay_urls || []) : [];
  const hasDirectRelay =
    hasRelay &&
    cachedRelayUrls.length > 0 &&
    pairProofFresh(profile.pair_proof, profile.node_id, profile.device_id);
  return routeThreeTierWeb({
    canLan: Boolean(isWssResume && profile.direct_url),
    hasRelay,
    hasFallback,
    signal,
    lanHeadStartMs: 150,
    p2pRelayStaggerMs: hasDirectRelay ? 0 : 400,
    relayFallbackStaggerMs: 1200,
    tryLan: (s) => attemptPeer({ ...options, signal: s }, profile.direct_url, 1800),
    tryP2p: (tight, s) =>
      attemptPeer({ ...options, signal: s }, undefined, tight ? (options.p2pFallbackTimeoutMs ?? 1800) : 18000),
    tryRelay: (s) => {
      options.stage?.(webTr("Switching to encrypted relay", "切换加密中继"));
      return relayBestPeer({ ...options, signal: s }, cachedRelayUrls);
    },
    tryFallback: (s) => {
      options.stage?.(webTr("Switching to fallback HTTPS", "切换备用 HTTPS"));
      return fallbackHttpsPeer(profile, options.keys, fbOrigin, s, options.fetchImpl);
    },
  });
}

// ---------------------------------------------------------------------------
// Encrypted Relay Tunnel (`loom/relay/1/e2ee` — bit-identical to `relay/src/crypto.sdr`)
// ---------------------------------------------------------------------------
async function hmacSha256Raw(keyBytes, dataBytes) {
  const k = await crypto.subtle.importKey("raw", keyBytes, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, dataBytes));
}

function concatBytes(...parts) {
  const total = parts.reduce((n, p) => n + p.byteLength, 0);
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) {
    out.set(p, off);
    off += p.byteLength;
  }
  return out;
}

function u64BeBytes(seq) {
  const out = new Uint8Array(8);
  const dv = new DataView(out.buffer);
  dv.setBigUint64(0, BigInt(seq), false);
  return out;
}

function xorIvWithSeq(ivBase, seq) {
  const seqB = u64BeBytes(seq);
  const out = new Uint8Array(12);
  for (let i = 0; i < 12; i++) out[i] = ivBase[i] ^ (i < 4 ? 0 : seqB[i - 4]);
  return out;
}

async function deriveRelayCipher(localPrivKey, peerPubRaw, sid, nodeId, deviceId, c, s) {
  const peerKey = await crypto.subtle.importKey("raw", peerPubRaw, { name: "X25519" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peerKey }, localPrivKey, 256));
  const zero = new Uint8Array([0]);
  const one = new Uint8Array([1]);
  const prk = await hmacSha256Raw(concatBytes(utf("loom/relay/1/e2ee"), zero, utf(sid)), shared);
  const ctx = concatBytes(utf(nodeId), zero, utf(deviceId), zero, utf(c), zero, utf(s));
  const c2nKeyRaw = (await hmacSha256Raw(prk, concatBytes(utf("c2n-key"), zero, ctx, one))).subarray(0, 16);
  const c2nIv = (await hmacSha256Raw(prk, concatBytes(utf("c2n-iv"), zero, ctx, one))).subarray(0, 12);
  const n2cKeyRaw = (await hmacSha256Raw(prk, concatBytes(utf("n2c-key"), zero, ctx, one))).subarray(0, 16);
  const n2cIv = (await hmacSha256Raw(prk, concatBytes(utf("n2c-iv"), zero, ctx, one))).subarray(0, 12);
  const sendKey = await crypto.subtle.importKey("raw", c2nKeyRaw, { name: "AES-GCM" }, false, ["encrypt"]);
  const recvKey = await crypto.subtle.importKey("raw", n2cKeyRaw, { name: "AES-GCM" }, false, ["decrypt"]);
  const sidBytes = utf(sid);
  const aadPrefix = concatBytes(utf("loom/relay/1/frame"), zero, sidBytes);
  let sendSeq = 0;
  let recvSeq = 0;
  return {
    async seal(plainU8) {
      const seq = sendSeq++;
      const seqB = u64BeBytes(seq);
      const iv = xorIvWithSeq(c2nIv, seq);
      const aad = concatBytes(aadPrefix, new Uint8Array([0]), seqB);
      const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad }, sendKey, plainU8));
      return concatBytes(new Uint8Array([1, 0]), seqB, ct);
    },
    async open(wireU8) {
      if (wireU8.byteLength < 26 || wireU8[0] !== 1 || wireU8[1] !== 1) throw Error("relay frame header mismatch");
      const seq = Number(new DataView(wireU8.buffer, wireU8.byteOffset + 2, 8).getBigUint64(0, false));
      if (seq !== recvSeq) throw Error("relay frame replay or sequence mismatch");
      const seqB = wireU8.subarray(2, 10);
      const iv = xorIvWithSeq(n2cIv, seq);
      const aad = concatBytes(aadPrefix, new Uint8Array([1]), seqB);
      const pt = new Uint8Array(
        await crypto.subtle.decrypt({ name: "AES-GCM", iv, additionalData: aad }, recvKey, wireU8.subarray(10)),
      );
      recvSeq++;
      return pt;
    },
  };
}

function createEncryptedRelayChannel(ws, cipher) {
  const listeners = { message: new Set(), close: new Set(), error: new Set(), open: new Set() };
  let sendChain = Promise.resolve();
  let closed = false;
  const dispatch = (type, ev) => {
    const fn = channel["on" + type];
    if (typeof fn === "function") fn(ev);
    for (const cb of [...listeners[type]]) cb(ev);
  };
  const failClose = () => {
    if (closed) return;
    closed = true;
    try { ws.close(); } catch {}
    dispatch("close", { type: "close" });
  };
  ws.addEventListener("close", () => {
    if (closed) return;
    closed = true;
    dispatch("close", { type: "close" });
  });
  ws.addEventListener("error", () => dispatch("error", { type: "error" }));
  let recvChain = Promise.resolve();
  ws.addEventListener("message", (ev) => {
    if (typeof ev.data === "string") return;
    const raw = ev.data instanceof ArrayBuffer ? new Uint8Array(ev.data) : new Uint8Array(ev.data);
    recvChain = recvChain.then(async () => {
      if (closed) return;
      try {
        const pt = await cipher.open(raw);
        dispatch("message", { data: pt.buffer.slice(pt.byteOffset, pt.byteOffset + pt.byteLength) });
      } catch {
        failClose();
      }
    });
  });
  const channel = {
    binaryType: "arraybuffer",
    bufferedAmount: 0,
    bufferedAmountLowThreshold: 65536,
    onopen: null,
    onclose: null,
    onerror: null,
    onmessage: null,
    get readyState() {
      return closed ? "closed" : ws.readyState === WebSocket.OPEN ? "open" : "closed";
    },
    addEventListener(type, fn) {
      listeners[type]?.add(fn);
    },
    removeEventListener(type, fn) {
      listeners[type]?.delete(fn);
    },
    send(data) {
      if (closed || ws.readyState !== WebSocket.OPEN) throw Error("relay closed");
      const u8 = data instanceof Uint8Array ? data : new Uint8Array(data);
      sendChain = sendChain.then(async () => {
        if (closed || ws.readyState !== WebSocket.OPEN) return;
        const enc = await cipher.seal(u8);
        if (!closed && ws.readyState === WebSocket.OPEN) ws.send(enc);
      }).catch(() => failClose());
    },
    close() {
      failClose();
    },
  };
  return channel;
}

async function finishRelaySession({
  rws,
  cipher,
  keys,
  profile,
  sid,
  c,
  ans,
  replyDigest,
  life,
  signal,
  pairing = false,
  onWelcome = null,
}) {
  const dc = createEncryptedRelayChannel(rws, cipher);
  const started = performance.now();
  let auth = await authorize(dc, keys, profile, sid, c, ans.s, replyDigest, pairing, life, "relay", onWelcome);
  const rtt = Math.max(0, Math.round(performance.now() - started));
  let closed = false;
  let renewedAt = Date.now();
  let renewing = false;
  const refresh = async () => {
    if (closed || renewing || Date.now() - renewedAt < 660000) return;
    renewing = true;
    try {
      auth = await authorize(dc, keys, profile, sid, c, ans.s, auth.prev, false, signal, "relay");
      renewedAt = Date.now();
    } catch {
      dc.close();
    } finally {
      renewing = false;
    }
  };
  const timer = setInterval(refresh, 60000);
  const close = () => {
    closed = true;
    clearInterval(timer);
    dc.close();
  };
  return {
    profile,
    dc,
    pc: null,
    auth,
    path: {
      type: "relay",
      rtt,
      publicRelay: Boolean(ans.public_relay),
      maxTransferBytes: Number.isInteger(ans.max_transfer_bytes) ? ans.max_transfer_bytes : 5242880,
    },
    refresh,
    close,
  };
}

// Phase 2 zero-signaling direct dial against a standby `loom-relay` endpoint using a cached
// 30-day node-signed `pair_proof` (single WebSocket, zero `signal.loomd.dev` dependency).
export async function relayDirectPeer(
  { profile, keys, signal, wsFactory = (url) => new WebSocket(url) },
  relayUrl,
  timeoutMs = 8000,
) {
  const normUrl = normalizeRelayUrl(relayUrl);
  check(relayUrlValid(normUrl), webTr("Invalid relay URL", "无效的中继地址"));
  const proofRaw = profile.pair_proof;
  check(
    pairProofFresh(proofRaw, profile.node_id, profile.device_id),
    webTr("Missing or expired relay pair proof", "缺少或已过期的中继配对凭证"),
  );
  const timeout = AbortSignal.timeout(timeoutMs);
  const life = AbortSignal.any([signal, timeout]);
  const sid = random();
  const c = random();
  const { node_id, device_id, identity } = profile;
  check((await keyId("ln1_", identity.ed)) === node_id && (await keyId("ld1_", keys.ed)) === device_id);
  const eph = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const ephPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  const domain = "loom/signal/1/offer";
  const outer = { t: "offer", v: 1, sid, from: device_id, to: node_id, exp: now() + 60, prev: "" };
  const body = {
    path: "relay",
    c,
    versions: [1],
    relay_x: encode(ephPub),
    end: true,
    grant_epoch: profile.grant_epoch,
  };
  const encrypted = await sealBox(identity.x, domain, canonical(outer), utf(canonical(body)));
  const offer = await sign(keys, domain, { ...outer, ...encrypted });

  const rws = wsFactory(normUrl);
  rws.binaryType = "arraybuffer";
  life.addEventListener(
    "abort",
    () => {
      try {
        rws.close();
      } catch {}
    },
    { once: true },
  );
  try {
    if (rws.readyState !== WebSocket.OPEN) await wait(rws, "open", life);
    rws.send(
      JSON.stringify({
        t: "direct_dial",
        v: 1,
        sid,
        src_node_id: device_id,
        dst_node_id: node_id,
        pair_proof: proofRaw,
        offer,
      }),
    );

    const readJson = async () => {
      const raw = (await wait(rws, "message", life)).data;
      if (typeof raw !== "string") fail(webTr("Unexpected binary relay frame", "收到异常中继二进制帧"), "RELAY_REJECTED");
      return JSON.parse(raw);
    };

    const ansEnvelope = await readJson();
    if (!ansEnvelope || ansEnvelope.t === "error") {
      fail(
        ansEnvelope?.message || webTr("Direct relay dial rejected", "中继直连被拒绝"),
        ansEnvelope?.code || "RELAY_REJECTED",
      );
    }
    check(ansEnvelope.t === "direct_answer" && ansEnvelope.sid === sid && ansEnvelope.answer);
    const reply = ansEnvelope.answer;
    check(
      reply.t === "answer" &&
        reply.v === 1 &&
        reply.from === node_id &&
        reply.to === device_id &&
        reply.sid === sid &&
        reply.prev === (await digest(offer)),
    );
    check(reply.exp > now() && reply.exp <= now() + 90);
    await verify(identity.ed, "loom/signal/1/answer", reply);
    const { enc, ct, sig: _s, ...aad } = reply;
    const ans = parse(string(await openBox(keys, "loom/signal/1/answer", canonical(aad), enc, ct)));
    check(ans.c === c);
    if (ans.error === "REVOKED") fail(webTr("This device was revoked; please pair again", "此设备已被撤销，请重新配对"), "REVOKED");
    if (ans.error) fail(ans.error, ans.error);
    check(ans.path === "relay" && ans.version === 1 && ans.end === true);

    const readyMsg = await readJson();
    if (!readyMsg || readyMsg.t !== "ready") {
      fail(readyMsg?.message || webTr("Relay authentication rejected", "中继认证失败"), readyMsg?.code || "RELAY_REJECTED");
    }
    const peerRelayX = decode(ans.relay_x, 32);
    const cipher = await deriveRelayCipher(eph.privateKey, peerRelayX, sid, node_id, device_id, c, ans.s);
    return await finishRelaySession({
      rws,
      cipher,
      keys,
      profile,
      sid,
      c,
      ans,
      replyDigest: await digest(reply),
      life,
      signal,
    });
  } catch (err) {
    try {
      rws.close();
    } catch {}
    throw err;
  }
}

// Race all regional standby relays concurrently at t=0; first connected & authorized wins.
export async function relayMultiDirectPeer(options, relayUrls, timeoutMs = 8000) {
  const urls = normalizeRelayUrls(relayUrls);
  if (!urls.length) fail(webTr("No standby relay URLs configured", "未配置中继地址"), "OFFLINE");
  if (urls.length === 1) return relayDirectPeer(options, urls[0], timeoutMs);
  const raceAbort = new AbortController();
  const branchSignal = options.signal ? AbortSignal.any([options.signal, raceAbort.signal]) : raceAbort.signal;
  return new Promise((resolve, reject) => {
    let settled = false;
    let remaining = urls.length;
    let lastErr = null;
    for (const url of urls) {
      relayDirectPeer({ ...options, signal: branchSignal }, url, timeoutMs).then(
        (peer) => {
          if (settled) {
            try {
              peer?.close?.();
            } catch {}
            return;
          }
          settled = true;
          raceAbort.abort();
          resolve(peer);
        },
        (err) => {
          remaining--;
          if (settled) return;
          if (options.signal?.aborted || err?.code === "REVOKED" || err?.code === "IDENTITY") {
            settled = true;
            raceAbort.abort();
            reject(options.signal?.aborted ? options.signal.reason || err : err);
            return;
          }
          lastErr = err;
          if (remaining === 0) {
            settled = true;
            reject(lastErr || Object.assign(Error("all standby relays failed"), { code: "OFFLINE" }));
          }
        },
      );
    }
  });
}

async function relayBestPeer(options, cachedRelayUrls) {
  const { profile, signal } = options;
  if (
    cachedRelayUrls.length > 0 &&
    pairProofFresh(profile.pair_proof, profile.node_id, profile.device_id)
  ) {
    try {
      return await relayMultiDirectPeer(options, cachedRelayUrls, 8000);
    } catch (err) {
      signal?.throwIfAborted();
      if (err?.code === "REVOKED" || err?.code === "IDENTITY") throw err;
    }
  }
  return relayPeer(options);
}

export async function relayPeer({
  profile,
  keys,
  invite,
  alias = "",
  stuns = [],
  fallback_url = "",
  persist,
  signal,
  stage = () => {},
  wsFactory = (url) => new WebSocket(url),
}, timeoutMs = 10000) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const life = AbortSignal.any([signal, timeout]);
  const sid = random();
  const c = random();
  const eph = await crypto.subtle.generateKey({ name: "X25519" }, true, ["deriveBits"]);
  const ephPub = new Uint8Array(await crypto.subtle.exportKey("raw", eph.publicKey));
  let ws;
  let pair = null;
  let activeProfile = profile;
  let reply;
  let offer;
  try {
    if (invite) {
      stage(webTr("Rendezvous via encrypted relay", "通过加密中继会合"));
      pair = await introduce(invite, keys, sid, c, life, alias, stuns, fallback_url);
      ({ ws, profile: activeProfile } = pair);
    }
    const { node_id, device_id, identity, signal_url } = activeProfile;
    check((await keyId("ln1_", identity.ed)) === node_id && (await keyId("ld1_", keys.ed)) === device_id);
    if (!ws) ws = await mailbox(signal_url, node_id, sid, life);
    const domain = "loom/signal/1/offer";
    const outer = {
      t: "offer",
      v: 1,
      sid,
      from: device_id,
      to: node_id,
      exp: now() + 60,
      prev: pair?.prev || "",
    };
    const body = {
      path: "relay",
      c,
      versions: [1],
      relay_x: encode(ephPub),
      end: true,
      grant_epoch: activeProfile.grant_epoch,
    };
    const encrypted = await sealBox(identity.x, domain, canonical(outer), utf(canonical(body)));
    offer = await sign(keys, domain, { ...outer, ...encrypted });
    stage(webTr("Negotiating encrypted relay", "协商加密中继"));
    reply = await ws.exchange(offer);
  } finally {
    ws?.close();
  }
  const { node_id, device_id, identity } = activeProfile;
  check(
    reply.t === "answer" &&
      reply.v === 1 &&
      reply.from === node_id &&
      reply.to === device_id &&
      reply.sid === sid &&
      reply.prev === (await digest(offer)),
  );
  check(reply.exp > now() && reply.exp <= now() + 90);
  await verify(identity.ed, "loom/signal/1/answer", reply);
  const { enc, ct, sig: _s, ...aad } = reply;
  const ans = parse(string(await openBox(keys, "loom/signal/1/answer", canonical(aad), enc, ct)));
  check(ans.c === c);
  if (ans.error === "REVOKED") fail(webTr("This device was revoked; please pair again", "此设备已被撤销，请重新配对"), "REVOKED");
  if (ans.error) fail(ans.error, ans.error);
  check(ans.path === "relay" && ans.version === 1 && ans.end === true && (!pair || pair.s === ans.s) && typeof ans.ticket === "string");
  check(relayUrlValid(ans.relay_url));
  const peerRelayX = decode(ans.relay_x, 32);
  const cipher = await deriveRelayCipher(eph.privateKey, peerRelayX, sid, node_id, device_id, c, ans.s);

  stage(webTr("Connecting encrypted relay", "连接加密中继"));
  const rws = wsFactory(ans.relay_url);
  rws.binaryType = "arraybuffer";
  life.addEventListener("abort", () => { try { rws.close(); } catch {} }, { once: true });
  let persisted = false;
  try {
    if (rws.readyState !== 1) await wait(rws, "open", life);
    rws.send(JSON.stringify({ t: "auth", role: "src", node_id: device_id, ticket: ans.ticket }));
    const readyRaw = (await wait(rws, "message", life)).data;
    const readyMsg = typeof readyRaw === "string" ? JSON.parse(readyRaw) : null;
    if (!readyMsg || readyMsg.t !== "ready") {
      fail(readyMsg?.message || webTr("Relay authentication rejected", "中继认证失败"), readyMsg?.code || "RELAY_REJECTED");
    }
    stage(webTr("Verifying identity", "验证身份"));
    return await finishRelaySession({
      rws,
      cipher,
      keys,
      profile: activeProfile,
      sid,
      c,
      ans,
      replyDigest: await digest(reply),
      life,
      signal,
      pairing: Boolean(pair),
      onWelcome: pair
        ? async () => {
            await persist(activeProfile, keys);
            persisted = true;
          }
        : null,
    });
  } catch (err) {
    try { rws.close(); } catch {}
    if (err && typeof err === "object" && persisted) err.persisted = true;
    throw err;
  }
}
async function attemptPeer({
  profile,
  keys,
  invite,
  alias = "",
  stuns = [],
  fallback_url = "",
  persist,
  signal,
  stage = () => {},
}, direct, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs ?? (direct ? 2000 : 18000));
  const life = AbortSignal.any([signal, timeout]);
  const sid = random(),
    c = random();
  const phaseLabel = (key) => {
    switch (key) {
      case "rendezvous":
        return webTr("Rendezvous", "会合");
      case "gather":
        return webTr("Gathering candidates", "收集候选");
      case "sign":
        return webTr("Exchanging signatures", "交换签名");
      case "connectivity":
        return webTr("Checking connectivity", "检查连通性");
      case "verify":
        return webTr("Verifying identity", "验证身份");
      default:
        return key;
    }
  };
  let ws,
    pc,
    pair,
    persisted = false,
    phaseKey = "rendezvous";
  try {
    if (!(invite?.r || profile?.signal_url)?.startsWith("https:") && !globalThis.RTCPeerConnection)
      fail(webTr("WebRTC is not supported in this browser", "此浏览器不支持 WebRTC"), "PLATFORM");
    stage(phaseLabel(phaseKey));
    if (invite) {
      pair = await introduce(invite, keys, sid, c, life, alias, stuns, fallback_url);
      ({ ws, profile } = pair);
    }
    const { node_id, device_id, identity, signal_url, stun_urls } = profile;
    check(
      (await keyId("ln1_", identity.ed)) === node_id &&
        (await keyId("ld1_", keys.ed)) === device_id &&
        profile.policy === "direct_only",
    );
    if (signal_url.startsWith("https:"))
      return await httpsPeer(profile, keys, sid, c, pair, signal, life, persist);
    check(
      stun_urls.length <= 4 && stun_urls.every((s) => /^stun:(?:[a-zA-Z0-9.-]+|\[[a-fA-F0-9:]+\])(:[0-9]+)?$/.test(s)),
      webTr("Only stun: URLs are supported", "仅支持 STUN"),
    );
    // Start ICE/STUN gathering concurrently with signaling WebSocket open+join
    // so weak-network STUN RTT overlaps signaling instead of adding a serial stall.
    phaseKey = "gather";
    stage(phaseLabel(phaseKey));
    pc = new RTCPeerConnection({
      iceServers: direct ? [] : stun_urls.map((urls) => ({ urls })),
      bundlePolicy: "max-bundle",
    });
    const dc = pc.createDataChannel("loom-rpc/1", { ordered: true });
    dc.binaryType = "arraybuffer";
    const gatherPromise = gather(pc, life);
    gatherPromise.catch(() => {});
    if (!ws) ws = direct ? directMailbox(direct, life) : await mailbox(signal_url, node_id, sid, life);
    const sdp = trimOfferSdp(await gatherPromise);
    const domain = "loom/signal/1/offer";
    const outer = {
      t: "offer",
      v: 1,
      sid,
      from: device_id,
      to: node_id,
      exp: now() + 60,
      prev: pair?.prev || "",
    };
    const body = {
      path: "dc",
      c,
      versions: [1],
      sdp,
      fp: fingerprint(sdp),
      end: true,
      grant_epoch: profile.grant_epoch,
    };
    const encrypted = await sealBox(identity.x, domain, canonical(outer), utf(canonical(body)));
    const offer = await sign(keys, domain, { ...outer, ...encrypted });
    phaseKey = "sign";
    stage(phaseLabel(phaseKey));
    const reply = await ws.exchange(offer);
    ws.close();
    const answer = await acceptAnswer(reply, profile, keys, offer, c, pair);
    life.throwIfAborted();
    phaseKey = "connectivity";
    stage(phaseLabel(phaseKey));
    await installAnswer(pc, answer.sdp, life);
    if (dc.readyState !== "open") await wait(dc, "open", life);
    const path = await selectedPath(pc);
    phaseKey = "verify";
    stage(phaseLabel(phaseKey));
    let auth = await authorize(
      dc,
      keys,
      profile,
      sid,
      c,
      answer.s,
      await digest(reply),
      !!pair,
      life,
      "dc",
      pair
        ? async () => {
            await persist(profile, keys);
            persisted = true;
          }
        : null,
    );
    life.throwIfAborted();
    let closed = false;
    let renewedAt = Date.now();
    let renewing = false;
    const refresh = async () => {
      if (closed || renewing || Date.now() - renewedAt < 660000) return;
      renewing = true;
      try {
        auth = await authorize(
          dc,
          keys,
          profile,
          sid,
          c,
          answer.s,
          auth.prev,
          false,
          AbortSignal.any([signal, AbortSignal.timeout(30000)]),
        );
        renewedAt = Date.now();
      } catch {
        close();
      } finally {
        renewing = false;
      }
    };
    const renew = setInterval(refresh, 60000);
    function close() {
      if (closed) return;
      closed = true;
      clearInterval(renew);
      signal.removeEventListener("abort", close);
      pc.onconnectionstatechange = null;
      dc.close();
      pc.close();
    }
    dc.addEventListener("close", close, { once: true });
    // ICE can recover a disconnected pair. Failed or a silent data plane
    // are authoritative, a transient network change is not.
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === "failed") close();
    };
    signal.addEventListener("abort", close, { once: true });
    return { profile, dc, pc, path, auth, close, refresh };
  } catch (err) {
    ws?.close();
    pc?.close();
    if (timeout.aborted || err.code === "OFFLINE" || err.name === "NetworkError") {
      const wrapped = Object.assign(
        Error(
          phaseKey === "connectivity"
            ? webTr("Could not connect directly (UDP or NAT may be restricted). Drafts are preserved locally.", "未能直连，可能是 UDP 或 NAT 受限。草稿保留在本机。")
            : webTr(phaseLabel(phaseKey) + " failed; check signaling, node status, and pairing code expiry.", phaseLabel(phaseKey) + "失败，请检查信令、节点和配对码有效期。"),
        ),
        { code: "OFFLINE", pairIntroduced: Boolean(pair), persisted, phase: phaseKey },
      );
      throw wrapped;
    }
    if (err && typeof err === "object") {
      if (pair) err.pairIntroduced = true;
      if (persisted) err.persisted = true;
    }
    throw err;
  }
}

// Run before sending pair.init. Some WebKit versions accept a CryptoKey in
// IndexedDB but return null on read. Never issue a grant to an unusable device.
async function keyProbe(store) {
  const tmp = "pending:" + random();
  try {
    const keys = await deviceKeys();
    const copy = structuredClone(keys);
    check(copy?.signing?.type === "private" && copy?.decrypt?.type === "private");
    await store.write(tmp, keys);
    const restored = await store.read(tmp);
    check(
      restored?.signing?.type === "private" &&
        restored?.decrypt?.type === "private" &&
        !restored.signing.extractable &&
        !restored.decrypt.extractable,
    );
    await verify(keys.ed, "loom/probe", await sign(restored, "loom/probe", { v: 1 }));
    const { enc, ct } = await sealBox(keys.x, "loom/probe", "", utf("probe"));
    check(string(await openBox(restored, "loom/probe", "", enc, ct)) === "probe");
    return restored;
  } catch {
    fail(
      webTr(
        "Unable to store device keys securely. Use a browser supporting Ed25519, X25519, and IndexedDB, or use the Loom App.",
        "无法安全保存设备密钥。请使用支持 Ed25519、X25519 和 IndexedDB 的浏览器，或改用 Loom App。",
      ),
      "PLATFORM",
    );
  } finally {
    await store.run((s) => s.delete(tmp));
  }
}

// Isolate WebKit implementations that stall while cloning an X25519 key.
// The probe worker shares no invitation or node state with the page.
if (typeof DedicatedWorkerGlobalScope !== "undefined" && self instanceof DedicatedWorkerGlobalScope) {
  self.onmessage = async () => {
    try {
      const { LocalStore } = await import("./nodes.mjs");
      const db = new LocalStore("loom_key_probe_v1");
      try {
        self.postMessage(await keyProbe(db));
      } finally {
        db.close();
      }
    } catch {
      self.postMessage(null);
    }
  };
}
export async function storedKeys() {
  const worker = new Worker(new URL("./pair.mjs", import.meta.url), { type: "module" });
  try {
    const keys = await new Promise((resolve) => {
      const timer = setTimeout(() => resolve(null), 6000);
      const done = (keys) => {
        clearTimeout(timer);
        resolve(keys);
      };
      worker.onmessage = (e) => done(e.data);
      worker.onmessageerror = worker.onerror = () => done(null);
      worker.postMessage("probe");
    });
    if (!keys?.signing || !keys?.decrypt || keys.signing.extractable || keys.decrypt.extractable)
      fail(
        webTr(
          "Unable to store device keys securely. Switch to a browser supporting Ed25519, X25519, and IndexedDB, or use the Loom App.",
          "无法安全保存设备密钥。请换用支持 Ed25519、X25519 和 IndexedDB 的浏览器，或改用 Loom App。",
        ),
        "PLATFORM",
      );
    return keys;
  } finally {
    setTimeout(() => worker.terminate(), 0);
  }
}

// Direct-TLS HTTPS mailbox (`isFallback = false`, credentials omit) and paired
// reverse-proxy / Cloudflare Tunnel fallback HTTPS mailbox (`isFallback = true`,
// credentials include for CF_Authorization cookie reuse + anti-loop CF Access errors).
function httpsMailbox(r, signal, { originOverride = "", isFallback = false, fetchImpl = fetch } = {}) {
  const origin = isFallback ? normalizeFallbackUrl(originOverride) : new URL(address(r)).origin;
  if (isFallback) check(fallbackUrlValid(origin), webTr("Invalid fallback HTTPS URL", "备用 HTTPS 地址无效"));
  if (typeof location !== "undefined" && location?.origin)
    check(origin !== location.origin, webTr("Standalone shell cannot receive pairing or API requests", "独立静态壳不能接收配对或业务请求"));
  return {
    close() {},
    async exchange(message) {
      const url =
        !isFallback && message.t === "pair.init"
          ? r
          : origin + (message.t === "hello" ? "/api/session/challenge" : "/api/session/open");
      let res;
      try {
        res = await fetchImpl(url, {
          method: "POST",
          signal,
          body: canonical(message),
          headers: { "Content-Type": "application/json" },
          redirect: "error",
          credentials: isFallback ? "include" : "omit",
          referrerPolicy: "no-referrer",
          cache: "no-store",
        });
      } catch (err) {
        if (signal?.aborted) throw err;
        fail(
          isFallback
            ? webTr(
                "Unable to reach fallback HTTPS (if Cloudflare Access is enabled, open " + origin + " to sign in first and retry)",
                "无法连接备用 HTTPS（如已启用 Cloudflare Access，请先打开 " + origin + " 完成登录后重试）",
              )
            : webTr("Unable to rendezvous with HTTPS node", "无法与 HTTPS 节点会合"),
          "OFFLINE",
        );
      }
      const ctype = res.headers.get("content-type") || "";
      if (isFallback && (res.status === 403 || ctype.includes("text/html"))) {
        fail(
          webTr(
            "Fallback HTTPS requires authentication (e.g. Cloudflare Access); open " + origin + " to sign in first and retry",
            "备用 HTTPS 需要鉴权（如 Cloudflare Access），请先打开 " + origin + " 完成登录后重试",
          ),
          "CF_AUTH",
        );
      }
      if (res.status === 401) {
        const errText = await res.text().catch(() => "");
        if (errText.includes("REVOKED")) fail(webTr("This device was revoked; please pair again", "此设备已被撤销，请重新配对"), "REVOKED");
        fail(webTr("Device unauthorized; invitation expired or device was revoked", "设备未授权，邀请已失效或设备已撤销"), "AUTH");
      }
      if (!res.ok) fail(isFallback ? webTr("Fallback HTTPS node is unreachable", "备用 HTTPS 节点暂不可达") : webTr("Unable to rendezvous with HTTPS node", "无法与 HTTPS 节点会合"), "OFFLINE");
      const reply = parse(await res.text());
      check(reply.sid === message.sid);
      return reply;
    },
  };
}

async function httpsSession(
  profile,
  keys,
  sid,
  c,
  pair,
  signal,
  persist,
  { originOverride = "", isFallback = false, fetchImpl = fetch } = {},
) {
  const { node_id: node, device_id: device, identity, signal_url: r } = profile;
  const origin = isFallback ? normalizeFallbackUrl(originOverride) : new URL(r).origin;
  const ws = httpsMailbox(r, signal, { originOverride: origin, isFallback, fetchImpl });
  const base = { id: 0, path: "https", node, device, sid };
  const exchange = async (t, extra, expected) => {
    const m = await sign(keys, "loom/https/1/" + t, { ...base, t, ...extra });
    const reply = await ws.exchange(m);
    check(
      reply.t === expected &&
        reply.prev === (await digest(m)) &&
        Object.keys(base).every((k) => reply[k] === base[k]),
    );
    await verify(identity.ed, "loom/https/1/" + expected, reply);
    return reply;
  };
  const caps = await exchange(
    "hello",
    {
      prev: pair?.prev || "",
      c,
      s: pair?.s || "",
      api: [1],
      rpc: [1],
      max_frame: 16384,
      require: ["device_auth"],
      want: ["events.resume", "chunks", "range"],
      origin,
      rid: pair?.rid || "",
      exp: now() + 60,
    },
    "welcome",
  );
  check(caps.exp > now() && caps.exp <= now() + 90, webTr("Node handshake expired or system clock is skewed; check your system clock and retry", "节点握手已过期或本机时钟偏差过大，请检查系统时间后重试"));
  check(
    caps.origin === origin &&
      caps.rpc === 1 &&
      caps.api === 1 &&
      caps.caps.includes("device_auth"),
  );
  decode(caps.challenge, 16);
  if (pair) await persist(profile, keys);
  const grant = await exchange(
    pair ? "PAIR_FINISH" : "finish",
    { prev: await digest(caps), challenge: caps.challenge, label: "Web" },
    "grant",
  );
  check(grant.grant_epoch === profile.grant_epoch && grant.lease === 900);
  return { caps, sid, origin, renewAt: performance.now() + 720000 };
}
const std64 = (b) => btoa(String.fromCharCode(...new Uint8Array(b)));
async function signedRequest(
  auth,
  keys,
  path,
  init,
  signal,
  { credentials = "omit", fetchImpl = fetch } = {},
) {
  const uri = new URL(path, auth.origin);
  check(
    uri.origin === auth.origin &&
      path.startsWith("/api/") &&
      uri.pathname.startsWith("/api/") &&
      !uri.hash &&
      !/^\/api\/(auth|worker|dev|session|p2p|router\/tool)(\/|$)/.test(uri.pathname),
    webTr("Invalid node path", "无效的节点路径"),
  );
  const method = (init.method || "GET").toUpperCase();
  const request = new Request(uri, { method, body: init.body });
  const content = "sha-256=:" + std64(await hash(await request.arrayBuffer())) + ":";
  const created = String(now()),
    nonce = random();
  const params =
    '("@method" "@target-uri" "content-digest" "loom-session");created=' +
    created +
    ';nonce="' +
    nonce +
    '";alg="ed25519"';
  const msg =
    '"@method": ' +
    method +
    '\n"@target-uri": ' +
    uri.href +
    '\n"content-digest": ' +
    content +
    '\n"loom-session": ' +
    auth.sid +
    '\n"@signature-params": ' +
    params;
  const signature = std64(await crypto.subtle.sign("Ed25519", keys.signing, utf(msg)));
  const headers = new Headers({
    "Signature-Input": "loom=" + params,
    Signature: "loom=:" + signature + ":",
    "Content-Digest": content,
    "Loom-Session": auth.sid,
    "Loom-Nonce": nonce,
    "Loom-Created": created,
  });
  for (const [k, v] of new Headers(init.headers))
    if (["accept", "content-type", "if-none-match", "range", "if-range", "last-event-id"].includes(k))
      headers.set(k, v);
  return fetchImpl(uri, {
    method,
    body: init.body,
    signal,
    headers,
    credentials,
    redirect: "error",
    referrerPolicy: "no-referrer",
    cache: "no-store",
  });
}
export async function fallbackHttpsPeer(profile, keys, fallbackOrigin, signal, fetchImpl = fetch) {
  const origin = normalizeFallbackUrl(fallbackOrigin);
  check(fallbackUrlValid(origin), webTr("Invalid fallback HTTPS URL", "备用 HTTPS 地址无效"));
  const start = performance.now();
  const life = AbortSignal.any([signal, AbortSignal.timeout(10000)]);
  let auth = await httpsSession(profile, keys, random(), random(), null, life, null, {
    originOverride: origin,
    isFallback: true,
    fetchImpl,
  });
  let renewing;
  const end = new AbortController();
  const renewLease = () => {
    renewing ??= httpsSession(
      profile,
      keys,
      random(),
      random(),
      null,
      AbortSignal.any([signal, end.signal, AbortSignal.timeout(10000)]),
      null,
      { originOverride: origin, isFallback: true, fetchImpl },
    ).finally(() => (renewing = null));
    return renewing;
  };
  return {
    auth,
    profile,
    path: { type: "fallback-https", rtt: Math.max(0, Math.round(performance.now() - start)) },
    close() {
      end.abort();
    },
    async refresh() {
      if (end.signal.aborted || signal.aborted) return;
      if (performance.now() >= auth.renewAt) auth = await renewLease();
    },
    async send(path, init, cancel) {
      const local = AbortSignal.any([cancel, end.signal, signal]);
      if (performance.now() >= auth.renewAt) auth = await renewLease();
      const sendOnce = () => signedRequest(auth, keys, path, init, local, { credentials: "include", fetchImpl });
      let res = await sendOnce();
      const ctype = res.headers.get("content-type") || "";
      if (res.status === 403 || ctype.includes("text/html")) {
        fail(
          webTr(
            "Fallback HTTPS requires authentication (e.g. Cloudflare Access); open " + origin + " to sign in first and retry",
            "备用 HTTPS 需要鉴权（如 Cloudflare Access），请先打开 " + origin + " 完成登录后重试",
          ),
          "CF_AUTH",
        );
      }
      if (res.status === 401) {
        const errText = await res.clone().text().catch(() => "");
        if (errText.includes("REVOKED")) fail(webTr("This device was revoked; please pair again", "此设备已被撤销，请重新配对"), "REVOKED");
        // Ephemeral fallback session expired or node reloaded: transparently re-handshake once.
        auth = await renewLease();
        const method = (init.method || "GET").toUpperCase();
        if (method === "GET" || method === "HEAD") {
          res = await sendOnce();
          if (res.status === 403 || (res.headers.get("content-type") || "").includes("text/html")) {
            fail(
              webTr(
                "Fallback HTTPS requires authentication (e.g. Cloudflare Access); open " + origin + " to sign in first and retry",
                "备用 HTTPS 需要鉴权（如 Cloudflare Access），请先打开 " + origin + " 完成登录后重试",
              ),
              "CF_AUTH",
            );
          }
        }
      }
      return res;
    },
  };
}
async function httpsPeer(profile, keys, sid, c, pair, signal, life, persist) {
  const start = performance.now();
  let auth = await httpsSession(profile, keys, sid, c, pair, life, persist);
  let renewing;
  const end = new AbortController();
  return {
    auth,
    profile,
    path: { type: "paired-https", rtt: Math.round(performance.now() - start) },
    close() {
      end.abort();
    },
    async send(path, init, cancel) {
      const local = AbortSignal.any([cancel, end.signal, signal]);
      if (performance.now() >= auth.renewAt) {
        renewing ??= httpsSession(
          profile,
          keys,
          random(),
          random(),
          null,
          AbortSignal.any([signal, end.signal, AbortSignal.timeout(12000)]),
        ).finally(() => (renewing = null));
        auth = await renewing;
      }
      return signedRequest(auth, keys, path, init, local);
    },
  };
}
