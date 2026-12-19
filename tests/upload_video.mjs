// Run after building build/loom. Optional argument: a local MP4 (2–72 MiB).
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { once } from "node:events";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";

test("MP4 upload survives a failed PUT, reload, and offline selection with automatic resume", async t => {
  const dir = await mkdtemp(join(process.env.LOOM_WORKSPACE || tmpdir(), "video-"));
  let server, browser;
  t.after(async () => {
    await browser?.close();
    if (server?.kill()) await once(server, "exit");
    await rm(dir, { recursive: true, force: true });
  });
  const video = process.argv[2] || join(dir, "ScreenRecording 1.mp4");
  if (!process.argv[2]) {
    await promisify(execFile)("ffmpeg", ["-loglevel", "error", "-f", "lavfi", "-i",
      "testsrc2=size=1280x720:rate=30", "-t", "6", "-c:v", "mpeg4", "-q:v", "3", video]);
  }
  const bytes = await readFile(video);
  assert(bytes.length > 3 * 524288 && bytes.length <= 72 * 1024 * 1024);
  const sha = data => createHash("sha256").update(data).digest("hex");
  const picker = createServer().listen(0, "127.0.0.1");
  await once(picker, "listening");
  const port = String(picker.address().port);
  await new Promise(resolve => picker.close(resolve));
  const origin = "http://127.0.0.1:" + port;
  await writeFile(join(dir, "loom.toml"), 'provider = "mock"\n');
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith("LOOM_")));
  server = spawn("build/loom", ["--data", dir, "serve", "--host", "127.0.0.1",
    "--port", port, "--no-daemon"], { env: { ...env, LOOM_DISABLE_SHIM: "1" }, stdio: "ignore" });
  for (let i = 0; i < 100; i++) {
    if (await fetch(origin + "/api/health").then(r => r.ok, () => false)) break;
    await delay(100);
  }
  browser = await chromium.launch({ channel: process.env.CHROME_CHANNEL || "chrome",
    args: ["--enable-unsafe-swiftshader"] });
  const page = await browser.newPage();
  const sessions = origin + "/api/uploads/sessions";
  let firstChunkPuts = 0, creates = 0;
  page.on("request", req => {
    if (req.url().endsWith("/chunks/0")) firstChunkPuts++;
    if (req.url() === sessions && req.method() === "POST") creates++;
  });
  // Ensure the first PUT has been acknowledged before simulating the outage.
  const first = page.waitForResponse("**/chunks/0");
  await page.route("**/chunks/2", async route => {
    await (await first).finished();
    await route.fulfill({ status: 503, body: "retry" });
  }, { times: 1 });
  const ids = new Set();
  for (let i = 0; i < 3; ++i) {
    await page.goto(origin);
    await page.waitForFunction(() => !!window.__loomUi);
    const created = page.waitForResponse(sessions);
    const finished = page.waitForResponse("**/complete", { timeout: 90000 });
    const failure = i === 0 && page.waitForResponse("**/chunks/2");
    let interrupted = false;
    if (i === 2) {
      // Also drop a PUT after reconnect, without a second navigator event.
      await page.route("**/chunks/3", async route => {
        interrupted = true;
        await route.abort("internetdisconnected");
      }, { times: 1 });
      await page.context().setOffline(true);
      await page.waitForFunction(() => !navigator.onLine);
    }
    await page.locator('input[type="file"]').first().setInputFiles(video);
    if (i === 2) {
      await page.waitForFunction(() => JSON.parse(window.__loomUi.saveState())["loom.pausedUploads"]?.includes("mp4"));
      assert.equal(creates, 2, "offline selection must not start an HTTP request");
      await page.context().setOffline(false);
    }
    const response = await created;
    assert.equal(response.status(), 200);
    assert.equal(response.request().postDataJSON().client_upload_id, undefined);
    const { uploadId, completed } = await response.json();
    assert.match(uploadId, /^up_[0-9a-f]{32}$/);
    assert(!completed && !ids.has(uploadId));
    ids.add(uploadId);
    if (failure) {
      assert.equal((await failure).status(), 503);
      await (await failure).finished();
      const resumed = page.waitForResponse(sessions + "/" + uploadId);
      await page.evaluate(() => window.__loomUi.api.loom_a11y_action("retry_active_upload", "upchunk-1"));
      const status = await (await resumed).json();
      assert(status.receivedChunks.includes(0) && status.receivedSha256.length === status.receivedChunks.length);
    }
    const { attachment } = await (await finished).json();
    if (i === 2) assert(interrupted);
    assert.equal(attachment.sizeBytes, bytes.length);
    const saved = await fetch(new URL(attachment.url, origin));
    assert.equal(sha(Buffer.from(await saved.arrayBuffer())), sha(bytes));
    assert.equal(firstChunkPuts, i + 1);
    assert.equal(creates, i + 1);
    console.log("MP4 verified", bytes.length, "bytes, selection", i + 1);
  }
});
