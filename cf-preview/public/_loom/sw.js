// Loom Isolated Preview Service Worker (`/_loom/sw.js`).
// Intercepts every fetch inside the isolated preview origin (except `/_loom/*`)
// and streams it over a MessagePort to the outer Loom WebUI, which forwards it
// to `loomd`'s loopback proxy. Zero service traffic ever touches Cloudflare.

const FRAME_PATHS = ["/_loom/frame", "/_loom/frame.html"];
const OWN_PREFIX = /^\/_loom\//;
const SOCKET_TAG = new TextEncoder().encode('<script src="/_loom/socket.js"></script>');

const owners = new Map();
let latestNonce = null;

self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) => event.waitUntil(self.clients.claim()));

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "loom-preview-frame" && event.data.nonce) {
    latestNonce = event.data.nonce;
  }
});

self.addEventListener("fetch", (event) => {
  const url = new URL(event.request.url);
  if (url.origin !== location.origin || OWN_PREFIX.test(url.pathname)) return;
  event.respondWith(relay(event, url));
});

function nonceOf(event) {
  let nonce = null;
  try {
    if (event.request.referrer) {
      const from = new URL(event.request.referrer);
      if (from.origin === location.origin && FRAME_PATHS.includes(from.pathname)) {
        nonce = from.searchParams.get("n");
      }
    }
  } catch {}
  nonce = nonce || owners.get(event.clientId) || latestNonce;
  if (nonce && event.resultingClientId) owners.set(event.resultingClientId, nonce);
  if (nonce && event.clientId) owners.set(event.clientId, nonce);
  return nonce;
}

async function frameOf(nonce) {
  const all = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
  const frames = all.filter((c) => {
    try { return FRAME_PATHS.includes(new URL(c.url).pathname); } catch { return false; }
  });
  return frames.find((c) => new URL(c.url).searchParams.get("n") === nonce) || frames.at(-1) || null;
}

function plainResponse(status, text) {
  return new Response(text, {
    status,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

function socketTagAt(bytes, whole) {
  const limit = Math.min(bytes.length, 4096);
  let text = "";
  for (let i = 0; i < limit; i++) text += String.fromCharCode(bytes[i]);
  const lower = text.toLowerCase();
  const last = whole || bytes.length >= 4096;
  const tags = last ? [/<head[\s>]/, /<html[\s>]/, /<!doctype[\s>]/] : [/<head[\s>]/, /<html[\s>]/];
  for (const tag of tags) {
    const at = lower.search(tag);
    if (at >= 0) {
      const end = lower.indexOf(">", at);
      if (end >= 0) return end + 1;
    }
  }
  return last ? 0 : -1;
}

function withSocketTag(body) {
  let head = new Uint8Array(0);
  let placed = false;
  const place = (out, whole) => {
    const at = socketTagAt(head, whole);
    if (at < 0) return;
    placed = true;
    if (at > 0) out.enqueue(head.subarray(0, at));
    out.enqueue(SOCKET_TAG);
    if (at < head.length) out.enqueue(head.subarray(at));
    head = new Uint8Array(0);
  };
  return body.pipeThrough(new TransformStream({
    transform(chunk, out) {
      if (placed) return out.enqueue(chunk);
      const joined = new Uint8Array(head.length + chunk.length);
      joined.set(head);
      joined.set(chunk, head.length);
      head = joined;
      place(out, false);
    },
    flush(out) {
      if (!placed && head.length) place(out, true);
    },
  }));
}

async function relay(event, url) {
  const frame = await frameOf(nonceOf(event));
  if (!frame) return plainResponse(502, "Loom preview frame disconnected.");
  const request = event.request;
  const body = (request.method === "GET" || request.method === "HEAD")
    ? null
    : new Uint8Array(await request.arrayBuffer());

  const channel = new MessageChannel();
  let controller = null;
  let settled = false;
  const stop = () => {
    if (settled) return;
    settled = true;
    try { channel.port1.postMessage({ cancel: true }); } catch {}
  };

  const stream = new ReadableStream({
    start(c) { controller = c; },
    cancel() { stop(); },
  });

  if (request.signal) {
    request.signal.addEventListener("abort", () => {
      stop();
      try { controller && controller.error(new Error("aborted")); } catch {}
    });
  }

  const headPromise = new Promise((resolve) => {
    let headResolved = false;
    channel.port1.onmessage = (m) => {
      const reply = m.data;
      if (!reply) return;
      if (reply.head) {
        headResolved = true;
        resolve(reply.head);
        return;
      }
      if (reply.chunk instanceof Uint8Array) {
        try { controller && controller.enqueue(reply.chunk); } catch {}
        return;
      }
      if (reply.end) {
        settled = true;
        try { controller && controller.close(); } catch {}
        if (!headResolved) {
          headResolved = true;
          resolve({ status: 204, headers: [] });
        }
        return;
      }
      if (reply.error) {
        settled = true;
        if (!headResolved) {
          headResolved = true;
          resolve({ error: reply.error, status: reply.status || 502 });
        } else {
          try { controller && controller.error(new Error(reply.error)); } catch {}
        }
      }
    };
  });

  const transfer = [channel.port2, ...(body ? [body.buffer] : [])];
  frame.postMessage({
    type: "loom-preview-fetch",
    method: request.method,
    path: url.pathname + url.search,
    headers: [...request.headers],
    body,
    cache: request.cache,
  }, transfer);

  const reply = await headPromise;
  if (reply.error) return plainResponse(reply.status || 502, reply.error);

  const status = reply.status || 200;
  const respHeaders = new Headers();
  if (Array.isArray(reply.headers)) {
    for (const pair of reply.headers) {
      if (Array.isArray(pair) && pair.length >= 2) {
        try { respHeaders.append(String(pair[0]), String(pair[1])); } catch {}
      }
    }
  }

  const empty = request.method === "HEAD" || status === 101 || status === 204 || status === 205 || status === 304;
  if (empty) {
    stop();
    return new Response(null, { status, headers: respHeaders });
  }

  let out = stream;
  const ctype = (respHeaders.get("content-type") || "").toLowerCase();
  if (request.mode === "navigate" && ctype.startsWith("text/html")) {
    out = withSocketTag(out);
  }
  return new Response(out, { status, headers: respHeaders });
}
