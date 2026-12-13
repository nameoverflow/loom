import test from "node:test";
import { randomBytes } from "node:crypto";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { open, readFile, writeFile, stat } from "node:fs/promises";
import { startNode, decodeTerminalQR } from "./local_node.mjs";

test("Apple QUIC against local WSS and real node", { timeout: 180000 }, async (t) => {
  const { dir, code, cli, env, stopSignal } = await startNode(t);
  const { code2: invite } = decodeTerminalQR(await cli("pair"));
  await writeFile(dir + "/code", code, { mode: 0o600 });
  await writeFile(dir + "/qr", invite, { mode: 0o600 });
  const file = await open(dir + "/fixture.bin", "wx", 0o600);
  try {
    for (let i = 0; i < 144; ++i) await file.writeFile(randomBytes(524288));
  } finally { await file.close(); }
  const app = spawn("sidra", ["test", "--timeout", "150000", "tests/native_probe.sdr"], {
    cwd: "ios", env: { ...env, MACOSX_DEPLOYMENT_TARGET: "14.0", PROBE_DIR: dir },
    stdio: ["pipe", "inherit", "inherit"],
  });
  const result = once(app, "exit");
  t.after(() => { if (app.exitCode === null) app.kill(); });
  app.stdin.end();
  const wait = async (file) => {
    for (let i = 0; i < 1200 && app.exitCode === null; i++) {
      if (await stat(dir + "/" + file).catch(() => false)) return;
      await new Promise(r => setTimeout(r, 100));
    }
    assert.fail("native client failed before " + file);
  };
  await wait("ready");
  const devices = JSON.parse(await cli("devices"));
  assert.equal(devices.length, 2);
  const first = await readFile(dir + "/ready", "utf8");
  assert.ok(devices.some(d => d.device_id === first));
  await cli("devices", "revoke", first);
  await wait("revoked");
  await stopSignal();
  await writeFile(dir + "/offline", "1");
  assert.deepEqual(await result, [0, null]);
});
