// Node 22+, Playwright, and a disposable local loom serve with the current WebUI.
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createServer } from "node:http";

const origin = process.argv[2];
assert.match(origin, /^http:\/\/127\.0\.0\.1:\d+$/);
const state = await (await fetch(origin + "/api/state")).json();
const entries = (first, last) =>
  Array.from({ length: last - first + 1 }, (_, i) => {
    const seq = first + i;
    return {
      seq,
      tsMs: 1796700000000 + seq * 1000,
      generation: 1,
      role: seq % 2 ? "user" : "assistant",
      content: "Marker" + seq + " sample" + (seq % 4 ? "" : "\n\n- one\n- two\n- three\n- four"),
      attachments: [],
    };
  });
let version = 100,
  events;
const history = Promise.withResolvers();
const stream = createServer((req, res) => {
  res.writeHead(200, { "Content-Type": "text/event-stream", "Access-Control-Allow-Origin": origin });
  res.write(": ready\n\n");
  events = res;
});
await new Promise((resolve) => stream.listen(0, "127.0.0.1", resolve));
const browser = await chromium.launch({
  channel: process.env.CHROME_CHANNEL || undefined,
  args: ["--enable-unsafe-swiftshader"],
});
try {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US" });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.route(origin + "/api/events*", (r) =>
    r.continue({ url: "http://127.0.0.1:" + stream.address().port + "/events" }),
  );
  await page.route(origin + "/api/state*", async (r) => {
    const delta = version > 100 && r.request().url().includes("after_seq");
    const last = version + 40;
    await r.fulfill({
      json: {
        ...state,
        version,
        routerRunning: delta,
        routerStatus: delta ? "Thinking" : "",
        router: {
          ...state.router,
          totalEntries: last,
          hasMore: true,
          incremental: delta,
          entries: entries(delta ? last : 61, last),
        },
      },
    });
  });
  await page.route(origin + "/api/router/history*", (r) => {
    history.resolve(r);
  });
  await page.goto(origin);
  await page.waitForFunction(() => window.__loomUi?.renderer.activeFrameLayers.length);
  await page.waitForFunction(() =>
    window.__loomUi.renderer.activeFrameLayers.some((l) =>
      l.ent.raw?.strs.some((s) => s.includes("Marker140")),
    ),
  );
  await page.evaluate(() => {
    const renderer = window.__loomUi.renderer;
    const composite = renderer.compositeUnifiedFrame;
    window.framesSeen = [];
    // Read actual text commands and the live GPU scroll uniform, including cached frames.
    function record(layers) {
      const rows = {};
      for (const layer of layers) {
        const raw = layer.ent.raw;
        if (!raw) continue;
        let f = 0,
          i = 0;
        for (const op of raw.ops) {
          if (op === 2) {
            const str = raw.strs[raw.i32s[i]];
            const key = str.match(/Marker\d+/)?.[0] || (/Load older|加载更早/i.test(str) ? "older" : "");
            if (key) rows[key] = [raw.f32s[f], raw.f32s[f + 1] + (layer.flags & 2 ? layer.shX : 0)];
          }
          // Carafe paint command strides for quad, text, line, image and icon.
          f += [0, 22, 12, 13, 14, 0, 0, 13][op];
          i += [0, 0, 3, 0, 1, 0, 0, 2][op];
        }
      }
      window.framesSeen.push(rows);
    }
    renderer.compositeUnifiedFrame = function (...args) {
      composite.apply(this, args);
      record(args[0]);
    };
    record(renderer.activeFrameLayers);
  });
  const latest = () => page.evaluate(() => window.framesSeen.at(-1));
  await page.mouse.move(720, 350);
  let ticks = 0;
  while (ticks < 120) {
    const before = await latest();
    if (before.older?.[1] > 60) break;
    const row = Object.keys(before).find(
      (k) => k.startsWith("Marker") && before[k][1] > 80 && before[k][1] < 500,
    );
    assert(row, "missing visible row");
    await page.mouse.wheel(0, -96);
    await page.waitForFunction(
      ([key, y]) => Math.abs(window.framesSeen.at(-1)[key]?.[1] - y) > 0.1,
      [row, before[row][1]],
    );
    ticks++;
  }
  const top = await latest();
  assert(ticks > 40 && top.older && top.Marker61);
  const [x, y] = top.older;
  await page.mouse.click(x + 10, y + 4);
  const pending = await Promise.race([history.promise, page.waitForTimeout(3000)]);
  assert(pending && events, "expected pending pagination and a live SSE stream");
  assert.match(pending.request().url(), /before_seq=61/);
  // Hold the history response while a new message and activity arrive via SSE.
  const refresh = page.waitForResponse(
    (r) => r.url().includes("/api/state?") && r.url().includes("after_seq=140"),
  );
  version++;
  events.write('event: state\ndata: {"version":101}\n\n');
  await (await refresh).finished();
  await pending.fulfill({
    json: { ...state.router, totalEntries: 141, entries: entries(1, 60), hasMore: false },
  });
  await page.waitForFunction(() => window.framesSeen.at(-1).Marker60);
  await page.waitForTimeout(250); // include wheel settle and delayed paints
  const frames = await page.evaluate(() => window.framesSeen);
  let moves = 0;
  for (let i = 1; i < frames.length; i++) {
    const prev = frames[i - 1];
    const row = Object.keys(prev).find(
      (k) => k.startsWith("Marker") && prev[k][1] > 80 && prev[k][1] < 500,
    );
    const dy = frames[i][row]?.[1] - prev[row]?.[1];
    if (Math.abs(dy) < 0.01) continue;
    assert(Math.abs(dy - 96) < 0.01, `frame ${i}, ${row} moved ${dy}px`);
    moves++;
  }
  assert.equal(moves, ticks);
  assert(Math.abs(frames.at(-1).Marker61[1] - top.Marker61[1]) < 0.01);
  assert.deepEqual(errors, []);
  console.log(
    `PASS ${ticks} wheel ticks, ${frames.length} frames, SSE + 60 older rows. Marker61 stayed at ${top.Marker61[1]}px`,
  );
} finally {
  await browser.close();
  stream.closeAllConnections();
  stream.close();
}
