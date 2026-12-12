import jsQR from "jsqr";
// Run from the source root with a built Loom binary, local Miniflare 4 and Chrome.
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, writeFile, rm, stat } from "node:fs/promises";
import { createHash, X509Certificate } from "node:crypto";
import { resolve } from "node:path";
import { tmpdir } from "node:os";

const { Miniflare } = createRequire(new URL("../cf-signal/package.json", import.meta.url))("miniflare");
const exec = promisify(execFile);
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
export async function startNode(t, webOrigin = "") {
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
    durableObjects: { ROOM: { className: "Room", useSQLite: true } },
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
  await mkdir(home);
  let tls = "";
  if (webOrigin) {
    const picker = createServer().listen(0, "127.0.0.1");
    await once(picker, "listening");
    const origin = "https://localhost:" + picker.address().port;
    await new Promise(resolve => picker.close(resolve));
    tls = 'direct_urls = ["' + origin + '"]\nallowed_web_origins = ["' + webOrigin +
      '"]\ntls_cert = "' + cert + '"\ntls_key = "' + key + '"\n';
  }
  await writeFile(
    home + "/loom.toml",
    'provider = "mock"\n[remote]\nenabled = true\nsignal_url = "' + signal + '"\nstun_urls = []\n' + tls,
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
  return { cli, dir, code, cert, key, pin, bin, env, mkdir, home, stopSignal: async () => {
    stopped = true;
    await mf.dispose();
  }};
}
export function decodeTerminalQR(invitation2) {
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
  return { code2, rgba, side };
}
